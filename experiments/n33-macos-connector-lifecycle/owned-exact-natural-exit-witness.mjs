// Additive private experiment for the exact N38 inherited test. Nothing in
// the adapter, fixture or product imports this launcher or changes its gate.
import cp from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const fixture = fileURLToPath(new URL("owned-process-group.test.mjs", import.meta.url));
const adapter = fileURLToPath(new URL("owned-process-group.mjs", import.meta.url));
const gate = "ALINK_N38_OWNED_NATURAL_WITNESS";
const prefix = "ALINK_N38_WITNESS ";
const testPattern = "--test-name-pattern=^Naturally exited root still empties its group$";
const expected = new Map([
  [fixture, "0c8c9f7ce2e30421f2f45f5c218db35d8fc73035632ec4f2005b33279171458a"],
  [adapter, "f1ed67c10928730da7fd77ef99b759fe55af9d6feb39feda4884ff1599e88ef5"],
]);
const allowedPhases = new Set([
  "owned-supervisor-spawned", "group-ready", "connector-started", "direct-root-result",
  "observer-parent-exit-callback", "original-first-accepted", "original-ESRCH",
  "original-EPERM", "original-other-error", "supplemental-accepted",
  "supplemental-ESRCH", "supplemental-EPERM", "supplemental-other-error",
]);

export function isOwnSupervisorSpawn(command, args, options, expectedNode, expectedAdapter) {
  return command === expectedNode && Array.isArray(args) && args.length === 3 &&
    args[0] === expectedAdapter && args[1] === "--alink-isolated-group-worker" && args[2] === "350" &&
    options?.detached === true && Array.isArray(options.stdio) && options.stdio[3] === "ipc";
}
export const signalZeroLabel = error => error?.code === "ESRCH" ? "ESRCH" :
  error?.code === "EPERM" ? "EPERM" : "other-error";

export async function sampleSupplemental(probe, record, now = () => performance.now(), sleep = delay) {
  const start = now();
  let count = 0, previous;
  while (count < 12 && now() - start < 320) {
    await sleep(25);
    if (now() - start > 320) break;
    let label;
    try { probe(); label = "accepted"; } catch (error) { label = signalZeroLabel(error); }
    count++;
    if (label !== previous) record("supplemental-" + label);
    previous = label;
    if (label === "ESRCH" || label === "other-error") break;
  }
  return count;
}

function installWitness() {
  const originalSpawn = cp.spawn;
  const originalKill = process.kill;
  const wallStart = performance.now();
  let worker, reaped = false, trustedGroup = false, supplemental = false, samples = 0;
  const phases = [];
  const record = phase => {
    if (phases.length < 28 && allowedPhases.has(phase))
      phases.push({ phase, ms: Math.round((performance.now() - wallStart) / 10) * 10 });
  };
  cp.spawn = function(command, args, options) {
    const child = Reflect.apply(originalSpawn, this, arguments);
    if (!worker && isOwnSupervisorSpawn(command, args, options, process.execPath, adapter)) {
      worker = child;
      record("owned-supervisor-spawned");
      child.on("message", value => {
        if (value?.type === "group-ready") { trustedGroup = true; record("group-ready"); }
        else if (value?.type === "started") record("connector-started");
        else if (value?.type === "root-result") record("direct-root-result");
      });
      // The actual ChildProcess exit callback, installed before the inherited
      // adapter registers its own callback. This is not a guessed timestamp.
      child.once("exit", () => { reaped = true; record("observer-parent-exit-callback"); });
    }
    return child;
  };
  syncBuiltinESMExports();
  let accepted = false;
  process.kill = function(pid, signal) {
    if (!worker || !reaped || !trustedGroup || !Number.isSafeInteger(worker.pid) ||
        worker.pid <= 1 || pid !== -worker.pid || signal !== 0)
      return Reflect.apply(originalKill, this, arguments);
    try {
      const result = Reflect.apply(originalKill, this, arguments);
      if (!accepted) { accepted = true; record("original-first-accepted"); }
      return result;
    } catch (error) {
      const label = signalZeroLabel(error);
      record("original-" + label);
      if (label === "EPERM" && !supplemental) {
        supplemental = true;
        const exactGroup = pid;
        // Later observations never feed a result back to the original test.
        void sampleSupplemental(() => originalKill.call(process, exactGroup, 0), record)
          .then(value => { samples = value; }, () => {});
      }
      throw error; // preserve original errno, assertion and outcome precisely
    }
  };
  process.once("beforeExit", () => {
    cp.spawn = originalSpawn;
    syncBuiltinESMExports();
    process.kill = originalKill;
    writeSync(1, prefix + JSON.stringify({ phases, samples }) + "\n");
  });
}

