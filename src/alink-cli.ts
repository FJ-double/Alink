#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DEVSPACE_VERSION } from "./version.js";

const usage = "Usage: alink [init|serve|local-ui-url|shutdown|owner-token|version|help]\n       alink init [--runtime go]\n       alink check-update [--prerelease] [--destination ABSOLUTE_PATH]\n       alink apply-update --destination ABSOLUTE_PATH --confirm FILE [--prerelease]\n       alink prepare-update --build-info PATH\n       alink recover-installation --destination PATH";

async function installedStateDir() {
  const { loadAlinkConfig } = await import("./alink-home.js");
  return loadAlinkConfig().stateDir;
}

async function main() {
  const [command = "serve", ...args] = process.argv.slice(2);
  if (command === "check-update") {
    const { values } = parseArgs({ args, options: { prerelease: { type: "boolean" }, destination: { type: "string" } } });
    let currentVersion = DEVSPACE_VERSION;
    if (values.destination !== undefined) {
      const { readInstalledAlinkVersion } = await import("./alink-update-activation.js");
      currentVersion = await readInstalledAlinkVersion({
        destination: values.destination, stateDir: await installedStateDir(),
      });
    }
    const { checkAlinkUpdate } = await import("./alink-update.js");
    const update = await checkAlinkUpdate({ currentVersion, platform: process.platform, arch: process.arch,
      includePrereleases: values.prerelease });
    console.log(JSON.stringify(update, null, 2));
    return;
  }
  if (command === "apply-update") {
    const { values } = parseArgs({ args, options: { destination: { type: "string" }, confirm: { type: "string" }, prerelease: { type: "boolean" } } });
    if (!values.destination || !values.confirm) throw new Error(usage);
    const file = await readFile(values.confirm);
    // Windows PowerShell redirection can emit UTF-16LE with a byte order mark.
    const encoding = file[0] === 0xff && file[1] === 0xfe ? "utf16le" : "utf8";
    let document: unknown;
    try { document = JSON.parse(file.toString(encoding).replace(/^\uFEFF/, "")); }
    catch { throw new Error("The confirmation file must be JSON from Alink check-update."); }
    const { parseAlinkUpdateApproval } = await import("./alink-update.js");
    const approved = parseAlinkUpdateApproval(document);
    const { applyAlinkUpdate } = await import("./alink-update-activation.js");
    const result = await applyAlinkUpdate({ destination: values.destination, approved, includePrereleases: values.prerelease,
      stateDir: await installedStateDir() });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "prepare-update") {
    if (args.length !== 2 || args[0] !== "--build-info") throw new Error(usage);
    const { prepareAlinkUpdate } = await import("./alink-update-preparation.js");
    const result = await prepareAlinkUpdate({ stateDir: await installedStateDir(),
      buildInfoPath: args[1]!, currentVersion: DEVSPACE_VERSION, platform: process.platform, arch: process.arch });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "recover-installation") {
    if (args.length !== 2 || args[0] !== "--destination") throw new Error(usage);
    const { recoverAlinkInstallation } = await import("./alink-update-activation.js");
    const restored = await recoverAlinkInstallation({ stateDir: await installedStateDir(), destination: args[1]! });
    console.log(JSON.stringify({ restored }));
    return;
  }
  if (command === "init") {
    const { values } = parseArgs({ args, options: { runtime: { type: "string" } } });
    if (values.runtime !== undefined && values.runtime !== "go") throw new Error(usage);
    const { initAlink, loadAlinkConfig } = await import("./alink-home.js");
    const home = initAlink();
    if (values.runtime === "go") {
      const { initializeAlinkNativeState } = await import("./alink-maintenance.js");
      const config = loadAlinkConfig();
      await initializeAlinkNativeState(config.stateDir, config.staticTokens?.enabled === true);
      const { prepareAlinkAgentCache } = await import("./alink-agent-cache.js");
      await prepareAlinkAgentCache();
    }
    console.log("Alink initialized: " + home);
    return;
  }
  if (args.length) throw new Error(usage);
  if (command === "verify-update-runtime") {
    const { verifyAlinkUpdateRuntime } = await import("./alink-update-runtime.js");
    await verifyAlinkUpdateRuntime();
    console.log(DEVSPACE_VERSION);
    return;
  }
  if (["version", "--version", "-v"].includes(command)) { console.log(DEVSPACE_VERSION); return; }
  if (["help", "--help", "-h"].includes(command)) {
    console.log("Alink — local MCP and Agent execution\n" + usage + "\nALINK_HOME overrides the dedicated data directory.");
    return;
  }
  const { alinkEnvironment, loadAlinkConfig, loadAlinkConfigSnapshot } = await import("./alink-home.js");
  const env = alinkEnvironment();
  const config = loadAlinkConfig(env);
  if (command === "owner-token") { console.log(config.oauth.ownerToken); return; }
  if (command === "local-ui-url") {
    const { localUiLaunchUrl } = await import("./alink-local-ui.js");
    console.log(await localUiLaunchUrl(config.liteAdminPort ?? 7677, config.oauth.ownerToken));
    return;
  }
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
  const { acquireAlinkLifecycleLock } = await import("./alink-lifecycle-lock.js");
  const { assertAlinkInstallationSettled } = await import("./alink-installation-journal.js");
  const service = new AlinkService(config, env, loadAlinkConfigSnapshot);
  const release = acquireAlinkLifecycleLock(config.stateDir);
  process.once("exit", release);
  const admin = await assertAlinkInstallationSettled(config.stateDir).then(() => startAlinkAdmin(config, service)).catch(error => {
    process.off("exit", release);
    release();
    throw error;
  });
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
