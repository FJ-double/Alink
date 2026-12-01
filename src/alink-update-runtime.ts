import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAlinkAdmin } from "./alink-admin.js";
import { alinkEnvironment, initAlink, loadAlinkConfig } from "./alink-home.js";
import { AlinkService } from "./alink-service.js";

export async function verifyAlinkUpdateRuntime(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "alink-update-probe-"));
  try {
    const env = alinkEnvironment({ ALINK_HOME: home });
    initAlink(env);
    const loadProbeConfig = (isolated: NodeJS.ProcessEnv) => {
      const config = loadAlinkConfig(isolated);
      return { ...config, host: "127.0.0.1", port: 0, liteAdminPort: 0,
        logging: { ...config.logging, level: "silent" as const } };
    };
    const config = loadProbeConfig(env);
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
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
