import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import type { ServerConfig } from "./config.js";
import type { DevspaceConfig } from "./config-schema.js";
import { canonicalPathIdentity, isPathInsideRoot } from "./roots.js";
import { setDevspaceConfigValues } from "./user-config.js";

export const FIRST_RUN_MARKER = ".alink-first-run";
export const FIRST_RUN_VERSION = "Alink read-only setup v1\n";
export const FIRST_RUN_TOOLS = ["list_roots", "list_directory", "read", "search"] as const;
const sampleName = "welcome.txt";
const sampleText = "你好，Alink！\n这是安装向导创建的示例文件，不包含任何个人数据。\n此访问区域只读，Agent、终端、写入和删除均未开启。\n";

export function firstRunAvailable(config: ServerConfig, stored: DevspaceConfig): boolean {
  if (stored.tools.mode !== "lite" || stored.server.host !== "127.0.0.1" || stored.server.publicBaseUrl ||
    stored.workspaces.allowedRoots.length || stored.workspaces.liteRootRules?.length ||
    stored.subagents.enabled || stored.subagents.providers.length ||
    stored.tools.liteAllowedTools?.join() !== FIRST_RUN_TOOLS.join()) return false;
  try { return readFileSync(join(config.configDir, FIRST_RUN_MARKER), "utf8") === FIRST_RUN_VERSION; }
  catch { return false; }
}

export class SetupDirectoryError extends Error {}
function selectedDirectory(path: string, config: ServerConfig): string {
  if (!isAbsolute(path) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw new SetupDirectoryError("Use an absolute path to a dedicated local test folder.");
  }
  let directory: string;
  try {
    directory = realpathSync(path);
    if (!lstatSync(directory).isDirectory()) throw new Error();
  } catch { throw new SetupDirectoryError("The test folder must already exist and be a directory."); }
  if (canonicalPathIdentity(directory) !== canonicalPathIdentity(resolve(path))) {
    throw new SetupDirectoryError("Choose the physical folder path instead of a link or shortcut.");
  }
  const configDir = realpathSync(config.configDir);
  const home = realpathSync(homedir());
  const restricted = process.platform === "win32"
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
      process.env.ProgramData, process.env.LOCALAPPDATA, process.env.APPDATA]
    : ["/System", "/Library", "/etc", "/private/etc", "/usr", "/bin", "/sbin", "/dev", "/proc", "/sys", "/boot", "/run"];
  if (directory === parse(directory).root || isPathInsideRoot(home, directory) ||
    isPathInsideRoot(configDir, directory) || isPathInsideRoot(directory, configDir) ||
    restricted.some(root => root && isPathInsideRoot(directory, root))) {
    throw new SetupDirectoryError("Choose a small test folder, not a drive root, home, Alink data or system folder.");
  }
  return directory;
}

/** Called synchronously while the service has paused new work and config is still current. */
export function saveFirstRun(config: ServerConfig, directory?: string) {
  let sample: string | undefined;
  try {
    const root = directory !== undefined ? selectedDirectory(directory, config)
      : sample = mkdtempSync(join(realpathSync(config.stateDir), "setup-sample-"));
    let preview: { path: string; text: string } | undefined;
    if (sample) {
      const path = join(sample, sampleName);
      writeFileSync(path, sampleText, { flag: "wx", mode: 0o600 });
      preview = { path, text: readFileSync(path, "utf8") };
    }
    setDevspaceConfigValues([
      { path: ["workspaces", "allowedRoots"], value: [root] },
      { path: ["workspaces", "liteRootRules"], value: [{ path: root, read: true, write: false, delete: false, shell: false, agent: false }] },
    ], { DEVSPACE_CONFIG_DIR: config.configDir });
    return { root, sample: preview };
  } catch (error) {
    if (sample) rmSync(sample, { recursive: true, force: true });
    throw error;
  }
}
