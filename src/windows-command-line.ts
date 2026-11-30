import { resolveShellCommand, type ShellCommand } from "./process-platform.js";

export interface WindowsCommandLine extends ShellCommand {
  verbatim: boolean;
}

// Match libuv's Win32 argument quoting. A quote doubles the immediately
// preceding backslashes, and closing the argument doubles trailing ones.
function quotedLength(argument: string): number {
  if (!argument) return 2;
  if (!/[ \t"]/.test(argument)) return argument.length;
  let length = argument.length + 2;
  for (const quoted of argument.matchAll(/\\*"/g)) length += quoted[0].length;
  return length + (argument.match(/\\+$/)?.[0].length ?? 0);
}

export function prepareWindowsCommand(command: string, environment: NodeJS.ProcessEnv): WindowsCommandLine {
  const shell = resolveShellCommand(command, "win32", environment, true);
  const verbatim = /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell.executable);
  const args = verbatim ? ["/d", "/s", "/c", `"${command}"`] : shell.args;
  const argv = [shell.executable, ...args];
  const length = argv.reduce((total, value) => total + (verbatim ? value.length : quotedLength(value)), argv.length - 1);
  // CreateProcessW counts the terminating NUL. cmd.exe has the lower shell limit.
  const limit = verbatim ? 8191 : 32766;
  if (length > limit) {
    throw new Error(`WINDOWS_COMMAND_LINE_TOO_LONG: the prepared ${verbatim ? "cmd.exe" : "CreateProcessW"} command exceeds ${limit} UTF-16 code units. Save it to a script file and run a short command.`);
  }
  return { executable: shell.executable, args, verbatim };
}
