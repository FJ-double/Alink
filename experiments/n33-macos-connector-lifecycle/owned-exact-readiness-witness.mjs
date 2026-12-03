// Standalone, opt-in witness for the exact N38 hosted readiness-rejection case.
import cp from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { release } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { interpretDarwinGroupProbeError } from "./owned-process-group.mjs";
import { sampleSupplemental, signalZeroLabel, summarizeWitness, witnessExitCode } from "./owned-exact-natural-exit-witness.mjs";

const self = fileURLToPath(import.meta.url);
const fixture = fileURLToPath(new URL("controller.test.mjs", import.meta.url));
const adapter = fileURLToPath(new URL("owned-process-group.mjs", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const controller = fileURLToPath(new URL("../../src/alink-public-connector.ts", import.meta.url));
const previous = fileURLToPath(new URL("owned-exact-natural-exit-witness.mjs", import.meta.url));
const gate = "ALINK_N38_OWNED_READINESS_WITNESS";
const marker = "ALINK_N38_READINESS_WITNESS ";
const testPattern = "--test-name-pattern=^Readiness rejection cannot lose the already handed-over Mac group claim$";
const artifacts = new Map([
  [fixture, "f1956fb8c5b853a3332272007fa328df726121233f0ee4db7263cd87edccf7a5"],
  [adapter, "f1ed67c10928730da7fd77ef99b759fe55af9d6feb39feda4884ff1599e88ef5"],
  [controller, "1f697be7e51580b8b5d98e95805347e25ac7560fdfaa1afeb0820efbf6f5a5d1"],
  [previous, "370ecaf87c171f67924a6081cfa08e17f93767ab663226c73ea984bddadfdad4"],
]);

export function exactReadyWorker(command, args, options, expectedNode, expectedAdapter) {
  return command === expectedNode && Array.isArray(args) && args.length === 3 &&
    args[0] === expectedAdapter && args[1] === "--alink-isolated-group-worker" && args[2] === "200" &&
    options?.detached === true && Array.isArray(options.stdio) && options.stdio[3] === "ipc";
}

export function describeProbe(error, accepted = false) {
  if (accepted) return { label: "accepted", code: null, errno: null, syscall: null };
  const label = signalZeroLabel(error);
  const diagnostics = interpretDarwinGroupProbeError(error, "armed")?.diagnostic;
  return {
    label,
    code: diagnostics?.code ?? (label === "ESRCH" ? "ESRCH" : null),
    errno: Number.isSafeInteger(error?.errno) && Math.abs(error.errno) <= 4096 ? error.errno : null,
    syscall: error?.syscall === "kill" ? "kill" : null,
  };
}

export function finishReadiness(trace, code, signal, timedOut = false, processErrored = false) {
  const normalize = row => {
    if (!row || !["accepted", "ESRCH", "EPERM", "other-error"].includes(row.label) ||
        !Number.isInteger(row.ms) || row.ms < 0 || row.ms > 13000) return;
    const safe = describeProbe(row, row.label === "accepted");
    if (safe.label === row.label) return { ...safe, ms: row.ms };
  };
  const firstProbe = normalize(trace?.firstProbe);
  const firstRefusal = normalize(trace?.firstRefusal);
  const summary = summarizeWitness(firstProbe && (trace?.firstRefusal === undefined || firstRefusal) ? trace : undefined,
    code, signal, timedOut, processErrored);
  if (summary.status !== "observed") return summary;
  const { phases } = summary;
  const original = phases.filter(e => e.phase.startsWith("original-"));
  const refused = original.find(e => ["original-EPERM", "original-other-error"].includes(e.phase));
  const firstLabel = firstProbe.label === "accepted" ? "original-first-accepted" : "original-" + firstProbe.label;
  if (original[0]?.phase !== firstLabel || (refused?.phase ?? null) !==
      (firstRefusal ? "original-" + firstRefusal.label : null) ||
      (firstRefusal && (firstRefusal.ms < firstProbe.ms || code === 0)) ||
      (code === 0 && !original.some(e => e.phase === "original-ESRCH")) ||
      !phases.some(e => e.phase === "group-ready") ||
      phases.some(e => e.phase === "connector-started") ||
      !phases.some(e => e.phase === "observer-parent-exit-callback" && e.ms <= firstProbe.ms) ||
      (firstRefusal && !["EPERM", "other-error"].includes(firstRefusal.label))) {
    return { status: "observation-unavailable", inheritedExitCode: code, interrupted: summary.interrupted };
  }
  return { ...summary, firstProbe, ...(firstRefusal ? { firstRefusal } : {}) };
}

function installObserver() {
  const spawn = cp.spawn, kill = process.kill, baseline = performance.now();
  const elapsed = () => Math.round((performance.now() - baseline) / 10) * 10;
  const phases = [];
  const record = phase => { if (phases.length < 28) phases.push({ phase, ms: elapsed() }); };
  let worker, reaped = false, groupReady = false, samples = 0;
  let firstProbe, firstRefusal;
  cp.spawn = function(command, args, options) {
    const child = Reflect.apply(spawn, this, arguments);
    if (!worker && exactReadyWorker(command, args, options, process.execPath, adapter)) {
      worker = child;
      record("owned-supervisor-spawned");
      child.on("message", message => {
        if (message?.type === "group-ready") { groupReady = true; record("group-ready"); }
        else if (message?.type === "started") record("connector-started");
        else if (message?.type === "root-result") record("direct-root-result");
      });
      child.once("exit", () => { reaped = true; record("observer-parent-exit-callback"); });
    }
    return child;
  };
  syncBuiltinESMExports();
  process.kill = function(pid, signal) {
    if (!worker || !reaped || !groupReady || !Number.isSafeInteger(worker.pid) ||
        worker.pid <= 1 || pid !== -worker.pid || signal !== 0) return Reflect.apply(kill, this, arguments);
    try {
      const value = Reflect.apply(kill, this, arguments);
      if (!firstProbe) {
        firstProbe = { ...describeProbe(undefined, true), ms: elapsed() };
        record("original-first-accepted");
      }
      return value;
    } catch (error) {
      const reading = { ...describeProbe(error), ms: elapsed() };
      firstProbe ??= reading;
      record("original-" + reading.label);
      if (reading.label !== "ESRCH" && !firstRefusal) {
        firstRefusal = reading;
        if (reading.label === "EPERM") {
          // Non-signaling evidence only and no result returned to the test.
          void sampleSupplemental(() => kill.call(process, pid, 0), record)
            .then(count => { samples = count; }, () => {});
        }
      }
      throw error; // retain the inherited verdict and the exact syscall error
    }
  };
  process.once("beforeExit", () => {
    cp.spawn = spawn;
    syncBuiltinESMExports();
    process.kill = kill;
    writeSync(1, marker + JSON.stringify({ phases, samples, firstProbe, firstRefusal }) + "\n");
  });
}

async function run() {
  // Require the same platform family and exact Node release as retry job.
  if (process.platform !== "darwin" || process.arch !== "arm64" ||
      !release().startsWith("24.") || process.version !== "v24.23.0") return { status: "runtime-mismatch" };
  for (const [file, digest] of artifacts)
    if (createHash("sha256").update(readFileSync(file)).digest("hex") !== digest)
      return { status: "fixture-hash-mismatch" };
  try { import.meta.resolve("tsx"); } catch { return { status: "expected-tsx-missing" }; }

  const timeout = AbortSignal.timeout(12500);
  const child = cp.spawn(process.execPath, ["--import", "tsx", "--import", self,
    "--test", "--test-isolation=none", testPattern, fixture], {
      cwd: root, env: { HOME: process.cwd(), TMPDIR: process.cwd(), LANG: "C", [gate]: "1" },
      stdio: ["ignore", "pipe", "pipe"], signal: timeout,
    });
  child.stderr.resume();
  let payload, errored = false;
  createInterface({ input: child.stdout }).on("line", line => {
    if (line.startsWith(marker)) try { payload = JSON.parse(line.slice(marker.length)); } catch {}
  });
  return new Promise(resolve => {
    child.once("error", () => { errored = true; });
    child.once("close", (code, signal) => resolve(finishReadiness(payload, code, signal, timeout.aborted, errored)));
  });
}

if (process.platform === "darwin" && process.env[gate] === "1" && process.argv[1] === fixture &&
    process.execArgv.includes("--test-isolation=none") && process.execArgv.includes(testPattern)) installObserver();
else if (process.argv[1] === self && process.argv.length === 3 &&
         process.argv[2] === "--run-exact-readiness-witness") {
  let summary;
  try { summary = await run(); } catch { summary = { status: "observation-error" }; }
  console.log(JSON.stringify(summary));
  process.exitCode = witnessExitCode(summary);
}
