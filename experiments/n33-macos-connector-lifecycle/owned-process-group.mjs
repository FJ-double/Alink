// N33 Mac-only isolated prototype. No production, package or network wiring.
import { execFileSync, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getSystemErrorMap } from "node:util";
const self = fileURLToPath(import.meta.url);
const workerArg = "--alink-isolated-group-worker";
const guardianArg = "--alink-isolated-group-guardian";
const validGrace = n => Number.isInteger(n) && n >= 1 && n <= 2000;
const ownGroup = () => Number(execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "pgid="], {
  encoding: "utf8", timeout: 1000,
}).trim());
const osErrorCodes = new Set([...getSystemErrorMap().values()].map(error => error[0]));
function unconfirmed(phase, stage, error) {
  // Never retain the original error as a cause: the diagnostic is emitted by
  // Node's test reporter and must not include host paths, PIDs or user values.
  const diagnostic = Object.freeze({
    phase, stage: stage === "armed" || stage === "pre-arm" ? stage : "unknown",
    code: osErrorCodes.has(error?.code) ? error.code : null,
    errno: Number.isSafeInteger(error?.errno) && Math.abs(error.errno) <= 4096 ? error.errno : null,
    syscall: error?.syscall === "kill" ? "kill" : null,
  });
  const message = Object.entries(diagnostic).map(([key, value]) => key + "=" + (value ?? "unavailable")).join(" ");
  return Object.assign(Error("Darwin connector exit unconfirmed. " + message), {
    code: "ALINK_DARWIN_EXIT_UNCONFIRMED", diagnostic,
  });
}

// Pure interpretation for the fixture tests. No process is looked up or
// signalled here. A non-ESRCH error cannot release ownership.
export function interpretDarwinGroupProbeError(error, stage) {
  return error?.code === "ESRCH" ? undefined : unconfirmed("post-exit-signal-zero", stage, error);
}
const startFailed = () => Error("Darwin connector failed to start.");

