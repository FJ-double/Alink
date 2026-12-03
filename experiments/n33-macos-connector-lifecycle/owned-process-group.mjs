// N33 Mac-only isolated prototype. No production, package or network wiring.
import { execFileSync, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const self = fileURLToPath(import.meta.url);
const workerArg = "--alink-isolated-group-worker";
const unconfirmed = () => Error("Darwin connector exit unconfirmed.");
const startFailed = () => Error("Darwin connector failed to start.");

export function startOwnedDarwinGroup({ executable, args, cwd, env, graceMs = 500, onFixtureOutput }) {
  if (process.platform !== "darwin" || !isAbsolute(executable) || !isAbsolute(cwd) ||
      !Array.isArray(args) || !args.every(x => typeof x === "string") ||
      !Number.isInteger(graceMs) || graceMs < 1 || graceMs > 2000)
    throw TypeError("Invalid isolated Darwin connector plan.");
  const worker = spawn(process.execPath, [self, workerArg], {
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
      worker.send({ type: "launch", executable, args, cwd, env, graceMs,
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
    if (!armed) { closed.resolve(); return; }
    void observeGroupGone(worker.pid).then(closed.resolve, closed.reject);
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
  return { started: started.promise, rootResult: root.promise, closed: closed.promise,
    stop: async () => { requestStop(); } };
}

async function observeGroupGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw unconfirmed();
  const end = performance.now() + 2500;
  do {
    // This cannot signal or kill a reused group. Reuse means no proof,
    // which is intentionally a conservative refusal to reconnect.
    try { process.kill(-pid, 0); } catch (err) {
      if (err?.code === "ESRCH") return;
      throw unconfirmed();
    }
    await delay(25);
  } while (performance.now() < end);
  throw unconfirmed();
}

function workerMain() {
  // This is /bin/ps scoped to the current process, never a process scan.
  if (!process.send || process.platform !== "darwin" || process.pid <= 1 ||
      Number(execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "pgid="], {
        encoding: "utf8", timeout: 1000,
      }).trim()) !== process.pid) process.exit(125);

  let launched = false, stopping = false, graceMs = 500;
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
    process.kill(0, "SIGTERM");
    setTimeout(() => process.kill(0, "SIGKILL"), graceMs);
  }
  process.on("message", m => {
    if (m?.type === "stop") { stop(); return; }
    if (stopping || launched || m?.type !== "launch") return;
    launched = true;
    graceMs = m.graceMs;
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
  send({ type: "group-ready" });
}
if (process.argv[1] === self && process.argv[2] === workerArg) workerMain();
