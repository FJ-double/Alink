import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { createDarwinOfflineVersionProof } from "./darwin-version-proof.mjs";
import { ALINK_CLOUDFLARED } from "../../src/alink-cloudflared-pin.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin" && process.arch === "arm64";
const officialRoot = process.env.ALINK_N35_OFFLINE_PINNED_APP;
const unsupported = { phase: "unsupported", publicReady: false };
const noProof = { verified: false, publicReady: false };

async function fakeApp(t) {
  const cwd = await mkdtemp(join(here, "fake-app-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const appRoot = join(cwd, "Fake.app");
  const binary = join(appRoot, "Contents", "Resources", "runtime", "cloudflared", "cloudflared");
  await mkdir(dirname(binary), { recursive: true });
  return { cwd, appRoot, binary };
}

test("Offline recipe is unsupported by default and rejects any caller command or lease", async () => {
  const proof = createDarwinOfflineVersionProof();
  assert.deepEqual(proof.status(), unsupported);
  assert.deepEqual(await (await proof.connect()).proof, noProof);
  assert.throws(() => createDarwinOfflineVersionProof({ executable: "/bin/sh", argv: [] }), /isolated offline/);
  assert.throws(() => createDarwinOfflineVersionProof({ tunnelToken: "not-allowed" }), /isolated offline/);
  await assert.rejects(proof.connect({ executable: "/bin/sh" }), /no connection arguments/);
});

test("Tampered bundle bytes cannot execute or leak launch details", { skip: !mac, timeout: 10_000 }, async t => {
  const { cwd, appRoot, binary } = await fakeApp(t);
  const marker = join(cwd, "must-not-exist");
  await writeFile(binary, "#!/bin/sh\n: > " + JSON.stringify(marker) + "\n", { mode: 0o700 });
  const proof = createDarwinOfflineVersionProof({ enabled:true, appRoot });
  const result = await proof.connect();
  assert.deepEqual(result.state, { phase:"failed", reason:"start-failed", publicReady:false });
  assert.deepEqual(await result.proof, noProof);
  await assert.rejects(readFile(marker), { code:"ENOENT" });
});

test("An executable symlink is rejected even if it points to exact verified bytes",
  { skip: !mac || !officialRoot, timeout: 10_000 }, async t => {
  const { appRoot, binary } = await fakeApp(t);
  await symlink(join(officialRoot, "Contents", "Resources", "runtime", "cloudflared", "cloudflared"), binary);
  const result = await createDarwinOfflineVersionProof({ enabled:true, appRoot }).connect();
  assert.deepEqual(result.state, { phase:"failed", reason:"start-failed", publicReady:false });
  assert.deepEqual(await result.proof, noProof);
});

test("Native sandbox refuses loopback socket creation without needing external traffic",
  { skip: !mac, timeout: 10_000 }, async () => {
  const witness = `const net=require('node:net');
    const s=net.createServer();
    s.on('error',e=>process.exit(['EACCES','EPERM'].includes(e.code)?0:3));
    s.listen(0,'127.0.0.1',()=>s.close(()=>process.exit(4)));`;
  await promisify(execFile)("/usr/bin/sandbox-exec", ["-p",
    "(version 1)(allow default)(deny network*)", process.execPath, "-e", witness]);
});

test("Pinned cloudflared goes through the real controller and owned-group exit proof in the offline sandbox",
  { skip: !mac || !officialRoot, timeout: 10_000 }, async t => {
  const proof = createDarwinOfflineVersionProof({ enabled: true, appRoot: officialRoot });
  t.after(() => proof.disconnect());
  const a = proof.connect();
  const b = await proof.connect();
  const first = await a;
  assert.equal(first.state.publicReady, false);
  assert.equal(b.proof, first.proof); // concurrent calls share the one obligation
  assert.deepEqual(await first.proof, {
    verified: true, version: ALINK_CLOUDFLARED.version, cleanup: "confirmed", publicReady: false,
  });
  assert.deepEqual(await proof.disconnect(), { phase:"idle", publicReady:false });
  assert.deepEqual(await (await proof.connect()).proof, await first.proof);
});
