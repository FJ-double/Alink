import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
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

export function isRestrictedSetupDirectory(directory: string, platform = process.platform,
  env: NodeJS.ProcessEnv = process.env, physical: (path: string) => string = realpathSync): boolean {
  const pathApi = platform === "win32" ? win32 : posix;
  const identity = (path: string) => {
    const normalized = pathApi.resolve(path);
    return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
  };
  const contained = (path: string, base: string) => {
    const relative = pathApi.relative(base, path);
    return relative === "" || (!pathApi.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + pathApi.sep));
  };
  // Compare logical and physical identities where a compatibility alias exists. The lexical
  // identity still matters if a protected path does not exist or can't be resolved.
  const aliases = (path: string | undefined): string[] => {
    if (!path || !pathApi.isAbsolute(path)) return [];
    const lexical = identity(path);
    try { return [...new Set([lexical, identity(physical(path))])]; } catch { return [lexical]; }
  };
  const target = identity(directory);
  const windowsRoot = (env.SystemDrive && /^[A-Za-z]:$/.test(env.SystemDrive) ? env.SystemDrive : "C:") + "\\";
  const system = platform === "win32"
    ? [env.SystemRoot, env.WINDIR, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData, env.LOCALAPPDATA, env.APPDATA,
      ...["Windows", "Program Files", "Program Files (x86)", "ProgramData"].map(name => win32.join(windowsRoot, name))]
    : ["/System", "/Library", "/etc", "/private/etc", "/usr", "/bin", "/sbin", "/dev", "/proc", "/sys", "/boot", "/run",
      ...(platform === "darwin" ? ["/private/var/root", "/private/var/db", "/private/var/log"] : [])];
  // Selecting an ancestor would otherwise grant the protected subtree through the read tool.
  if (target === pathApi.parse(target).root || system.flatMap(aliases)
    .some(root => contained(target, root) || contained(root, target))) return true;
  const aggregates = platform === "darwin" ? ["/private", "/private/var", "/private/var/folders", "/tmp", "/private/tmp", "/Users", "/Users/Shared", "/Network"]
    : platform === "win32" ? ["Users", "Documents and Settings"].map(name => win32.join(windowsRoot, name)) : ["/tmp", "/var/tmp", "/home"];
  if (aggregates.flatMap(aliases).includes(target)) return true;
  // Keep dedicated subdirectories on mounted volumes usable without authorizing the
  // mount aggregator or an entire mounted filesystem.
  const mounts = platform === "darwin" ? ["/Volumes"] : platform === "win32" ? [] : ["/mnt", "/media"];
  return mounts.flatMap(aliases).some(root => target === root || pathApi.dirname(target) === root);
}

export function firstRunSelectedDirectory(path: string, config: ServerConfig): string {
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
  if (isPathInsideRoot(home, directory) || isPathInsideRoot(configDir, directory) || isPathInsideRoot(directory, configDir) ||
    isRestrictedSetupDirectory(directory)) {
    throw new SetupDirectoryError("Choose a small test folder, not a drive or mount root, home, Alink data or system folder.");
  }
  return directory;
}

/** Called synchronously while the service has paused new work and config is still current. */
export function saveFirstRun(config: ServerConfig, directory?: string) {
  let sample: string | undefined;
  try {
    const root = directory !== undefined ? firstRunSelectedDirectory(directory, config)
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
