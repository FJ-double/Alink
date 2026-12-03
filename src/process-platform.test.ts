import assert from "node:assert/strict";
import childProcess, { ChildProcess, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executionContract, resolveShellCommand, terminateProcessTree } from "./process-platform.js";
import { HeadTailBuffer, ProcessSessionManager } from "./process-sessions.js";
import { waitForWindowsRunnerReady } from "./windows-runner-ready.js";

test("Windows runner readiness verifies exact IPC identity and cleans up listeners", async () => {
  const identity = { executionId: "fixture", generation: 2 };
  const ready = { ...identity, type: "READY", sequence: 1 };
  const child = new ChildProcess();
  let accepted = false;
  const wait = () => waitForWindowsRunnerReady(child, identity, "ready timeout", code => `exit ${code}`);
  const pending = wait().then(() => { accepted = true; });
  child.emit("message", { ...ready, generation: 1 });
  child.emit("message", { ...ready, sequence: 2 });
  child.emit("message", { ...ready, executionId: "different" });
  await Promise.resolve();
  assert.equal(accepted, false);
  child.emit("message", ready);
  await pending;
  for (const listener of ["message", "exit", "error"]) assert.equal(child.listenerCount(listener), 0);
  for (const [event, args, expected] of [
    ["exit", [7, null], /exit 7/], ["error", [new Error("spawn failed")], /spawn failed/],
  ] as const) {
    const pending = wait();
    child.emit(event, ...args);
    await assert.rejects(pending, expected);
    for (const listener of ["message", "exit", "error"]) assert.equal(child.listenerCount(listener), 0);
  }
});

test("Command output keeps exact Unicode heads, tails and truncation markers", () => {
  const buffer = new HeadTailBuffer(9);
  for (const text of ["头🙂abc", "中\r\n", "tail😎"]) buffer.append(text);
  assert.deepEqual(buffer.drain(100), {
    output: "头🙂abc\n... output truncated (4 characters omitted) ...\nail😎", truncated: true,
  });
  assert.deepEqual(buffer.drain(100), { output: "", truncated: false });

  const marker = "\n... output truncated ...\n";
  for (const text of ["A🙂BC", "字😎xyz", "ZZ"]) buffer.append(text);
  assert.deepEqual(buffer.drain(marker.length + 4), { output: "A🙂" + marker + "ZZ", truncated: true });

  const pairing = new HeadTailBuffer(4);
  pairing.append("head");
  pairing.append("\ud83d");
  pairing.append("\ude42");
  assert.deepEqual(pairing.drain(100), {
    output: "he\n... output truncated (2 characters omitted) ...\nd🙂", truncated: true,
  });
});

test("Command polls unregister on timeout and share the terminal receipt", { timeout: 15_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "alink-command-polls-"));
  const manager = new ProcessSessionManager({ maxCompletedSessions: 1 });
  t.after(async () => { manager.shutdown(); await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const fixture = join(cwd, "fixture.cjs");
  await writeFile(fixture, 'process.stdin.once("data", () => { process.stdin.destroy(); process.stdout.write("DONE"); });');
  const shell = resolveShellCommand("", process.platform, process.env, process.platform === "win32").executable;
  const prefix = /(?:^|[\\/])pwsh(?:\.exe)?$/i.test(shell) ? "& " : "";
  const command = `${prefix}"${process.execPath}" "${fixture}"`;
  const workspaceId = "fixture";
  const start = () => manager.start({ command, workspaceId, cwd, yieldTimeMs: 0 });
  const initial = await start();
  assert.ok(initial.running && initial.sessionId !== undefined);
  const lookup = { workspaceId, sessionId: initial.sessionId };
  const sessions = (manager as unknown as { sessions: Map<number, {
    exitWaiters: Set<() => void>;
    process?: unknown;
  }> }).sessions;
  const session = sessions.get(initial.sessionId)!;

  const short = await Promise.all(Array.from({ length: 12 }, () => manager.write({ ...lookup, yieldTimeMs: 0 })));
  assert.ok(short.every(snapshot => snapshot.running));
  assert.equal(session.exitWaiters.size, 0);

  const waiting = Array.from({ length: 6 }, () => manager.write({ ...lookup, yieldTimeMs: 5_000 }));
  assert.equal(session.exitWaiters.size, waiting.length);
  const terminal = await Promise.all([...waiting, manager.write({ ...lookup, chars: "finish", yieldTimeMs: 5_000 })]);
  assert.ok(terminal.every(receipt => !receipt.running && receipt.exitCode === 0 && receipt.output === "DONE"));
  assert.equal(terminal.filter(receipt => !receipt.terminalReplay).length, 1);
  assert.equal(session.exitWaiters.size, 0);
  assert.equal(session.process, undefined);

  const next = await start();
  assert.ok(next.running && next.sessionId !== undefined);
  const second = await manager.write({ workspaceId, sessionId: next.sessionId, chars: "finish", yieldTimeMs: 5_000 });
  assert.equal(second.output, "DONE");
  await assert.rejects(manager.write(lookup), /Unknown process session/);
  assert.equal((await manager.write({ workspaceId, sessionId: next.sessionId })).terminalReplay, true);
});

