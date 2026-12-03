import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, isAbsolute, win32 } from "node:path";

export const MAX_PROCESS_YIELD_MS = 12_000;

export interface ShellCommand { executable: string; args: string[] }
/** Resolve PowerShell 7 once per environment; Windows PowerShell 5 is not pwsh. */
const shells = new Map<string, string>();
export function resolveShellCommand(command: string, platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env, jobSafe = false): ShellCommand {
  if (platform !== "win32") {
    const configured = environment.SHELL;
    const executable = configured && isAbsolute(configured) &&
      ["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(basename(configured)) &&
      existsSync(configured) ? configured : platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    return { executable, args: ["-c", command] };
  }
  const path = Object.entries(environment).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const key = `${jobSafe ? "job" : "shell"}|${path}|${environment.ProgramFiles ?? ""}|${environment.ComSpec ?? environment.COMSPEC ?? ""}`;
  let executable = shells.get(key);
  if (!executable) {
    const lookup = spawnSync("where.exe", ["pwsh.exe"], { env: environment, encoding: "utf8", windowsHide: true, timeout: 3000 });
    const standard = win32.join(environment.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
    const candidates = [...(existsSync(standard) ? [standard] : []), ...(lookup.status === 0 ? lookup.stdout.trim().split(/\r?\n/).filter(Boolean) : [])];
    const storeAlias = /[\\/]Microsoft[\\/]WindowsApps[\\/]pwsh\.exe$/i;
    // Trailing Store aliases cannot change the selected shell for a Job.
    // An earlier runnable alias still takes precedence over later candidates.
    while (jobSafe && storeAlias.test(candidates.at(-1) ?? "")) candidates.pop();
    const found = candidates.find(candidate => {
      const probe = spawnSync(candidate, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
        { env: environment, encoding: "utf8", windowsHide: true, timeout: 5000 });
      return probe.status === 0 && Number(probe.stdout.trim()) >= 7;
    });
    // Store App Execution Aliases launch another process outside a Job. Use a
    // real pwsh.exe, or CMD, when Windows must enforce Job-tree termination.
    executable = (found && !(jobSafe && storeAlias.test(found)) ? found : undefined) ??
      environment.ComSpec ?? environment.COMSPEC ?? "cmd.exe";
    shells.set(key, executable);
  }
  const powershell = /(?:^|[\\/])pwsh(?:\.exe)?$/i.test(executable);
  return { executable, args: powershell ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] : ["/d", "/s", "/c", command] };
}
/** The Windows command manager uses Job-backed pipes, including requests with tty=true. */
export function executionContract(_tty = false, jobSafe = process.platform === "win32") {
  return { platform: process.platform, shell: resolveShellCommand("", process.platform, process.env, jobSafe).executable,
    transport: "pipe" as const, ptyCapability: "pipe_fallback" as const };
}
export type ExecutionContract = ReturnType<typeof executionContract>;
export interface KillableProcess { pid?: number; exitCode?: number | null; signalCode?: NodeJS.Signals | string | null; kill(signal?: NodeJS.Signals): boolean }
interface ProcessTreeRuntime { platform: NodeJS.Platform; killGroup(pid: number, signal: NodeJS.Signals): void; killWindowsTree(pid: number): boolean }
export function terminateProcessTree(child: KillableProcess, signal: NodeJS.Signals, detached: boolean, runtime?: ProcessTreeRuntime): boolean {
  if (child.pid && (child.exitCode ?? null) === null && (child.signalCode ?? null) === null) {
    if ((runtime?.platform ?? process.platform) !== "win32") {
      if (detached) {
        try {
          if (runtime) runtime.killGroup(child.pid, signal);
          else process.kill(-child.pid, signal);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        }
      }
      return child.kill(signal);
    }
    const killed = runtime ? runtime.killWindowsTree(child.pid) : spawnSync("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).status === 0;
    if (killed) return true;
  }
  return child.kill(signal);
}
