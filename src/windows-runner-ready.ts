import type { ChildProcess } from "node:child_process";

interface RunnerIdentity { executionId: string; generation: number }

export function waitForWindowsRunnerReady(
  child: ChildProcess, identity: RunnerIdentity, timeoutMessage: string, exitMessage: (code: number | null) => string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error(timeoutMessage)), 8_000);
    function cleanup() {
      clearTimeout(timer);
      child.off("message", ready).off("exit", exited).off("error", fail);
    }
    function fail(error: Error) { cleanup(); reject(error); }
    function exited(code: number | null) { fail(new Error(exitMessage(code))); }
    function ready(raw: unknown) {
      const message = raw as Partial<RunnerIdentity & { type: string; sequence: number }>;
      if (message?.type !== "READY" || message.executionId !== identity.executionId ||
          message.generation !== identity.generation || message.sequence !== 1) return;
      cleanup();
      resolve();
    }
    child.on("message", ready).once("exit", exited).once("error", fail);
  });
}
