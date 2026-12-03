import { execFile } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { alinkEnvironment } from "./alink-home.js";
import { inspect, readJson } from "./alink-installation-journal.js";
import { alinkUpdateBuildInfo } from "./alink-update-migrations.js";

const app = dirname(dirname(fileURLToPath(import.meta.url)));
const destination = join(app, ".agent-compile-cache");
const execute = promisify(execFile);
const prime = `
  import { join } from "node:path";
  import { pathToFileURL } from "node:url";
  import { flushCompileCache, getCompileCacheDir } from "node:module";
  if (!getCompileCacheDir()) throw new Error("Node compile cache is unavailable");
  const load = name => import(pathToFileURL(join(process.argv[1], "dist", name + ".js")).href);
  const [, , mcp] = await Promise.all(["alink-home", "tool-surfaces/lite-agent", "mcp-modern-server"].map(load));
  await mcp.loadStdioWorkerRuntime();
  flushCompileCache();
`;

export async function prepareAlinkAgentCache(updating = false) {
  if (process.env.NODE_DISABLE_COMPILE_CACHE === "1") return;
  let temporary: string | undefined;
  try {
    const buildPath = join(app, "build-info.json");
    if (!(await inspect(buildPath))) return;
    const build = alinkUpdateBuildInfo.parse(await readJson(buildPath));
    if (!build.nativeHost?.agentCache || await inspect(destination)) return;
    if (updating) {
      const install = process.platform === "win32" ? dirname(app) : app;
      const receipt = await readJson(join(install, "alink-install.json"));
      if (!receipt || typeof receipt !== "object" || !("runtime" in receipt) || receipt.runtime !== "go") return;
    }
    temporary = await mkdtemp(join(app, ".agent-cache-"));
    const env: NodeJS.ProcessEnv = { ...alinkEnvironment({ ...process.env, ALINK_HOME: join(temporary, "unused-data") }),
      NODE_COMPILE_CACHE: temporary };
    delete env.NODE_OPTIONS;
    delete env.NODE_COMPILE_CACHE_PORTABLE;
    await execute(process.execPath, ["--input-type=module", "--eval", prime, app],
      { env, timeout: 5_000, killSignal: "SIGKILL", windowsHide: true });
    await rename(temporary, destination);
    temporary = undefined;
  } catch (error) {
    console.warn("Alink Agent cache could not be prepared:", error instanceof Error ? error.message : String(error));
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}