test("missing PowerShell 7 falls back to a runnable CMD with its actual path", { skip: process.platform !== "win32" }, () => {
  const shell = resolveShellCommand("echo CMD_FALLBACK_OK", "win32", { ComSpec: process.env.ComSpec, PATH: "", ProgramFiles: "Z:\\taskquay-no-powershell" });
  assert.match(shell.executable, /cmd\.exe$/i);
  const result = spawnSync(shell.executable, shell.args, { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0); assert.match(result.stdout, /CMD_FALLBACK_OK/);
});
test("installed PowerShell 7 including execution aliases is preferred; TTY reports pipe fallback", { skip: process.platform !== "win32" }, t => {
  const located = spawnSync("where.exe", ["pwsh.exe"], { encoding: "utf8", windowsHide: true });
  if (located.status !== 0) return t.skip("PowerShell 7 is not installed.");
  const shell = resolveShellCommand("$PSVersionTable.PSVersion.Major");
  assert.match(shell.executable, /pwsh\.exe$/i);
  const result = spawnSync(shell.executable, shell.args, { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0); assert(Number(result.stdout.trim()) >= 7);
  assert.equal(executionContract(true).shell,
    resolveShellCommand("", process.platform, process.env, true).executable);
  assert.equal(executionContract(true).transport, "pipe");
  assert.equal(executionContract(true).ptyCapability, "pipe_fallback");
});
test("managed Windows Job never reports or runs a WindowsApps PowerShell execution alias", { skip: process.platform !== "win32" }, () => {
  const ordinary = resolveShellCommand("echo safe");
  const job = resolveShellCommand("echo safe", process.platform, process.env, true);
  assert.doesNotMatch(job.executable, /[\\/]Microsoft[\\/]WindowsApps[\\/]pwsh\.exe$/i);
  if (/[\\/]Microsoft[\\/]WindowsApps[\\/]pwsh\.exe$/i.test(ordinary.executable)) {
    assert.match(job.executable, /cmd\.exe$/i);
  }
  assert.equal(executionContract(false, true).shell, job.executable);
});
test("Job shell discovery skips only aliases that cannot affect selection", t => {
  const alias = String.raw`C:\fixture\Microsoft\WindowsApps\pwsh.exe`;
  const native = String.raw`C:\fixture\PowerShell\pwsh.exe`;
  const calls: string[] = [];
  let candidates: string[] = [];
  let aliasVersion = "7";
  const mock = t.mock.method(childProcess, "spawnSync", (file: string) => {
    calls.push(file);
    return { status: 0, stdout: file === "where.exe" ? candidates.join("\r\n") : file === alias ? aliasVersion : "7" };
  });
  syncBuiltinESMExports();
  try {
    function select(path: string, listed: string[], expected: string, probes: string[], jobSafe = true) {
      calls.length = 0;
      candidates = listed;
      const env = { PATH: path, ProgramFiles: String.raw`Z:\alink-fixture`, ComSpec: "cmd.exe" };
      assert.equal(resolveShellCommand("echo ok", "win32", env, jobSafe).executable, expected);
      assert.deepEqual(calls, ["where.exe", ...probes]);
    }
    select("alias-only", [alias], "cmd.exe", []);
    select("native-first", [native, alias], native, [native]);
    select("alias-first", [alias, native], "cmd.exe", [alias]);
    select("unmanaged", [alias], alias, [alias], false);
    aliasVersion = "5";
    select("unusable-alias-first", [alias, native], native, [alias, native]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
test("an exited root never targets a potentially reused Windows PID", () => {
  let calls = 0;
  const runtime = { platform: "win32" as const, killGroup: () => { throw new Error("unexpected POSIX path"); }, killWindowsTree: () => { calls++; return true; } };
  terminateProcessTree({ pid: 42, exitCode: 0, kill: () => true }, "SIGTERM", false, runtime);
  assert.equal(calls, 0);
  terminateProcessTree({ pid: 42, exitCode: null, kill: () => true }, "SIGTERM", false, runtime);
  assert.equal(calls, 1);
});
test("POSIX uses its native shell and signals only a live detached group", () => {
  const shell=resolveShellCommand("printf ok", "linux", {});
  assert.deepEqual(shell,{executable:"/bin/sh",args:["-c","printf ok"]});
  const calls:unknown[]=[];
  const runtime={platform:"linux" as const,killGroup:(pid:number,signal:NodeJS.Signals)=>{calls.push([pid,signal]);},killWindowsTree:()=>{throw Error("unexpected Windows path");}};
  terminateProcessTree({pid:42,exitCode:null,kill:()=>{throw Error("unexpected root signal");}},"SIGTERM",true,runtime);
  terminateProcessTree({pid:42,exitCode:0,kill:()=>true},"SIGTERM",true,runtime);
  assert.deepEqual(calls,[[42,"SIGTERM"]]);
});