export function startOwnedDarwinGroup({ executable, args, cwd, env, graceMs = 500, onFixtureOutput, onFixtureCrash }) {
  if (process.platform !== "darwin" || !isAbsolute(executable) || !isAbsolute(cwd) ||
      !Array.isArray(args) || !args.every(x => typeof x === "string") ||
      !validGrace(graceMs))
    throw TypeError("Invalid isolated Darwin connector plan.");
  const faultFixture = typeof onFixtureCrash === "function";
  const worker = spawn(process.execPath, [self, workerArg, String(graceMs),
    ...(faultFixture ? ["--offline-fault-fixture"] : [])], {
    cwd, env: { HOME: cwd, TMPDIR: cwd, LANG: "C" }, detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let armed = false, stopping = false;
  const started = Promise.withResolvers(), closed = Promise.withResolvers(), root = Promise.withResolvers();
  void started.promise.catch(() => {});
  void closed.promise.catch(() => {});
  worker.on("error", () => started.reject(startFailed()));
  worker.on("message", m => {
    if (m?.type === "group-ready" && !armed && !stopping && worker.connected) {
      armed = true; // Cleanup is required even if transmitting launch fails.
      worker.send({ type: "launch", executable, args, cwd, env,
        observe: typeof onFixtureOutput === "function" }, err => {
        if (err) { started.reject(startFailed()); requestStop(); }
      });
    } else if (armed && m?.type === "started") started.resolve();
    else if (armed && m?.type === "fixture-output" && typeof m.text === "string") {
      try { onFixtureOutput?.(m.text); } catch { /* diagnostic observer cannot change ownership */ }
    } else if (armed && m?.type === "root-result") root.resolve({ code: m.code, signal: m.signal });
  });
  let proofStarted = false;
  const confirmAfterExit = () => {
    if (proofStarted) return;
    proofStarted = true;
    started.reject(startFailed());
    root.resolve(undefined);
    // Even a pre-arm stop can leave the inert guardian briefly alive.
    if (!worker.pid) { closed.resolve(); return; }
    void observeGroupGone(worker.pid, armed ? "armed" : "pre-arm").then(closed.resolve, closed.reject);
  };
  worker.once("exit", confirmAfterExit);
  worker.once("close", confirmAfterExit); // covers spawn failure, which has no exit event
  function requestStop() {
    if (stopping) return;
    stopping = true;
    if (!worker.connected) return;
    // Tell the isolated supervisor to stop without dropping its channel.
    // Actual owner loss instead triggers the child's disconnect observer.
    try { worker.send({ type:"stop" }, err => {
      if (err && worker.connected) try { worker.disconnect(); } catch { /* no PID fallback */ }
    }); } catch {
      if (worker.connected) try { worker.disconnect(); } catch { /* no PID fallback */ }
    }
  }
  if (faultFixture) {
    // This private test-only closure writes to the current child's IPC pipe;
    // even fixture injection never signals a numeric PID from the parent.
    try { onFixtureCrash(() => {
      if (worker.connected) worker.send({ type: "fixture-self-crash" }, () => {});
    }); } catch { requestStop(); }
  }
  return { started: started.promise, rootResult: root.promise, closed: closed.promise,
    stop: async () => { requestStop(); } };
}

async function observeGroupGone(pid, stage) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw unconfirmed("invalid-observation-handle", stage);
  const end = performance.now() + 2500;
  do {
    // This cannot signal or kill a reused group. Reuse means no proof,
    // which is intentionally a conservative refusal to reconnect.
    try { process.kill(-pid, 0); } catch (err) {
      const failure = interpretDarwinGroupProbeError(err, stage);
      if (!failure) return;
      throw failure;
    }
    await delay(25);
  } while (performance.now() < end);
  throw unconfirmed("group-proof-deadline", stage);
}

function killOwnGroup(graceMs) {
  process.kill(0, "SIGTERM");
  setTimeout(() => process.kill(0, "SIGKILL"), graceMs);
}

function guardianMain(graceMs) {
  // Check our real parent at entry, before acknowledging any possible connector
  // launch. The inherited, dedicated IPC pipe (not PID lookup) detects loss.
  if (!process.send || !process.connected || process.platform !== "darwin" ||
      process.ppid <= 1 || !validGrace(graceMs) || ownGroup() !== process.ppid) process.exit(125);
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    killOwnGroup(graceMs);
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("disconnect", stop);
  // Keep Node's otherwise unref'ed inherited IPC open while guarding.
  // No messages after readiness are accepted as process control input.
  process.on("message", () => {});
  if (!process.connected) { stop(); return; }
  process.send({ type: "guardian-ready" }, err => { if (err) stop(); });
}

function workerMain(graceMs, faultFixture) {
  // /bin/ps is scoped to the current process, never a process scan.
  if (!process.send || process.platform !== "darwin" || process.pid <= 1 ||
      !validGrace(graceMs) || ownGroup() !== process.pid) process.exit(125);

  let launched = false, stopping = false, guardianReady = false;
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("disconnect", stop);
  function send(data) {
    if (!process.connected) return;
    try { process.send(data, err => { if (err) stop(); }); } catch { stop(); }
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    if (!launched) { process.exit(0); return; }
    // Zero can only target the supervisor's own verified group; no saved PID
    // or anything supplied through launch IPC can be a terminating target.
    killOwnGroup(graceMs);
  }
  process.on("message", m => {
    if (faultFixture && launched && m?.type === "fixture-self-crash") {
      process.kill(process.pid, "SIGKILL"); // only this live process can target itself
      return;
    }
    if (m?.type === "stop") { stop(); return; }
    if (stopping || launched || !guardianReady || !guardian.connected || m?.type !== "launch") return;
    launched = true;
    const child = spawn(m.executable, m.args, { cwd: m.cwd, env: m.env,
      stdio: m.observe ? ["ignore", "pipe", "pipe"] : "ignore" });
    let observed = 0;
    if (m.observe) for (const output of [child.stdout, child.stderr])
      output.on("data", chunk => {
        const keep = chunk.subarray(0, Math.max(0, 2048 - observed));
        observed += keep.length;
        if (keep.length) send({ type: "fixture-output", text: keep.toString("utf8") });
      });
    child.once("spawn", () => send({ type: "started" }));
    child.once("error", stop);
    child.once("close", (code, signal) => {
      send({ type: "root-result", code, signal });
      stop(); // A naturally exiting root can still leave children.
    });
    // "close" may wait on streams inherited by a child. Begin cleanup on
    // "exit" as well; captured output remains bounded and is drained above.
    child.once("exit", stop);
  });
  if (!process.connected) { stop(); return; }
  const guardian = spawn(process.execPath, [self, guardianArg, String(graceMs)], {
    env: process.env, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  guardian.on("error", stop);
  guardian.on("exit", stop);
  guardian.on("disconnect", stop);
  guardian.on("message", m => {
    if (!stopping && !guardianReady && guardian.connected && m?.type === "guardian-ready") {
      guardianReady = true;
      send({ type: "group-ready" });
    }
  });
}
if (process.argv[1] === self) {
  if (process.argv[2] === workerArg) workerMain(Number(process.argv[3]), process.argv[4] === "--offline-fault-fixture");
  if (process.argv[2] === guardianArg) guardianMain(Number(process.argv[3]));
}
