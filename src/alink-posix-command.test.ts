import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { fileURLToPath } from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {ProcessSessionManager} from "./process-sessions.js";
import {WorkLedger} from "./work-ledger.js";
import { nativePosixBootIdentity, posixGroupAbsent } from "./posix-boot-identity.js";
import {ExecutionCoordinator} from "./execution-coordinator.js";
import {recoverCommandClaims} from "./command-claim-recovery.js";
import {nativeRecoveryProbe} from "./windows-recovery-observer.js";

test("POSIX commands preserve an exact boot receipt and quarantine surviving group members",{
  skip:process.platform!=="darwin",timeout:20000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"alink-posix-"));
  const root=join(dir,"work"),state=join(dir,"state");
  await mkdir(join(root,".git"),{recursive:true});
  const manager=new ProcessSessionManager({stateDir:state,posixCommandRecovery:true});
  const ledger=new WorkLedger(state);
  t.after(async()=>{manager.shutdown();ledger.close();await delay(3200);await rm(dir,{recursive:true,force:true});});
  const native=nativePosixBootIdentity();assert.ok(native);
  const run=(key:string)=>ledger.begin({root,workspaceId:"posix",workItemId:"posix",runKey:key,title:key,
    origin:{entryPoint:"other_mcp",evidence:"server_entry"}});
  const exec=(key:string,command:string)=>manager.start({workspaceId:"posix",workspaceRoot:root,cwd:root,command,
    workRunId:run(key).id,requestKey:key,yieldTimeMs:5000});
  const normal=await exec("normal","printf POSIX_OK");
  assert.equal(normal.exitCode,0);assert.match(normal.output,/POSIX_OK/);
  assert.match(normal.executionId ?? "", /^ex_[a-f0-9]{32}$/);
  await assert.rejects(exec("normal","printf DO_NOT_REPLAY"),/RECORDED_OPERATION/);
  assert.equal((ledger.db.prepare("select status from console_operations where id=?").get(normal.operationId) as {status:string}).status,"completed");
  assert.equal((ledger.db.prepare("select count(*) n from alink_posix_command_claims").get() as {n:number}).n,0);
  const background=await exec("background","sleep 3 </dev/null >/dev/null 2>&1 &");
  assert.equal(background.running,false);
  assert.match(background.output,/claim retained/);
  const claim=ledger.db.prepare("select claim_id,boot_id,machine_id from alink_posix_command_claims").get() as {claim_id:string;boot_id:string;machine_id:string};
  assert.equal(claim.boot_id,native.boot);assert.equal(claim.machine_id,native.machine);
  assert.equal(background.claimId, claim.claim_id);
  assert.equal(background.resourceState, "reconcile_required");
  assert.deepEqual(manager.recoverTasks(root,"recover",claim.claim_id).items[0], {
    claimId: claim.claim_id, status: "quarantined", reason: "POSIX_SAME_BOOT_REQUIRES_RECONCILIATION",
    resourceState: "reconcile_required",
  });
  await assert.rejects(exec("blocked","echo DO_NOT_RUN"),/occupied/);

  const drainRoot = join(dir, "drain");
  await mkdir(join(drainRoot, ".git"), {recursive: true});
  const drainRun = ledger.begin({root: drainRoot, workspaceId: "drain", workItemId: "drain",
    runKey: "drain", title: "drain", origin: {entryPoint: "other_mcp", evidence: "server_entry"}});
  const drain = await manager.start({workspaceId: "drain", workspaceRoot: drainRoot, cwd: drainRoot,
    command: "sleep 5 &", requestKey: "drain", workRunId: drainRun.id, yieldTimeMs: 5000});
  assert.equal(drain.running, false);
  assert.equal(drain.outputTruncated, true);
  assert.equal(drain.resourceState, "reconcile_required");
  assert.match(drain.output, /POSIX_STDIO_DRAIN_UNVERIFIED/);
});

