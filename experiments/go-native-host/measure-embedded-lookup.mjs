import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const pack = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(pack, "dist", name + ".js")));
const [{ LocalAgentClient }, { LocalAgentDaemon }, { LocalAgentManager }, { LocalAgentStore },
  { LocalAgentRuntimePool }] = await Promise.all([
    "local-agent-client", "local-agent-daemon", "local-agent-manager", "local-agent-store", "local-agent-runtime-pool",
  ].map(load));

const stateDir = await realpath(await mkdtemp(join(tmpdir(), "alink-lookup-bench-")));
const store = new LocalAgentStore(stateDir);
const manager = new LocalAgentManager({ store, drivers: [], pool: new LocalAgentRuntimePool(), loadProfiles: async () => [] });
const configRevision = "embedded-lookup-benchmark";
const daemon = new LocalAgentDaemon({ stateDir, manager, configRevision });
try {
  const created = store.createTaskResult({ workspaceRoot: stateDir, profileName: "fixture", provider: "pi",
    contextKey: "context", contextSignature: "signature", workItemId: "lookup-benchmark" });
  assert.ok(created.isOk(), JSON.stringify(created));
  const { record } = created.value;
  await daemon.start();
  const clients = {
    socket: new LocalAgentClient({ stateDir, configRevision }),
    embedded: new LocalAgentClient({ stateDir, configRevision, embeddedLookup: daemon.getEmbedded.bind(daemon) }),
  };
  const samples = { socket: [], embedded: [] };
  const scope = { workspaceRoot: stateDir };
  for (let i = 0; i < 1030; i++) {
    const order = i % 2 ? ["embedded", "socket"] : ["socket", "embedded"];
    for (const path of order) {
      const start = performance.now();
      const result = await clients[path].get(record.id, scope, undefined, true);
      const elapsed = performance.now() - start;
      assert.ok(result.isOk(), JSON.stringify(result));
      assert.equal(result.value.id, record.id);
      assert.equal(result.value.latestResponse, undefined);
      if (i >= 30) samples[path].push(elapsed);
    }
  }
  const percentile = (values, fraction) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
  const stats = Object.fromEntries(Object.entries(samples).map(([label, values]) =>
    [label, { count: values.length, p50_ms: percentile(values, .5), p95_ms: percentile(values, .95) }]));
  console.log(JSON.stringify({ platform: process.platform, stats, samples }));
} finally {
  await daemon.close();
  await rm(stateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
