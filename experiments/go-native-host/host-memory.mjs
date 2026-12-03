import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

function treeSample(rows, rootPid, extras) {
  const root = rows.find(row => row.pid === rootPid);
  assert.ok(root?.bytes > 0, "The measured host is missing from the process snapshot.");
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.parent)) byParent.set(row.parent, []);
    byParent.get(row.parent).push(row);
  }
  const roots = new Set([rootPid, ...extras]);
  const tree = rows.filter(row => roots.has(row.pid));
  assert.equal(tree.length, roots.size, "An explicitly measured process is missing from the snapshot.");
  const seen = new Set(roots);
  for (const row of tree) {
    for (const child of byParent.get(row.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      assert.ok(child.bytes > 0, "A live descendant has no memory reading.");
      seen.add(child.pid);
      tree.push(child);
    }
  }
  return { root_bytes: root.bytes, tree_bytes: tree.reduce((sum, row) => sum + row.bytes, 0),
    process_count: tree.length,
    ...(extras.length && { extra_roots_directly_spawned: extras.filter(pid => rows.find(row => row.pid === pid)?.parent === rootPid).length }),
  };
}

export function openHostMemorySampler() {
  if (process.platform === "darwin") {
    return {
      async sample(pid, extras = []) {
        const { stdout } = await run("/bin/ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "rss="],
          { timeout: 5000 });
        const rows = stdout.trim().split(/\r?\n/).map(line => {
          const [pid, parent, kib] = line.trim().split(/\s+/).map(Number);
          return { pid, parent, bytes: kib * 1024 };
        });
        return treeSample(rows, pid, extras);
      },
      async close() {},
    };
  }
  assert.equal(process.platform, "win32");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "while ($null -ne [Console]::ReadLine()) {",
    "  $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize)",
    "  $records = @($rows | ForEach-Object {",
    "    @{ pid = $_.ProcessId; parent = $_.ParentProcessId; bytes = $_.WorkingSetSize }",
    "  })",
    "  [Console]::WriteLine((ConvertTo-Json -InputObject $records -Compress))",
    "}",
  ].join("\n");
  const shell = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
    { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const lines = createInterface({ input: shell.stdout, crlfDelay: Infinity });
  const exited = once(shell, "exit");
  void exited.catch(() => undefined);
  return {
    async sample(pid, extras = []) {
      const next = once(lines, "line", { signal: AbortSignal.timeout(5000) });
      shell.stdin.write("\n");
      const [line] = await Promise.race([next, exited.then(([status]) => {
        throw new Error("Windows memory sampler exited: " + status);
      })]);
      return treeSample(JSON.parse(line), pid, extras);
    },
    async close() {
      shell.stdin.end();
      if (await Promise.race([exited, delay(2000, "timeout", { ref: false })]) === "timeout") {
        shell.kill();
        await exited;
      }
      lines.close();
    },
  };
}