test("macOS recovery checks durable dispatch, operation scope and kernel boot before settling", {
  skip: process.platform !== "darwin",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "alink-posix-recovery-"));
  const root = join(dir, "work"), state = join(dir, "state");
  await mkdir(join(root, ".git"), {recursive: true});
  const coordinator = new ExecutionCoordinator(state);
  const ledger = new WorkLedger(state);
  t.after(async () => {
    ledger.close();
    coordinator.close();
    await rm(dir, {recursive: true, force: true});
  });
  const identity = nativePosixBootIdentity();
  assert.ok(identity);
  const run = ledger.begin({root, workspaceId: "posix", workItemId: "recover", runKey: "gate", title: "gate",
    origin: {entryPoint: "other_mcp", evidence: "server_entry"}});
  const claim = coordinator.acquire({workspaceRoot: root, kind: "command"});
  const operation = ledger.operation({runId: run.id, requestKey: "command:gate", kind: "command",
    label: "gate", status: "starting"});
  ledger.db.prepare("insert into alink_posix_command_claims values(?,?,?,?)")
    .run(claim.id, operation, identity.machine, identity.boot);
  const wrongMachine = {...nativeRecoveryProbe, posixBoot: () => ({...identity, machine: "0".repeat(64)})};
  const previousBoot = {...nativeRecoveryProbe, posixBoot: () => ({...identity, boot: "0".repeat(64)})};
  const recover = (action: "inspect" | "recover", probe = nativeRecoveryProbe) =>
    recoverCommandClaims(ledger.db, {root: ledger.getProject(run.project_id).root, action, claimId: claim.id}, probe).items[0];
  assert.equal(recover("recover", wrongMachine)?.status, "quarantined");
  assert.equal(recover("inspect")?.reason, "POSIX_COMMAND_NEVER_DISPATCHED");
  ledger.db.prepare("update console_operations set status='running' where id=?").run(operation);
  assert.equal(recover("recover")?.status, "quarantined");
  assert.equal(recover("inspect", previousBoot)?.reason, "POSIX_PREVIOUS_BOOT_VERIFIED");
  ledger.db.prepare("update console_operations set status='starting' where id=?").run(operation);
  assert.equal(recover("recover")?.reason, "POSIX_COMMAND_NEVER_DISPATCHED");
  assert.equal(recover("recover")?.status, "released");
  assert.equal((ledger.db.prepare("select status from console_operations where id=?").get(operation) as {status:string}).status,"failed");
  assert.equal((ledger.db.prepare("select count(*) n from execution_claims").get() as {n:number}).n,0);
  assert.equal((ledger.db.prepare("select count(*) n from command_claim_recoveries").get() as {n:number}).n,1);
});