function sanitizeTrace(value) {
  if (!value || !Array.isArray(value.phases) || !Number.isInteger(value.samples)) return;
  if (value.phases.length > 28 || value.samples < 0 || value.samples > 12) return;
  if (value.phases.some(entry => !allowedPhases.has(entry?.phase) || !Number.isInteger(entry.ms) ||
      entry.ms < 0 || entry.ms > 13000)) return;
  return { phases: value.phases.map(({ phase, ms }) => ({ phase, ms })), samples: value.samples };
}

export function summarizeWitness(trace, code, signal, timedOut = false, processErrored = false) {
  const outcome = { inheritedExitCode: code, interrupted: signal !== null || timedOut || processErrored };
  const safeTrace = sanitizeTrace(trace);
  if (!safeTrace?.phases.some(entry => entry.phase === "observer-parent-exit-callback"))
    return { status: "observation-unavailable", ...outcome };
  return { status: "observed", ...outcome, ...safeTrace };
}

export function witnessExitCode(result) {
  if (Number.isInteger(result.inheritedExitCode) && result.inheritedExitCode !== 0) return result.inheritedExitCode;
  return result.status === "observed" && result.inheritedExitCode === 0 && result.interrupted === false ? 0 : 2;
}

async function runInherited() {
  if (process.platform !== "darwin") return { status: "unsupported-platform" };
  for (const [path, digest] of expected)
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest)
      return { status: "fixture-hash-mismatch" };
  // Pass only the environment needed by the exact inert test. No provisioner
  // opt-ins, NODE_OPTIONS, historical sessions or secrets are inherited.
  const env = { HOME: process.cwd(), TMPDIR: process.cwd(), LANG: "C", [gate]: "1" };
  const timeout = AbortSignal.timeout(12500);
  const test = cp.spawn(process.execPath, ["--import", self, "--test", "--test-isolation=none",
    testPattern, fixture], {
      env, stdio: ["ignore", "pipe", "pipe"], signal: timeout,
    });
  test.stderr.resume(); // discard the inherited Node reporter's raw stack
  const lines = createInterface({ input: test.stdout });
  let trace;
  lines.on("line", line => {
    if (line.startsWith(prefix)) try { trace = sanitizeTrace(JSON.parse(line.slice(prefix.length))); } catch {}
  });
  let processErrored = false;
  return new Promise(resolve => {
    test.once("error", () => { processErrored = true; });
    test.once("close", (code, signal) => {
      resolve(summarizeWitness(trace, code, signal, timeout.aborted, processErrored));
    });
  });
}

if (process.platform === "darwin" && process.env[gate] === "1" &&
    process.execArgv.includes("--test-isolation=none") && process.execArgv.includes(testPattern) &&
    process.argv[1] === fixture) {
  installWitness();
} else if (process.argv[1] === self && process.argv.length === 3 &&
           process.argv[2] === "--run-inherited-natural-exit-witness") {
  let result;
  try { result = await runInherited(); } catch { result = { status: "observation-error" }; }
  console.log(JSON.stringify(result));
  process.exitCode = witnessExitCode(result);
}
