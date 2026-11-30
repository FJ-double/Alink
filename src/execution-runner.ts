import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WindowsJobObject } from "./windows-job-object.js";
import { prepareWindowsCommand, type WindowsCommandLine } from "./windows-command-line.js";

type RunnerSignal = {
  type: string;
  executionId: string;
  generation: number;
  sequence: number;
  code?: number | null;
  signal?: string | null;
  message?: string;
};

export interface RunnerArmedIdentity {
  executionId: string;
  generation: number;
  runnerPid: number;
  runnerCreatedAt: string;
  jobIdentity: string;
  memberCount: number;
  armedAt: string;
}

export interface WindowsCommandInput {
  /** Identity must have been created in the state store before calling. */
  executionId: string;
  generation: number;
  command: string;
  commandLine?: WindowsCommandLine;
  cwd: string;
  environment: Record<string, string>;
  /** Called BEFORE GO. The caller must durably persist armed evidence here. */
  persistArmed: (proof: RunnerArmedIdentity) => Promise<void> | void;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  onRootExit?: () => void;
  graceMs?: number;
}

export interface JobExitEvidence {
  executionId: string;
  generation: number;
  jobIdentity: string;
  verifiedAt: string;
  activeProcesses: 0;
  runnerPid: number;
  rootExitCode?: number;
  rootSignal?: string;
  outputDrainTimedOut?: boolean;
  stopReason: "root_exit" | "cancelled" | "runner_lost" | "startup_failed";
}

export interface BeforeGoEvidence {
  executionId: string;
  generation: number;
  verifiedAt: string;
  stopReason: "before_go";
  job?: { identity: string; activeProcesses: 0; runnerPid?: number };
}

export class WindowsCommandStartError extends Error {
  constructor(cause: unknown, readonly proof?: BeforeGoEvidence | JobExitEvidence) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function awaitZero(job: WindowsJobObject, deadlineMs: number): Promise<void> {
  const until = Date.now() + deadlineMs;
  do {
    if (job.activeProcesses() === 0) return;
    await delay(40);
  } while (Date.now() <= until);
  throw new Error("WINDOWS_JOB_CLEANUP_PENDING: membership did not reach zero within verification window.");
}

async function waitForReady(child: ChildProcess, input: WindowsCommandInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("RUNNER_READY_TIMEOUT")), 8_000);
    function tidy() {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", fail);
      child.off("exit", onExit);
    }
    function fail(error: Error) { tidy(); reject(error); }
    function onExit(code: number | null) { fail(new Error(`RUNNER_EXIT_BEFORE_ARM: code=${code}`)); }
    function onMessage(raw: unknown) {
      const message = raw as Partial<RunnerSignal>;
      if (message?.type !== "READY" || message.executionId !== input.executionId ||
          message.generation !== input.generation || message.sequence !== 1) return;
      tidy();
      resolve();
    }
    child.on("message", onMessage);
    child.once("error", fail);
    child.once("exit", onExit);
  });
}

async function cleanStartup(job?: WindowsJobObject, child?: ChildProcess): Promise<void> {
  // An unassigned bootstrap has never been sent GO and cannot spawn work.
  try {
    child?.on("error", () => undefined);
    if (child?.connected) child.disconnect();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
  } finally {
    if (job) {
      try {
        if (job.activeProcesses()) job.terminate();
        await awaitZero(job, 5_000);
      } finally { job.close(); }
    }
  }
}

function bootstrapEnv(input: WindowsCommandInput): NodeJS.ProcessEnv {
  // Do not inherit NODE_OPTIONS, auto-instrumentation or arbitrary model tools.
  return {
    Path: process.env.Path ?? process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    TASKQUAY_EXECUTION_ID: input.executionId,
    TASKQUAY_EXECUTION_GENERATION: String(input.generation),
  };
}

/**
 * One Windows Job per execution, with a dedicated IPC bootstrap process.
 * No application command/provider is loaded before persistence confirms
 * assignment to the Job. All other platform implementations remain unchanged.
 */
