import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import * as z from "zod/v4";
import { resultOutputSchema, textBlock } from "./shared.js";
import type { ToolRegistrationContext } from "./types.js";

const execFileAsync = promisify(execFile);
export async function listSystemProcesses(filter = "", limit = 80): Promise<Array<{ pid: number; name: string }>> {
  if (process.platform !== "win32") {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,comm="], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split(/\r?\n/).flatMap(line => {
      const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      return match ? [{ pid: Number(match[1]), name: basename(match[2]) }] : [];
    }).filter(p => p.pid > 0 && p.name.toLowerCase().includes(filter.toLowerCase())).slice(0, Math.min(limit, 200));
  }
  const { stdout } = await execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const all = stdout.split(/\r?\n/).filter(Boolean).map(line => {
    {
      const quoted = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].replaceAll('""', '"'));
      return { name: quoted[0] ?? "", pid: Number(quoted[1]) };
    }
  });
  const needle = filter.toLowerCase();
  return all.filter(p => Number.isInteger(p.pid) && p.pid > 0 && p.name.toLowerCase().includes(needle))
    .slice(0, Math.min(limit, 200));
}

export function registerSystemProcessTool(server: ToolRegistrationContext["server"]): void {
  server.registerTool("system_processes", {
    title: "List operating-system processes",
    description: "Read-only process list (PID and executable name only; no full command line or arguments). For managing a Taskquay command prefer terminal_sessions.",
    inputSchema: { filter: z.string().max(100).optional(), limit: z.number().int().min(1).max(200).optional() },
    outputSchema: resultOutputSchema(),
    annotations: { readOnlyHint: true },
  }, async ({ filter, limit }) => {
    const result = JSON.stringify(await listSystemProcesses(filter, limit));
    return { content: [textBlock(result)], structuredContent: { result } };
  });
}
