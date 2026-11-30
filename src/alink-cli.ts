#!/usr/bin/env node
import { initAlink, alinkEnvironment, loadAlinkConfig } from "./alink-home.js";
import { DEVSPACE_VERSION } from "./version.js";

async function main() {
  const [command = "serve", ...args] = process.argv.slice(2);
  if (args.length) throw new Error("Usage: alink [init|serve|shutdown|owner-token|version|help]");
  if (["version", "--version", "-v"].includes(command)) { console.log(DEVSPACE_VERSION); return; }
  if (["help", "--help", "-h"].includes(command)) {
    console.log("Alink — local MCP and Agent execution\nUsage: alink [init|serve|shutdown|owner-token|version|help]\nALINK_HOME overrides the dedicated data directory.");
    return;
  }
  const env = alinkEnvironment();
  if (command === "init") { console.log("Alink initialized: " + initAlink(env)); return; }
  const config = loadAlinkConfig(env);
  if (command === "owner-token") { console.log(config.oauth.ownerToken); return; }
  if (command === "shutdown") {
    const response = await fetch("http://127.0.0.1:" + config.liteAdminPort + "/api/shutdown", {
      method: "POST", headers: { Authorization: "Bearer " + config.oauth.ownerToken },
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json() as { stopped?: boolean; error?: string };
    if (!response.ok || result.stopped !== true) throw new Error(result.error ?? "Safe shutdown not confirmed.");
    console.log("Alink idle shutdown accepted.");
    return;
  }
  if (command !== "serve") throw new Error("Unknown Alink command. Run alink help.");
  // Existing shared subprocess code uses DEVSPACE_CONFIG_DIR internally.
  // Never inherit the other product's owner credential.
  process.env.DEVSPACE_CONFIG_DIR = config.configDir;
  process.env.ALINK_HOME = env.ALINK_HOME;
  process.env.ALINK_RUNTIME = "1";
  delete process.env.DEVSPACE_OAUTH_OWNER_TOKEN;
  const { AlinkService } = await import("./alink-service.js");
  const { startAlinkAdmin } = await import("./alink-admin.js");
  const service = new AlinkService(config, env, loadAlinkConfig);
  const admin = await startAlinkAdmin(config, service);
  console.log("Alink local management: " + admin.url);
  try {
    await service.change("start");
    console.log("Alink MCP: " + new URL("/mcp", config.publicBaseUrl).toString());
  } catch (error) {
    console.error("MCP startup failed; management remains available:", error instanceof Error ? error.message : String(error));
  }
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    try { await service.change("stop"); await admin.close(); }
    catch (error) { console.warn("Safe shutdown refused:", error instanceof Error ? error.message : String(error)); closing = false; }
  };
  process.on("SIGINT", () => { void stop(); });
  process.on("SIGTERM", () => { void stop(); });
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
