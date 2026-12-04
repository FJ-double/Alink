import assert from "node:assert/strict";
import { packagedSampleEnvironment, witnessPackagedSample } from "./smoke-alink-packaged-sample.mjs";
import { verifyAlinkCloudflaredHash, verifyAlinkCloudflaredVersion } from "./alink-cloudflared-assets.mjs";
import { access, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

assert.equal(process.platform + "/" + process.arch, "darwin/arm64");
const [archiveArg = "releases/alink-macos-arm64-desktop.zip", ...options] = process.argv.slice(2);
assert.ok(options.every(value => value === "--finder" || value === "--packaging-only" || value === "--n38-journey" || value === "--stock-sample-resume" || value === "--stock-revoke-restart" || value === "--stock-oauth-loopback" || value === "--stock-oauth-folder-removal"));
const finder = options.includes("--finder"), packagingOnly = options.includes("--packaging-only");
const n38Journey = options.includes("--n38-journey");
const stockSample = options.includes("--stock-sample-resume");
const stockRevoke = options.includes("--stock-revoke-restart");
const stockOAuth = options.includes("--stock-oauth-loopback");
const stockFolderRemoval = options.includes("--stock-oauth-folder-removal");
const stockOAuthWitness = stockOAuth || stockFolderRemoval;
const stockGuard = stockRevoke || stockOAuthWitness;
if (stockGuard) assert.ok(!finder && !packagingOnly && !n38Journey && !stockSample && !(stockRevoke && stockOAuthWitness) && !(stockOAuth && stockFolderRemoval),
  "Stock witnesses require exclusive bundled loopback mode");
if (stockSample) assert.ok(!finder && !packagingOnly && !n38Journey, "Stock sample uses the bundled service in a disposable paired browser");
if (n38Journey) assert.ok(!finder && !packagingOnly, "N38 uses a disposable headless paired browser");
const archive = resolve(archiveArg);
const metadata = JSON.parse(await readFile(archive + ".json", "utf8"));
const hash = createHash("sha256");
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const archiveSha = hash.digest("hex");
assert.equal(archiveSha, metadata.sha256);
if (stockGuard) {
  assert.equal(metadata.sourceSha, "37a154806d3ee66a883777cb60a9ce46219e2b92");
  assert.equal(metadata.dirty, false);
  assert.ok(/^[a-f0-9]{64}$/.test(process.env.ALINK_EXACT_STOCK_ARCHIVE_SHA ?? "") &&
    archiveSha === process.env.ALINK_EXACT_STOCK_ARCHIVE_SHA, "Stock revoke requires independently pinned archive bytes");
}
assert.equal(metadata.platform + "/" + metadata.arch, "darwin/arm64");
assert.equal(metadata.developerIdSigned, false);
assert.equal(metadata.notarized, false);
if (!stockGuard && process.env.GITHUB_SHA && process.env.CI) {
  assert.equal(metadata.sourceSha, process.env.GITHUB_SHA);
  assert.equal(metadata.dirty, false);
}
const temp = await realpath(await mkdtemp(join(tmpdir(), "Alink Desktop 验证 ")));
const bundle = join(temp, "Alink.app"), contents = join(bundle, "Contents");
const runtime = join(contents, "Resources", "runtime"), app = join(runtime, "app"), node = join(runtime, "node");
const launcher = join(contents, "MacOS", "Alink");
const home = join(temp, "desktop-data");
const finderOutput = join(temp, "launcher-output.txt");
const fixtureHome = join(temp, "os-home"), fixtureTmp = join(temp, "os-tmp");
if (stockGuard) {
  await mkdir(fixtureHome, { mode: 0o700 });
  await mkdir(fixtureTmp, { mode: 0o700 });
  assert.ok(await realpath(fixtureHome) === fixtureHome && await realpath(fixtureTmp) === fixtureTmp, "Nonphysical synthetic process directories");
}
const env = { HOME: stockGuard ? fixtureHome : process.env.HOME, TMPDIR: stockGuard ? fixtureTmp : tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ALINK_HOME: home };
const cli = (args, opts = {}) => execFileSync(node, [join(app, "bin", "alink.js"), ...args], {
  cwd: temp, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 12000, ...opts,
});
const listen = async () => {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  return s;
};
const waitFor = async (label, operation) => {
  for (let n = 0; n < 100; n++) {
    if (await operation()) return;
    await delay(100);
  }
  throw new Error(label);
};
const request = (url, settings = {}) => fetch(url, { ...settings, ...(stockGuard ? { redirect: "error" } : {}), signal: AbortSignal.timeout(1000) });
let service, exited, finderStarted = false, alive, stockVerifiedClosed = false, stockShutdownAttempted = false;
let stockStop, stockPhase = "verify-extracted-package";
try {
  execFileSync("/usr/bin/ditto", ["-x", "-k", archive, temp], { stdio: "ignore" });
  assert.match(execFileSync("/usr/bin/file", ["-b", launcher], { encoding: "utf8" }), /Mach-O.*arm64/);
  execFileSync("/usr/bin/plutil", ["-lint", join(contents, "Info.plist")], { stdio: "ignore" });
  const version = JSON.parse(await readFile(join(app, "build-info.json"), "utf8"));
  assert.equal(metadata.sourceSha, version.sourceSha);
  assert.equal(metadata.version, version.version);
  assert.equal(cli(["version"]).trim(), version.version);
  assert.equal(execFileSync(node, ["-p", "process.versions.node"], { env, encoding: "utf8" }).trim(), metadata.node);
  assert.equal(metadata.cloudflared.activation, "not-wired");
  if (stockGuard) {
    await verifyAlinkCloudflaredHash(runtime);
  } else if (n38Journey) {
    await verifyAlinkCloudflaredHash(runtime);
    console.log("ALINK_N38_MAC_BUNDLED_HASH_OK: standalone official recipe stays in its deny-network CI step");
  } else {
    await verifyAlinkCloudflaredVersion(runtime);
    console.log("ALINK_BUNDLED_CLOUDFLARED_OK: official Apple Silicon hash and version; not activated");
  }
  const license = await readFile(join(runtime, "LICENSE"), "utf8");
  assert.ok(license.includes("Node.js"));
  const notices = JSON.parse(await readFile(join(app, "license-inventory.json"), "utf8"));
  assert.ok(notices.packages.some(({ name }) => name === "better-sqlite3"));
  assert.ok(notices.packages.some(({ name }) => name === "@koromix/koffi-darwin-arm64"));
  assert.ok((await readFile(join(app, "THIRD_PARTY_NOTICES.md"), "utf8")).includes("TaskQuay"));
  for (const name of [".bin", ".modules.yaml", ".pnpm", ".pnpm-workspace-state-v1.json"]) {
    await assert.rejects(access(join(app, "node_modules", name)));
  }
  execFileSync(node, ["-e", "const db=new (require('better-sqlite3'))(':memory:');db.close();require('koffi');"], { cwd: app, env, stdio: "ignore" });
  if (!packagingOnly) {
    if (stockGuard) stockPhase = "initialize-isolated-runtime";
    cli(["init"]);
    const lib = file => import(pathToFileURL(join(app, "dist", file)).href);
    const { setDevspaceConfigValues } = await lib("user-config.js");
    const [mcpReservation, adminReservation] = await Promise.all([listen(), listen()]);
    const mcpPort = mcpReservation.address().port, adminPort = adminReservation.address().port;
    const mcp = "http://127.0.0.1:" + mcpPort, admin = "http://127.0.0.1:" + adminPort;
    setDevspaceConfigValues([{ path: ["server", "port"], value: mcpPort }, { path: ["ui", "liteAdminPort"], value: adminPort }],
      { ...env, DEVSPACE_CONFIG_DIR: home });
    await Promise.all([mcpReservation, adminReservation].map(s => new Promise((yes, no) => s.close(e => e ? no(e) : yes()))));
    alive = async () => request(mcp + "/healthz").then(r => r.ok).catch(() => false);
    const sample = stockSample ? await packagedSampleEnvironment({ lab: temp, profile: home, app, node, env }) : undefined;
    const beginOwnedRuntime = () => {
      if (stockGuard) {
        assert.ok(!service || stockVerifiedClosed, "Previous isolated runtime closure unconfirmed");
        stockVerifiedClosed = false;
        stockShutdownAttempted = false;
      }
      service = spawn(node, [join(app, "bin", "alink.js"), "serve"], { cwd: app, env: sample?.childEnv ?? env, stdio: "ignore" });
      exited = once(service, stockGuard ? "close" : "exit");
      void exited.catch(() => undefined);
    };
    const requireOwnedRuntimeReady = async () => {
      await waitFor("Bundled MCP listener never reached its isolated port", alive);
      await waitFor("Bundled admin listener never reached its isolated port", async () => request(admin + "/").then(r => r.ok).catch(() => false));
    };
    if (stockGuard) stockStop = async () => {
      if (stockVerifiedClosed) return;
      if (stockShutdownAttempted) throw Error("Isolated shutdown already requested; preserve uncertain runtime");
      stockShutdownAttempted = true;
      cli(["shutdown"]);
      const bound = new AbortController();
      try { assert.deepEqual(await Promise.race([exited, delay(6000, "timeout", { signal: bound.signal })]), [0, null]); }
      finally { bound.abort(); }
      const refused = port => new Promise(resolve => {
        const probe = createConnection({ host: "127.0.0.1", port });
        probe.setTimeout(500);
        probe.once("connect", () => { probe.destroy(); resolve(false); });
        probe.once("timeout", () => { probe.destroy(); resolve(false); });
        probe.once("error", error => resolve(error.code === "ECONNREFUSED"));
      });
      assert.ok(await refused(mcpPort) && await refused(adminPort), "Expected isolated ports not confirmed closed");
      stockVerifiedClosed = true;
    };
    if (finder) {
      execFileSync("/usr/bin/open", ["-g", "-n", "-a", bundle, "-o", finderOutput, "--env", "ALINK_DESKTOP_HOME=" + home], { stdio: "ignore", timeout: 12000 });
      finderStarted = true;
    } else beginOwnedRuntime();
    await requireOwnedRuntimeReady();
    if (finder) {
      await waitFor("Native launcher did not hand off local setup to the macOS default browser", async () =>
        (await readFile(finderOutput, "utf8").catch(() => "")).includes("Alink opened local setup in the default browser."));
    }
    assert.equal((await request(admin + "/api/settings")).status, 401);
    if (sample) await witnessPackagedSample({ lab: temp, home: sample.home, admin, newGrant: () => cli(["local-ui-url"]) });
    const grantURL = new URL(cli(["local-ui-url"]));
    assert.ok(grantURL.origin === admin && grantURL.pathname === "/" && /^#pair=[A-Za-z0-9_-]{24,256}$/.test(grantURL.hash), "Setup URL must be an opaque loopback grant");
    if (stockOAuthWitness) {
      const { witnessPackagedOAuth } = await import("./smoke-alink-packaged-stock-oauth.mjs");
      await witnessPackagedOAuth({
        lab: temp, app, admin, mcp, localGrant: () => grantURL.href,
        stage: value => { stockPhase = value; },
        folderRemoval: stockFolderRemoval ? {
          localGrant: () => cli(["local-ui-url"]),
          restart: async () => { await stockStop(); beginOwnedRuntime(); await requireOwnedRuntimeReady(); },
        } : undefined,
        fixtureOwner: () => {
          const secret = cli(["owner-token"]).trim();
          assert.ok(/^[A-Za-z0-9_.~-]{20,200}$/.test(secret), "Generated fixture owner credential unavailable");
          return secret;
        },
      });
    } else if (stockRevoke) {
      stockPhase = "initial-consent-and-token-controls";
      const { witnessPackagedStaticRevoke } = await import("./smoke-alink-packaged-static-revoke.mjs");
      // Use the already issued fresh grant for the first pairing. Later pairing
      // must acquire a new management session on the restarted process.
      let initialGrant = grantURL.href;
      await witnessPackagedStaticRevoke({
        lab: temp, app, admin, mcp,
        localGrant: () => { const old = initialGrant; initialGrant = undefined; return old ?? cli(["local-ui-url"]); },
        restart: async () => {
          stockPhase = "stop-and-restart-owned-runtime";
          await stockStop(); beginOwnedRuntime(); await requireOwnedRuntimeReady();
          stockPhase = "verify-post-restart-control-and-revoke";
        },
      });
    } else if (n38Journey) {
      const { runN38JoinedLocalJourney } = await import("./n38-joined-local-journey.mjs");
      await runN38JoinedLocalJourney({ lab:temp, profile:home, admin, mcp, grantUrl:grantURL.href });
    } else {
      const grant = grantURL.hash.slice(6);
      const exchange = (origin = admin) => request(admin + "/api/local-ui/exchange", { method: "POST",
        headers: { Origin: origin, "X-Alink-Local-UI": "1", "Content-Type": "application/json" }, body: JSON.stringify({ grant }) });
      assert.equal((await exchange("https://outside.invalid")).status, 403);
      const response = await exchange();
      assert.equal(response.status, 200);
      const { session } = await response.json();
      assert.ok(typeof session === "string" && session.length > 20, "No in-memory management session");
      assert.ok(!(await exchange()).ok, "Bootstrap grant was accepted a second time");
      const authenticated = await request(admin + "/api/settings", {
        headers: { Authorization: "Bearer " + session, "X-Alink-Local-UI": "1" },
      });
      assert.equal(authenticated.status, 200);
      const settings = await authenticated.json();
      if (!stockSample) assert.deepEqual(settings.roots, []);
      assert.equal(settings.agentsEnabled, false);
      assert.deepEqual([...settings.allowedTools].sort(), ["list_directory", "list_roots", "read", "search"]);
    }
    if (stockGuard) { stockPhase = stockFolderRemoval ? "stop-stock-oauth-folder-removal-runtime" :
      stockOAuth ? "stop-stock-oauth-runtime" : "stop-restarted-runtime"; await stockStop(); }
    else cli(["shutdown"]);
    if (exited && !stockGuard) {
      const boundedWait = new AbortController();
      try {
        const result = await Promise.race([exited, delay(6000, "timeout", { signal: boundedWait.signal })]);
        assert.deepEqual(result, [0, null]);
      } finally { boundedWait.abort(); }
    }
    await waitFor("Bundled MCP listener did not stop", async () => !await alive());
    await waitFor("Bundled admin listener did not stop", async () => request(admin + "/").then(() => false).catch(() => true));
    await access(join(home, ".alink-home"));
  }
  console.log("ALINK_MACOS_DESKTOP_OK:", packagingOnly ? "archive and relocatable bundle" : finder ? "native Launch Services entry and isolated loopback pairing" : "bundled runtime and isolated loopback pairing");
} catch (error) {
  if (stockGuard) throw Error((stockOAuthWitness ? "Packaged stock OAuth witness failed at " : "Packaged revoke restart witness failed at ") + stockPhase);
  throw error;
} finally {
  if (stockGuard) {
    if (service && !stockVerifiedClosed && service.exitCode === null && service.signalCode === null) {
      try { await stockStop(); } catch { /* never force an unconfirmed owned runtime */ }
    }
  } else if (service?.exitCode === null && service.signalCode === null) {
    service.kill("SIGTERM");
    await Promise.race([exited, delay(5000)]);
  }
  if (finderStarted && alive && await alive()) {
    try {
      cli(["shutdown"]);
      await waitFor("Finder test still running", async () => !await alive());
    } catch {
      console.error("Isolated Finder fixture could not stop safely; retain only this fixture for reconciliation: " + temp);
    }
  }
  if (stockGuard ? !service || stockVerifiedClosed : !alive || !await alive()) {
    await rm(temp, { recursive: true, force: true });
  } else if (stockGuard) {
    console.error("Stock revoke witness has unconfirmed runtime closure; isolated fixture retained.");
  }
}
