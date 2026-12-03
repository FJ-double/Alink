import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const [packagePath, goHost, mode] = process.argv.slice(2);
assert.ok(packagePath && goHost, "Provide the extracted Node package and the Go host binary");
const pack = resolve(packagePath);
const build = JSON.parse(await readFile(join(pack, "build-info.json"), "utf8"));
const embeddedPackage = process.env.ALINK_TEST_AGENT_EMBEDDED_PACKAGE;
const identity = { platform: process.platform, node_source: build.sourceSha };
if (embeddedPackage) {
  const info = JSON.parse(await readFile(join(resolve(embeddedPackage), "build-info.json"), "utf8"));
  identity.embedded_agent_source = info.embeddedAgentSource;
}
const check = fileURLToPath(new URL("./check-agent-stdio.mjs", import.meta.url));
const runtimes = [["node", "node"], ["go", resolve(goHost)]];
const cold = { node: [], go: [] }, agent = { node: [], go: [] };

async function collect(rounds, destination, args) {
  for (let i = 0; i < rounds; i++) {
    for (const [label, runtime] of i % 2 ? runtimes.toReversed() : runtimes) {
      const { stdout } = await exec(process.execPath, [check, pack, runtime, ...args],
        { timeout: 90_000, windowsHide: true });
      const sample = JSON.parse(stdout);
      assert.equal(sample.host, label);
      destination[label].push(sample);
    }
  }
}

if (mode === "--direct") {
  await collect(3, agent, ["--dispatch-only"]);
  console.log(JSON.stringify({ ...identity, direct: agent }));
} else {
  await collect(3, agent, []);
  if (mode !== "--agent-only") await collect(20, cold, ["--idle-only"]);
  console.log(JSON.stringify({ ...identity, agent, ...(mode !== "--agent-only" && { cold }) }));
}
