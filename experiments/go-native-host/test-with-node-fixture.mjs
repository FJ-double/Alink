import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [go, nodePackage, contract, cache, moduleCache] = process.argv.slice(2).map(value => resolve(value));
const moduleAt = name => pathToFileURL(join(nodePackage, "dist", `${name}.js`));
const { initAlink, loadAlinkConfig } = await import(moduleAt("alink-home"));
const { setDevspaceConfigValues } = await import(moduleAt("user-config"));
const { ExecutionCoordinator } = await import(moduleAt("execution-coordinator"));
const home = await realpath(await mkdtemp(join(tmpdir(), "alink-go-component-")));
try {
  const workspace = join(home, "workspace");
  const env = { ...process.env, ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home };
  initAlink(env);
  await mkdir(workspace);
  await writeFile(join(workspace, "sample.txt"), "phase-zero fixture\r\n第二行🙂\r\nthird line\r\n");
  setDevspaceConfigValues([
    { path: ["tools", "liteAllowedTools"], value: ["list_roots", "read"] },
    { path: ["workspaces", "allowedRoots"], value: [workspace] },
    { path: ["workspaces", "liteRootRules"], value: [{ path: workspace, read: true }] },
  ], env);
  new ExecutionCoordinator(loadAlinkConfig(env).stateDir).close();
  const test = spawnSync(go, ["test", "-mod=readonly", "-count=1", "-v"], {
    cwd: import.meta.dirname,
    env: { ...env, GOENV: "off", GOTOOLCHAIN: "local", GO111MODULE: "on", GOPROXY: "off", GOCACHE: cache,
      ...(moduleCache ? { GOMODCACHE: moduleCache } : {}),
      ALINK_NATIVE_NODE_HOME: home, ALINK_NATIVE_CONTRACT: contract },
    stdio: "inherit",
  });
  if (test.error) throw test.error;
  process.exitCode = test.status ?? 1;
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
