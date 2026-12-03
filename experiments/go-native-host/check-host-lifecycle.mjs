import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [pack, candidate] = process.argv.slice(2).map(path => resolve(path));
const load = name => import(pathToFileURL(join(pack, "dist", name + ".js")));
const [{ initAlink, loadAlinkConfig }, { setDevspaceConfigValues }, { ExecutionCoordinator }, { withAlinkIdleState }] =
  await Promise.all(["alink-home", "user-config", "execution-coordinator", "alink-maintenance"].map(load));
const root = await realpath(await mkdtemp(join(tmpdir(), "alink-host-lifecycle-")));
const env = { ...process.env, ALINK_HOME: root, DEVSPACE_CONFIG_DIR: root };
let processUnderTest, coordinator;
const processes = [];

function start(runtime) {
  const executable = runtime === "go" ? candidate : process.execPath;
  const args = runtime === "go" ? ["serve"] : [join(pack, "bin", "alink.js"), "serve"];
  const child = spawn(executable, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let error = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { error += chunk; });
  child.stdout.resume();
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, error }));
  const run = { child, done };
  processes.push(run);
  return run;
}

async function expectRefused(runtime, message) {
  processUnderTest = start(runtime);
  const stopped = await Promise.race([processUnderTest.done, delay(10_000, "timeout", { ref: false })]);
  assert.notEqual(stopped, "timeout", runtime + " did not refuse to start");
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.error, message);
}

function request(port, path, owner) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: owner ? "POST" : "GET",
      headers: owner ? { authorization: "Bearer " + owner } : {}, signal: AbortSignal.timeout(1000) },
    response => { response.resume(); response.once("end", () => resolve(response.statusCode)); });
    req.on("error", reject).end();
  });
}

try {
  initAlink(env);
  const listeners = [createServer(), createServer()];
  await Promise.all(listeners.map(server => once(server.listen(0, "127.0.0.1"), "listening")));
  const [mcpPort, adminPort] = listeners.map(server => server.address().port);
  await Promise.all(listeners.map(server => new Promise(done => server.close(done))));
  setDevspaceConfigValues([
    { path: ["server", "port"], value: mcpPort }, { path: ["ui", "liteAdminPort"], value: adminPort },
    { path: ["staticTokens", "enabled"], value: false },
  ], env);
  const config = loadAlinkConfig(env);
  coordinator = new ExecutionCoordinator(config.stateDir);
  const journal = join(config.stateDir, "alink-pending-installation.json");
  const shutdown = () => request(adminPort, "/api/shutdown", config.oauth.ownerToken);

  async function ready(runtime) {
    processUnderTest = start(runtime);
    for (let i = 0; i < 200; i++) {
      if (await request(mcpPort, "/healthz").catch(() => 0) === 200) return;
      if (processUnderTest.child.exitCode !== null) assert.fail((await processUnderTest.done).error);
      await delay(25);
    }
    assert.fail(runtime + " did not become ready");
  }

  await withAlinkIdleState(config.stateDir, () => expectRefused("go", /alink-lifecycle\.sqlite lease/));
  await ready("go");
  const goHost = processUnderTest;
  await assert.rejects(withAlinkIdleState(config.stateDir, async () => assert.fail("maintenance entered a live Go host")),
    /Another Alink host or maintenance/);
  await expectRefused("node", /Another Alink host or maintenance/);
  processUnderTest = goHost;
  const claim = coordinator.acquire({ workspaceRoot: root, kind: "mutation" });
  try { assert.equal(await shutdown(), 409); }
  finally { claim.release(); }
  assert.equal(await shutdown(), 200);
  assert.equal((await goHost.done).code, 0);
  await withAlinkIdleState(config.stateDir, async () => {});

  await writeFile(journal, JSON.stringify({ schema: 3, status: "switching" }));
  await expectRefused("go", /Run recover-installation/);
  await expectRefused("node", /Run recover-installation/);
  await writeFile(journal, "\ufeff" + JSON.stringify({ schema: 3, status: "finished" }));
  await ready("node");
  assert.equal(await shutdown(), 200);
  assert.equal((await processUnderTest.done).code, 0);
  await ready("go");
  assert.ok(processUnderTest.child.kill("SIGKILL"));
  await processUnderTest.done;
  await withAlinkIdleState(config.stateDir, async () => {});
  console.log(JSON.stringify({ platform: process.platform, node_maintenance_lock: "passed", journal_parity: "passed",
    active_claim_shutdown: "refused", after_kill_maintenance: "passed" }));
} finally {
  for (const run of processes) {
    if (run.child.exitCode === null && run.child.signalCode === null) {
      run.child.kill("SIGKILL");
      await run.done.catch(() => undefined);
    }
  }
  coordinator?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
