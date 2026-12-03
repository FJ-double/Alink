import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startAlinkAdmin } from "./alink-admin.js";
import { alinkEnvironment, initAlink, loadAlinkConfigSnapshot } from "./alink-home.js";
import { AlinkService } from "./alink-service.js";
import { alinkUpdateBuildInfo } from "./alink-update-migrations.js";
import { inspect, readJson } from "./alink-installation-journal.js";
import { DEVSPACE_VERSION } from "./version.js";

const execute = promisify(execFile);

async function verifyInstalledNativeHost(home: string) {
  const name = process.platform === "win32" ? "alink-native-host.exe" : "alink-native-host";
  const executable = fileURLToPath(new URL("../bin/" + name, import.meta.url));
  const info = await inspect(executable);
  if (!info) return;
  if (!info.isFile()) throw new Error("The candidate native Alink host is not a regular file.");
  const env = alinkEnvironment({ ...process.env, ALINK_HOME: home });
  delete env.NODE_OPTIONS;
  let reportedVersion: string;
  try {
    const build = alinkUpdateBuildInfo.parse(await readJson(fileURLToPath(new URL("../build-info.json", import.meta.url))));
    if (build.nativeHost?.mutationWorker) {
      const bundle = new URL("./alink-mutation-worker.js", import.meta.url);
      if (!(await inspect(fileURLToPath(bundle)))?.isFile()) throw new Error("The declared Alink mutation worker is missing.");
      const runtime = await import(bundle.href);
      const required = ["loadAlinkConfigSnapshot", "createModernMcpServerAdapter", "loadStdioWorkerRuntime", "ExecutionCoordinator", "registerLiteTools"];
      if (required.some(name => typeof runtime[name] !== "function")) throw new Error("The Alink mutation worker exports are incomplete.");
    }
    if (build.nativeHost?.agentCache) {
      const { prepareAlinkAgentCache } = await import("./alink-agent-cache.js");
      await prepareAlinkAgentCache(true);
    }
    const { stdout } = await execute(executable, ["verify-installed"], {
      env, timeout: 20_000, killSignal: "SIGKILL", windowsHide: true,
    });
    reportedVersion = stdout.trim();
  } catch (cause) {
    throw new Error("The native Alink candidate failed its isolated startup check.", { cause });
  }
  if (reportedVersion !== DEVSPACE_VERSION) throw new Error("The native Alink host reported an unexpected version.");
}

export async function verifyAlinkUpdateRuntime(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "alink-update-probe-"));
  try {
    const env = alinkEnvironment({ ALINK_HOME: home });
    initAlink(env);
    const loadProbeConfig = (isolated: NodeJS.ProcessEnv) => {
      const { config, stored } = loadAlinkConfigSnapshot(isolated);
      return { stored, config: { ...config, host: "127.0.0.1", port: 0, liteAdminPort: 0,
        logging: { ...config.logging, level: "silent" as const } } };
    };
    const { config } = loadProbeConfig(env);
    const service = new AlinkService(config, env, loadProbeConfig);
    const admin = await startAlinkAdmin(config, service);
    try {
      await service.change("start");
      const listener = service.status().listener;
      if (!listener) throw new Error("The candidate MCP listener did not start.");
      const [mcp, settings] = await Promise.all([
        fetch(`http://127.0.0.1:${listener.port}/healthz`, { signal: AbortSignal.timeout(5000) }),
        fetch(admin.url + "/api/settings", { headers: { Authorization: "Bearer " + config.oauth.ownerToken }, signal: AbortSignal.timeout(5000) }),
      ]);
      if (!mcp.ok || !settings.ok) throw new Error("An Alink candidate health request failed.");
      const health = await mcp.json() as { ok?: boolean; name?: string };
      const management = await settings.json() as { service?: { state?: string } };
      if (health.ok !== true || health.name !== "alink" || management.service?.state !== "running") {
        throw new Error("The candidate MCP and management listeners did not report a running service.");
      }
    } finally {
      try { await service.change("stop"); }
      finally { await admin.close(); }
    }
    await verifyInstalledNativeHost(home);
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
