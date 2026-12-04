import assert from "node:assert/strict";
import { assertSampleFixture, packagedSampleEnvironment, witnessPackagedSample } from "./smoke-alink-packaged-sample.mjs";
import { verifyAlinkCloudflaredHash, verifyAlinkCloudflaredVersion } from "./alink-cloudflared-assets.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "jsonc-parser";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

assert.equal(process.platform + "/" + process.arch, "win32/x64");
const requirePair = process.argv.includes("--require-pair");
const n38Journey = process.argv.includes("--n38-journey");
const stockSample = process.argv.includes("--stock-sample-resume");
if (stockSample) assert.ok(requirePair && !n38Journey, "Stock sample requires installed paired acceptance");
const stockRevoke = process.argv.includes("--stock-revoke-restart");
const stockOAuth = process.argv.includes("--stock-oauth-loopback");
const stockGuard = stockRevoke || stockOAuth;
const cloudflaredHashOnly = process.argv.includes("--cloudflared-hash-only") || stockGuard;
if (stockGuard) {
  assert.ok(!(stockRevoke && stockOAuth) && requirePair && !stockSample && !n38Journey && process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted", "Stock witness uses a disposable hosted Windows runner only");
}
if (n38Journey) assert.ok(requirePair && cloudflaredHashOnly, "N38 requires paired hash-only packaged acceptance");
const releases = stockGuard ? process.env.ALINK_EXACT_WINDOWS_STOCK_RELEASES : resolve(import.meta.dirname, "../releases");
if (stockGuard) {
  assert.ok(typeof releases === "string" && /^[A-Za-z]:[\\/]/.test(releases) &&
    (await realpath(releases)).toLowerCase() === resolve(releases).toLowerCase(), "Stock witness requires physical stock release inputs");
}
const setup = join(releases, "AlinkSetup.exe");
const zip = join(releases, "alink-windows-x64-offline.zip");
async function digest(path) {
  const sha = createHash("sha256");
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest("hex");
}
const [setupMeta, zipMeta] = await Promise.all([setup, zip].map(async p =>
  JSON.parse(await readFile(p + ".json", "utf8"))));
assert.equal(setupMeta.signature, "unsigned");
assert.equal(setupMeta.artifact, "AlinkSetup.exe");
assert.equal(setupMeta.bytes, (await stat(setup)).size);
assert.equal(setupMeta.sha256, await digest(setup));
assert.equal(zipMeta.sha256, await digest(zip));
assert.equal(setupMeta.payloadSha256, zipMeta.sha256);
assert.equal(setupMeta.sourceSha, zipMeta.sourceSha);
if (stockGuard) {
  assert.ok(setupMeta.sourceSha === "37a154806d3ee66a883777cb60a9ce46219e2b92" &&
    setupMeta.dirty === false && zipMeta.dirty === false, "Stock witness needs clean exact 37a Setup inputs");
  for (const [digest, pin] of [[setupMeta.sha256, process.env.ALINK_EXACT_WINDOWS_SETUP_SHA],
    [zipMeta.sha256, process.env.ALINK_EXACT_WINDOWS_OFFLINE_SHA]]) {
    assert.ok(/^[a-f0-9]{64}$/.test(pin ?? "") && digest === pin, "Stock witness requires independently pinned package inputs");
  }
} else if (process.env.GITHUB_SHA) {
  assert.equal(setupMeta.sourceSha, process.env.GITHUB_SHA);
  assert.equal(setupMeta.dirty, false);
}

let smokeParent = tmpdir();
if (requirePair && !n38Journey) {
  const guide = "Set ALINK_TEST_TEMP_PARENT to an existing, dedicated, physical local directory outside user profiles and protected Windows trees.";
  const path = process.env.ALINK_TEST_TEMP_PARENT ??
    (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" ? process.env.RUNNER_TEMP : undefined);
  assert.ok(path && /^[A-Za-z]:[\\/]/.test(path), guide);
  const physical = await realpath(path).catch(() => undefined);
  assert.ok(physical && physical.toLowerCase() === resolve(path).toLowerCase() && (await stat(physical)).isDirectory(), guide);
  const id = p => resolve(p).toLowerCase();
  const within = (p, base) => p === base || p.startsWith(base.endsWith("\\") ? base : base + "\\");
  const drive = /^[A-Za-z]:$/.test(process.env.SystemDrive ?? "") ? process.env.SystemDrive : "C:";
  const blocked = [process.env.USERPROFILE, process.env.LOCALAPPDATA, process.env.APPDATA, process.env.SystemRoot, process.env.WINDIR,
    process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData,
    ...["Users", "Documents and Settings", "Windows", "Program Files", "Program Files (x86)", "ProgramData"].map(n => join(drive + "\\", n))];
  assert.ok(!/^[A-Za-z]:\\$/.test(physical), guide);
  for (const entry of blocked.filter(Boolean)) {
    const bases = [id(entry), id(await realpath(entry).catch(() => entry))];
    assert.ok(!bases.some(base => within(id(physical), base) || within(base, id(physical))), guide);
  }
  smokeParent = physical;
}
const root = await realpath(await mkdtemp(join(smokeParent, "alink-windows-setup-smoke-")));
const destination = join(root, "Installed Alink \u5b9e\u6d4b");
const data = join(root, "Isolated Alink Data");
const temp = join(root, "Setup Tmp");
const allowed = join(root, "Read-only Fixture");
const sys = join(process.env.SystemRoot, "System32");
const powershell = join(sys, "WindowsPowerShell", "v1.0", "powershell.exe");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(PATH|TEMP|TMP|ALINK_HOME|ALINK_RUNTIME|DEVSPACE_CONFIG_DIR|DEVSPACE_OAUTH_OWNER_TOKEN|NODE_PATH|NODE_OPTIONS)$/i.test(key)));
env.Path = [sys, process.env.SystemRoot, join(sys, "Wbem"), join(sys, "WindowsPowerShell", "v1.0")].join(";");
env.TEMP = env.TMP = temp;
const opts = { env, cwd: root, encoding: "utf8", windowsHide: true, timeout: 180_000 };
const invoke = (file, ...args) => execFileSync(powershell,
  ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", file, ...args], opts).trim();
const reserve = async () => { const server = createServer().listen(0, "127.0.0.1"); await once(server, "listening"); return server; };
const close = server => new Promise((yes, no) => server.close(e => e ? no(e) : yes()));
const fetchSafe = (url, init) => fetch(url, { ...init, ...(stockGuard ? { redirect: "error" } : {}), signal: AbortSignal.timeout(4000) });
let client, admin, mcp, uninstalled = false;
let ownedStock, stockClosed = false, stockClose;
let stockPhase = "verify-stock-installation";
const installedScript = join(destination, "alink.ps1");
const uninstaller = join(destination, "alink-uninstall-windows.ps1");
try {
  await mkdir(temp);
  await mkdir(allowed);
  await writeFile(join(allowed, "sample.txt"), "ALINK_WINDOWS_SETUP_FIXTURE");
  for (const executable of ["node.exe", "npm.cmd", "pnpm.cmd"]) {
    const result = spawnSync(join(sys, "where.exe"), [executable], opts);
    assert.equal(result.status, 1, "System Node/npm/pnpm must not be on the setup child PATH");
  }
  const args = ["--install-only", "--destination", destination, "--data", data];
  execFileSync(setup, args, opts);
  const receiptPath = join(destination, "alink-install.json");
  const receiptBytes = await readFile(receiptPath);
  const receipt = JSON.parse(receiptBytes.toString("utf8").replace(/^\uFEFF/, ""));
  assert.equal(receipt.destination, await realpath(destination));
  assert.equal(receipt.dataDirectory, await realpath(data));
  assert.equal(receipt.startupShortcut, null);
  assert.equal(existsSync(join(destination, "Alink.exe")), true);
  assert.equal(execFileSync(join(destination, "runtime", "node.exe"), ["--version"], opts).trim(), "v" + zipMeta.node);
  assert.equal(setupMeta.cloudflared.activation, "not-wired");
  if (cloudflaredHashOnly) {
    await verifyAlinkCloudflaredHash(join(destination, "runtime"));
    console.log("ALINK_BUNDLED_CLOUDFLARED_HASH_OK: installed Windows x64 pinned SHA-256; execution deliberately skipped");
  } else {
    await verifyAlinkCloudflaredVersion(join(destination, "runtime"));
    console.log("ALINK_BUNDLED_CLOUDFLARED_OK: installed Windows x64 hash and version; not activated");
  }
  const manifest = JSON.parse(await readFile(join(destination, "app", "build-info.json"), "utf8"));
  assert.equal(manifest.sourceSha, setupMeta.sourceSha);
  const duplicate = spawnSync(setup, args, opts);
  assert.equal(duplicate.status, 1);
  assert.deepEqual(await readFile(receiptPath), receiptBytes);
  assert.deepEqual(await readdir(temp), [], "Setup extraction directory was left behind");

  const configFile = join(data, "config.jsonc");
  const config = parse(await readFile(configFile, "utf8"));
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.server.publicBaseUrl ?? null, null);
  assert.deepEqual(config.workspaces.allowedRoots, []);
  assert.equal(config.subagents.enabled, false);
  console.log("ALINK_WINDOWS_SETUP_EXE_OK: complete embedded offline package, no system runtime, no auto-start, no overwrite, clean staging");

  if (requirePair) {
    const [first, second] = await Promise.all([reserve(), reserve()]);
    config.server.port = first.address().port;
    config.ui.liteAdminPort = second.address().port;
    config.logging.level = "silent";
    await writeFile(configFile, JSON.stringify(config));
    await Promise.all([close(first), close(second)]);
    admin = "http://127.0.0.1:" + config.ui.liteAdminPort;
    mcp = "http://127.0.0.1:" + config.server.port;

    if (stockGuard) {
      stockPhase = "initialize-installed-runtime";
      const fixtureHome = join(root, "Runtime Home"), fixtureTmp = join(root, "Runtime Tmp");
      const appData = join(fixtureHome, "AppData"), roaming = join(appData, "Roaming"), localAppData = join(appData, "Local");
      for (const path of [fixtureHome, fixtureTmp, appData, roaming, localAppData]) {
        await mkdir(path);
        assert.ok((await realpath(path)).toLowerCase() === path.toLowerCase(), "Nonphysical synthetic runtime location");
      }
      const node = join(destination, "runtime", "node.exe"), cli = join(destination, "app", "dist", "alink-cli.js");
      for (const path of [node, cli]) {
        assert.ok((await stat(path)).isFile() && (await realpath(path)).toLowerCase() === path.toLowerCase(), "Installed runtime input changed");
      }
      const runtimeEnv = {
        Path: env.Path, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive,
        HOME: fixtureHome, USERPROFILE: fixtureHome, APPDATA: roaming, LOCALAPPDATA: localAppData,
        TEMP: fixtureTmp, TMP: fixtureTmp, TMPDIR: fixtureTmp, ALINK_HOME: receipt.dataDirectory,
      };
      const cliOpts = { cwd: destination, env: runtimeEnv, windowsHide: true, encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"], timeout: 12000 };
      const local = command => execFileSync(node, [cli, command], cliOpts).trim();
      let exiting, stopRequested = false;
      const begin = () => {
        assert.ok(!ownedStock || stockClosed, "Previous direct installed runtime closure is unconfirmed");
        stockClosed = false;
        stopRequested = false;
        ownedStock = spawn(node, [cli, "serve"], {
          cwd: destination, env: runtimeEnv, windowsHide: true, stdio: "ignore",
        });
        exiting = once(ownedStock, "close");
        void exiting.catch(() => {});
      };
      const ready = async () => {
        const bound = AbortSignal.timeout(12000);
        const alive = url => fetch(url, { redirect: "error", signal: bound }).then(r => r.status === 200, () => false);
        while (!bound.aborted) {
          assert.ok(ownedStock.exitCode === null && ownedStock.signalCode === null, "Direct installed runtime exited unexpectedly");
          if (await alive(mcp + "/healthz") && await alive(admin + "/")) return;
          await delay(100);
        }
        throw Error("Direct installed runtime readiness was not verified");
      };
      const refused = port => new Promise(resolve => {
        const probe = createConnection({ host: "127.0.0.1", port });
        probe.setTimeout(500);
        probe.once("connect", () => { probe.destroy(); resolve(false); });
        probe.once("timeout", () => { probe.destroy(); resolve(false); });
        probe.once("error", error => resolve(error.code === "ECONNREFUSED"));
      });
      stockClose = async () => {
        if (stockClosed) return;
        if (stopRequested) throw Error("Previously requested installed runtime shutdown is unconfirmed");
        stopRequested = true;
        local("shutdown");
        const bound = new AbortController();
        try { assert.deepEqual(await Promise.race([exiting, delay(10000, "timeout", { signal: bound.signal })]), [0, null]); }
        finally { bound.abort(); }
        assert.ok(await refused(config.server.port) && await refused(config.ui.liteAdminPort), "Owned loopback ports did not close");
        stockClosed = true;
      };
      begin();
      await ready();
      if (stockOAuth) {
        const { witnessPackagedOAuth } = await import("./smoke-alink-packaged-stock-oauth.mjs");
        await witnessPackagedOAuth({
          lab: root, app: join(destination, "app"), admin, mcp,
          localGrant: () => local("local-ui-url"),
          fixtureOwner: () => {
            const secret = local("owner-token");
            assert.ok(/^[A-Za-z0-9_.~-]{20,200}$/.test(secret), "Generated fixture owner credential unavailable");
            return secret;
          },
          stage: value => { stockPhase = value; },
        });
        stockPhase = "stop-stock-oauth-installed-runtime";
        await stockClose();
        console.log("ALINK_WINDOWS_INSTALLED_STOCK_OAUTH_OK: offline Setup runtime only; final owned close and ports confirmed");
      } else {
        stockPhase = "initial-consent-and-token-controls";
        const { witnessPackagedStaticRevoke } = await import("./smoke-alink-packaged-static-revoke.mjs");
        await witnessPackagedStaticRevoke({
          lab: root, app: join(destination, "app"), admin, mcp,
          localGrant: () => local("local-ui-url"),
          restart: async () => {
            stockPhase = "stop-and-restart-owned-installed-runtime";
            await stockClose();
            begin();
            await ready();
            stockPhase = "verify-post-restart-control-and-revoke";
          },
        });
        stockPhase = "stop-restarted-installed-runtime";
        await stockClose();
        console.log("ALINK_WINDOWS_INSTALLED_STATIC_REVOKE_RESTART_OK: offline Setup runtime only; final owned close and ports confirmed");
      }
    } else {
    const sample = stockSample ? await packagedSampleEnvironment({ lab: root, profile: data, app: join(destination, "app"),
      node: join(destination, "runtime", "node.exe"), env }) : undefined;
    const launchOpts = sample ? { ...opts, env: sample.childEnv } : opts;
    const appDataProbe = "ALINK_TEST_SAMPLE_APPDATA_PATH";
    const checkWindowsAppData = path => {
      const command = "$ErrorActionPreference='Stop'; try { $a=[IO.File]::GetAttributes($env:ALINK_TEST_SAMPLE_APPDATA_PATH);"
        + " if ((($a -band [IO.FileAttributes]::Directory) -eq 0) -or (($a -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { exit 2 }; exit 0 } catch { exit 3 }";
      const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== appDataProbe));
      try {
        execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", command],
          { ...opts, env: { ...baseEnv, [appDataProbe]: path }, stdio: "ignore", timeout: 8000 });
      } catch { throw Error("Windows startup fixture attributes were not proven to be a non-reparse directory"); }
    };
    let expectedStartup;
    const verifyFixture = async stage => {
      if (!sample) return;
      const status = await assertSampleFixture(sample.home, stage, { checkWindowsAppData, expectedStartup });
      expectedStartup = status.startupEntry;
    };
    // The actual small installed GUI binary, rather than directly starting
    // Node in the test runner. Avoid touching the host's interactive browser.
    const launch = execFileSync(join(destination, "Alink.exe"), ["--no-browser"], launchOpts).trim();
    assert.equal(launch.length, 0, "A local pairing URL must not be printed by Alink.exe");
    await verifyFixture("after-installed-launch");
    assert.equal((await fetchSafe(mcp + "/healthz")).status, 200);
    await verifyFixture("after-installed-health");
    const launchAgain = execFileSync(join(destination, "Alink.exe"), ["--no-browser"], launchOpts).trim();
    assert.equal(launchAgain.length, 0, "Reopening Alink must not print credentials");
    await verifyFixture("after-installed-reopen");

    let url;
    try { url = new URL(invoke(installedScript, "local-ui-url")); }
    catch { throw new Error("The installed CLI did not produce a valid local pairing URL."); }
    assert.ok(url.origin === admin && url.hash.startsWith("#pair="), "Pairing must be limited to local loopback");
    await verifyFixture("after-installed-cli-grant");
    if (n38Journey) {
      const { runN38JoinedLocalJourney } = await import("./n38-joined-local-journey.mjs");
      await runN38JoinedLocalJourney({ lab:root, profile:data, admin, mcp, grantUrl:url.href });
    } else if (sample) {
      await witnessPackagedSample({ lab: root, home: sample.home, admin,
        checkWindowsAppData, expectedStartup, newGrant: () => invoke(installedScript, "local-ui-url") });
    } else {
      const grant = url.hash.slice("#pair=".length);
      const headers = { Origin: admin, "X-Alink-Local-UI": "1", "Content-Type": "application/json" };
      const exchange = async () => fetchSafe(admin + "/api/local-ui/exchange", {
        method: "POST", headers, body: JSON.stringify({ grant }),
      });
      const exchanged = await exchange();
      assert.equal(exchanged.status, 200);
      const { session } = await exchanged.json();
      assert.ok(typeof session === "string" && session.length >= 16, "Local WebUI session missing");
      assert.ok(!(await exchange()).ok, "One-time pairing grant was accepted twice");

      const api = async (path, method = "GET", body, expected) => {
        const r = await fetchSafe(admin + "/api/" + path, {
          method, headers: { ...headers, Authorization: "Bearer " + session },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (expected === undefined) assert.ok(r.ok, "Local WebUI request failed: " + method + " " + path + " " + r.status);
        else assert.equal(r.status, expected);
        return r.json();
      };
      const initial = await api("settings");
      assert.deepEqual(initial.active.roots, []);
      assert.equal(await realpath(allowed), join(root, "Read-only Fixture"));
      const fixture = join(allowed, "sample.txt");
      assert.equal(await realpath(fixture), fixture);
      const setup = { revision: initial.revision, directory: allowed };
      const review = await api("setup", "POST", setup, 409);
      assert.equal(review.code, "ROOT_ACCESS_REVIEW_REQUIRED");
      assert.equal(review.review.oauthClients, true);
      const wizard = await api("setup", "POST", { ...setup, accessReview: review.review.id });
      assert.equal(wizard.restartRequired, true);
      assert.equal(wizard.sample, undefined);
      await api("service", "POST", { action: "restart" });
      const { token } = await api("tokens", "POST", { name: "Windows Setup scoped smoke", allowedTools: ["read"] });
      assert.ok(typeof token === "string" && token.length >= 16);
      client = new Client({ name: "independent Windows Setup MCP smoke", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(mcp + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }));
      assert.deepEqual((await client.listTools()).tools.map(t => t.name), ["read"]);
      const reply = await client.callTool({ name: "read", arguments: { path: fixture } });
      assert.equal(reply.isError ?? false, false);
      assert.ok(JSON.stringify(reply).includes("ALINK_WINDOWS_SETUP_FIXTURE"), "MCP did not read the selected read-only fixture");
      await client.close();
      client = undefined;
      console.log("ALINK_WINDOWS_SETUP_PAIRED_OK: installed Alink.exe start/reopen, local one-time pair, WebUI setup and scoped MCP fixture read");
    }
    }
  }

  if (!stockGuard) {
  invoke(uninstaller);
  uninstalled = true;
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(join(data, ".alink-home")), true);
  assert.equal(await readFile(join(allowed, "sample.txt"), "utf8"), "ALINK_WINDOWS_SETUP_FIXTURE");
  if (admin) {
    await assert.rejects(fetchSafe(admin + "/"));
    await assert.rejects(fetchSafe(mcp + "/healthz"));
  }
  console.log("ALINK_WINDOWS_SETUP_UNINSTALL_OK: idle safe removal, isolated data and fixture retained");
  }
} catch (error) {
  if (stockGuard) throw Error((stockOAuth ? "Windows installed stock OAuth witness failed at " :
    "Windows installed revoke restart witness failed at ") + stockPhase);
  throw error;
} finally {
  await client?.close().catch(() => {});
  if (stockGuard) {
    if (ownedStock && !stockClosed && ownedStock.exitCode === null && ownedStock.signalCode === null) {
      try { await stockClose(); } catch { /* Retain the synthetic fixture after uncertain closure. */ }
    }
  } else if (!uninstalled && existsSync(uninstaller)) {
    try { invoke(uninstaller); }
    catch { throw new Error("Windows Setup test could not safely stop and remove its isolated installation; preserve its state for repair."); }
  }
  // Release all files before checking that the runner itself returns exit 0.
  await delay(100);
  if (!stockGuard || stockClosed) await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  else console.error("Windows installed revoke witness retained its isolated fixture.");
}