export class WindowsCommandRunner {
  private readonly job: WindowsJobObject;
  private readonly child: ChildProcess;
  private readonly identity: RunnerArmedIdentity;
  private sequence = 0;
  private incoming = 0;
  private settled?: Promise<JobExitEvidence>;
  private resolveFinished!: (value: JobExitEvidence) => void;
  private rejectFinished!: (reason: Error) => void;
  readonly finished: Promise<JobExitEvidence>;
  private rootStarted = false;
  private resolveStarted!: () => void;
  private rejectStarted!: (reason: Error) => void;
  private readonly started: Promise<void>;
  private rootExit?: { code?: number; signal?: string };
  private outputDrainTimedOut = false;
  private cancelling = false;
  private jobClosed = false;

  private constructor(input: WindowsCommandInput, child: ChildProcess, job: WindowsJobObject, identity: RunnerArmedIdentity) {
    this.job = job;
    this.child = child;
    this.identity = identity;
    this.started = new Promise<void>((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    void this.started.catch(() => undefined);
    this.finished = new Promise<JobExitEvidence>((resolve, reject) => {
      this.resolveFinished = resolve;
      this.rejectFinished = reject;
    });
    // Errors become the completion receipt even when caller only observes start.
    void this.finished.catch(() => undefined);
    child.stdout?.on("data", (chunk: Buffer) => input.onStdout?.(chunk));
    child.stderr?.on("data", (chunk: Buffer) => input.onStderr?.(chunk));
    child.on("message", (value: unknown) => {
      const m = value as Partial<RunnerSignal>;
      if (m?.executionId !== input.executionId || m.generation !== input.generation ||
          !Number.isSafeInteger(m.sequence) || (m.sequence ?? 0) <= this.incoming) return;
      this.incoming = m.sequence!;
      if (m.type === "ROOT_STARTED") {
        this.rootStarted = true;
        this.resolveStarted();
      } else if (m.type === "ROOT_EXIT" && !this.rootExit) {
        this.rootExit = { code: m.code ?? undefined, signal: m.signal ?? undefined };
        input.onRootExit?.();
        void this.drainWhenWorkEnds(input.graceMs ?? 3_000).catch(() =>
          this.settle("runner_lost").catch(() => undefined));
      } else if (m.type === "DRAIN_TIMEOUT") {
        this.outputDrainTimedOut = true;
      } else if (m.type === "RUNNER_ERROR") {
        this.runnerFailed(new Error(`RUNNER_GO_FAILED: ${m.message ?? "Unknown runner error"}`));
      }
    });
    child.once("close", (code) => {
      const root = this.rootExit;
      if (!this.rootStarted) this.runnerFailed(new Error(`RUNNER_EXIT_BEFORE_ROOT: code=${code}`));
      else if (this.cancelling) void this.settle("cancelled").catch(() => undefined);
      else if (root && code === 0) void this.settle("root_exit", root.code, root.signal).catch(() => undefined);
      else void this.settle("runner_lost").catch(() => undefined);
    });
    child.on("error", (error) => this.runnerFailed(error));
  }

  static async start(input: WindowsCommandInput): Promise<WindowsCommandRunner> {
    if (process.platform !== "win32") throw new Error("WINDOWS_JOB_UNSUPPORTED");
    if (!/^ex_[a-f0-9]{32}$/.test(input.executionId) ||
        !Number.isSafeInteger(input.generation) || input.generation <= 0) {
      throw new Error("INVALID_EXECUTION_IDENTITY");
    }
    const line = input.commandLine ?? prepareWindowsCommand(input.command, input.environment);
    let job: WindowsJobObject | undefined;
    let child: ChildProcess | undefined;
    let runner: WindowsCommandRunner | undefined;
    let armed = false;
    const beforeGo = (): BeforeGoEvidence => ({
      executionId: input.executionId, generation: input.generation, stopReason: "before_go",
      verifiedAt: new Date().toISOString(),
      ...(job ? { job: { identity: job.name, activeProcesses: 0, runnerPid: child?.pid } } : {}),
    });
    try {
      const modulePath = fileURLToPath(new URL(
        import.meta.url.endsWith(".ts") ? "./execution-runner-child.ts" : "./execution-runner-child.js",
        import.meta.url,
      ));
      job = new WindowsJobObject("Global");
      child = fork(modulePath, [], {
        cwd: input.cwd,
        env: bootstrapEnv(input),
        execArgv: modulePath.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [],
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
      await waitForReady(child, input);
      if (!child.pid) throw new Error("RUNNER_NOT_READY");
      const runnerCreatedAt = job.assignVerified(child.pid);
      const memberCount = job.activeProcesses();
      if (memberCount !== 1) throw new Error(`JOB_ASSIGNMENT_UNEXPECTED_MEMBERS: ${memberCount}`);
      const identity: RunnerArmedIdentity = {
        executionId: input.executionId, generation: input.generation,
        runnerPid: child.pid, runnerCreatedAt, jobIdentity: job.name,
        memberCount, armedAt: new Date().toISOString(),
      };
      // Observe IPC errors during persistence too. The runner owns Job
      // settlement from this point, even if persistence or GO fails.
      runner = new WindowsCommandRunner(input, child, job, identity);
      await input.persistArmed(identity);
      armed = true;
      await runner.launch(line, input);
      return runner;
    } catch (cause) {
      let proof: BeforeGoEvidence | JobExitEvidence | undefined;
      if (runner) {
        try {
          const empty = await runner.settle("startup_failed");
          proof = armed ? empty : beforeGo();
        } catch { /* Native cleanup is unproven. */ }
      } else {
        try {
          await cleanStartup(job, child);
          proof = beforeGo();
        } catch { /* Native cleanup is unproven. */ }
      }
      throw new WindowsCommandStartError(cause, proof);
    }
  }

  private async launch(line: WindowsCommandLine, input: WindowsCommandInput): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.settled) await this.started;
      this.send("GO", { ...line, cwd: input.cwd, environment: input.environment },
        (error) => { if (error) this.runnerFailed(error); });
      await Promise.race([this.started, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("RUNNER_ROOT_START_TIMEOUT")), 8_000);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private runnerFailed(error: Error): void {
    if (!this.rootStarted) this.rejectStarted(error);
    void this.settle(this.rootStarted ? "runner_lost" : "startup_failed").catch(() => undefined);
  }

  get runnerPid() { return this.identity.runnerPid; }
  get jobIdentity() { return this.identity.jobIdentity; }
  get activeProcesses(): number { return this.jobClosed ? 0 : this.job.activeProcesses(); }

  sendInput(data: string): void {
    if (!this.settled) this.send("INPUT", { data });
  }

  private send(type: string, extra: Record<string, unknown> = {}, callback?: (error: Error | null) => void) {
    if (!this.child.connected) throw new Error("RUNNER_IPC_DISCONNECTED");
    this.child.send({ type, executionId: this.identity.executionId,
      generation: this.identity.generation, sequence: ++this.sequence, ...extra }, callback);
  }

  async cancel(graceMs = 10_000): Promise<JobExitEvidence> {
    if (this.settled) return this.settled;
    this.cancelling = true;
    try { this.send("STOP"); } catch {}
    // Allow a provider/command to stop normally before escalation.
    await Promise.race([this.finished.catch(() => undefined), delay(graceMs)]);
    if (this.settled) return this.settled;
    return this.settle("cancelled");
  }

  private async drainWhenWorkEnds(drainMs: number): Promise<void> {
    while (!this.settled && !this.cancelling && this.child.connected) {
      // The idle bootstrap is the final member. Output handles alone cannot
      // prove that work is finished, and an active descendant keeps its claim.
      if (this.job.activeProcesses() === 1) {
        this.send("DRAIN", { drainMs });
        return;
      }
      await delay(100);
    }
  }

  private settle(reason: JobExitEvidence["stopReason"], code?: number, signal?: string): Promise<JobExitEvidence> {
    if (this.settled) return this.settled;
    this.settled = (async () => {
      try {
        if (reason !== "root_exit" && this.job.activeProcesses() !== 0) this.job.terminate();
        await awaitZero(this.job, 5_000);
      } finally {
        this.job.close();
        this.jobClosed = true;
      }
      const proof: JobExitEvidence = {
        executionId: this.identity.executionId,
        generation: this.identity.generation,
        jobIdentity: this.identity.jobIdentity,
        verifiedAt: new Date().toISOString(),
        activeProcesses: 0,
        runnerPid: this.identity.runnerPid,
        stopReason: reason,
        ...(this.outputDrainTimedOut ? { outputDrainTimedOut: true } : {}),
        ...(code === undefined ? {} : { rootExitCode: code }),
        ...(signal === undefined ? {} : { rootSignal: signal }),
      };
      return proof;
    })();
    this.settled.then(this.resolveFinished, this.rejectFinished);
    return this.settled;
  }
}