test("macOS keeps a crashed command claim when a reparented descendant survives the original group", {
  skip: process.platform !== "darwin", timeout: 20_000,
}, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "alink-command-crash-")));
  const root = join(directory, "work"), state = join(directory, "state");
  const marker = (name: string) => join(directory, name);
  const exists = (name: string) => access(marker(name)).then(() => true, () => false);
  const waitFor = async (check: () => boolean | Promise<boolean>, message: string) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await check()) return;
      await delay(25);
    }
    assert.fail(message);
  };
  await mkdir(join(root, ".git"), { recursive: true });
  const worker = marker("process-fixture.mjs");
  await writeFile(worker, `
    import { spawn } from "node:child_process";
    import { existsSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    const [script, role] = process.argv.slice(1);
    const marker = name => join(dirname(script), name);
    const spawnRole = (role, detached = false) => {
      const child = spawn(process.execPath, [script, role], { detached, stdio: "ignore" });
      child.unref();
    };
    if (role === "session") {
      writeFileSync(marker("session"), String(process.pid));
      spawnRole("survivor");
    } else {
      if (role === "root") spawnRole("session", true);
      writeFileSync(marker(role), String(process.pid));
      const deadline = Date.now() + 12_000;
      const keepAlive = setInterval(() => {
        if (existsSync(marker("stop-" + role)) || Date.now() > deadline) {
          clearInterval(keepAlive);
          writeFileSync(marker("exited-" + role), "exited");
        }
      }, 25);
    }
  `);
  const quote = (argument: string) => "'" + argument.replaceAll("'", "'\\''") + "'";
  const command = `exec ${quote(process.execPath)} ${quote(worker)} root`;
  const host = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", `
    import { ProcessSessionManager } from "./process-sessions.ts";
    import { WorkLedger } from "./work-ledger.ts";
    const [root, state, command] = process.argv.slice(1);
    const ledger = new WorkLedger(state);
    const manager = new ProcessSessionManager({ stateDir: state, posixCommandRecovery: true });
    const run = ledger.begin({ root, workspaceId: "posix", workItemId: "crash", runKey: "crash", title: "crash",
      origin: { entryPoint: "other_mcp", evidence: "server_entry" } });
    const result = await manager.start({ workspaceId: "posix", workspaceRoot: root, cwd: root, command,
      workRunId: run.id, requestKey: "crash", yieldTimeMs: 100 });
    process.send({ operation: result.operationId, run: run.id, running: result.running });
  `, root, state, command], { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const exit = once(host, "exit");
  void exit.catch(() => undefined);
  let stderr = "";
  host.stderr?.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  let ledger: WorkLedger | undefined;
  let restarted: ProcessSessionManager | undefined;
  t.after(async () => {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    await exit.catch(() => undefined);
    try {
      for (const role of ["root", "survivor"]) await writeFile(marker("stop-" + role), "stop");
      for (const role of ["root", "survivor"]) {
        if (await exists(role)) await waitFor(() => exists("exited-" + role), `${role} fixture did not exit`);
      }
    } finally {
      restarted?.shutdown();
      ledger?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const result = await Promise.race([
    once(host, "message").then(([value]) => value as { operation: string; run: string; running: boolean }),
    exit.then(([code, signal]) => { throw new Error(`Command fixture host exited (${code ?? signal}): ${stderr}`); }),
  ]);
  assert.equal(result.running, true);
  await waitFor(async () => (await Promise.all(["root", "session", "survivor"].map(exists))).every(Boolean), "fixture processes did not start");
  const pid = async (role: string) => Number(await readFile(marker(role), "utf8"));
  const [rootPid, sessionPid, survivorPid] = await Promise.all([pid("root"), pid("session"), pid("survivor")]);
  const ancestry = (pid: number) => execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid=,pgid="], { encoding: "utf8" })
    .trim().split(/\s+/).map(Number);
  assert.equal(ancestry(rootPid)[1], rootPid);
  await waitFor(() => ancestry(survivorPid)[0] !== sessionPid, "fixture survivor was not reparented");
  assert.equal(ancestry(survivorPid)[1], sessionPid);
  assert.notEqual(sessionPid, rootPid);

  assert.ok(host.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  await writeFile(marker("stop-root"), "stop");
  await waitFor(() => posixGroupAbsent(rootPid), "original command group did not exit");
  assert.equal(ancestry(survivorPid)[1], sessionPid);
  assert.equal(await exists("exited-survivor"), false);

  ledger = new WorkLedger(state);
  const claim = ledger.db.prepare("select claim_id from alink_posix_command_claims where operation_id=?")
    .get(result.operation) as { claim_id: string } | undefined;
  assert.ok(claim);
  restarted = new ProcessSessionManager({ stateDir: state, posixCommandRecovery: true });
  const recover = (action: "inspect" | "recover") => restarted!.recoverTasks(root, action, claim.claim_id).items[0];
  assert.equal(recover("inspect")?.status, "quarantined");
  assert.equal(recover("recover")?.reason, "POSIX_SAME_BOOT_REQUIRES_RECONCILIATION");
  await assert.rejects(restarted.start({ workspaceId: "posix", workspaceRoot: root, cwd: root, command: "printf UNEXPECTED",
    workRunId: result.run, requestKey: "after-crash" }), /occupied/);
  await writeFile(marker("stop-survivor"), "stop");
  await waitFor(() => exists("exited-survivor"), "fixture survivor did not exit");
  assert.equal(recover("recover")?.status, "quarantined");
  assert.ok(ledger.db.prepare("select 1 from alink_posix_command_claims where claim_id=?").get(claim.claim_id));
});
