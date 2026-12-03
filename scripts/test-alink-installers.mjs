import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const mac = process.platform === "darwin" && process.arch === "arm64";
const windows = process.platform === "win32" && process.arch === "x64";
if (!mac && !windows) throw Error("Run on macOS arm64 or Windows x64.");
const root = await realpath(await mkdtemp(join(tmpdir(), "alink-installer-test-")));
const source = join(root, "extract with spaces");
const app = mac ? source : join(source, "app");
const dest = join(root, "target with spaces");
const data = join(root, "data with spaces");
const scripts = import.meta.dirname;
const fixtureCli = [
  'const fs = require("node:fs"), path = require("node:path");',
  'const home = process.env.ALINK_HOME;',
  'if (process.env.ALINK_TEST_FAIL_INSTALL === "1") process.exit(65);',
  'if (process.env.ALINK_TEST_STAGE_READY) {',
  '  const until = Date.now() + 10000;',
  '  const wait = new Int32Array(new SharedArrayBuffer(4));',
  '  while (!fs.existsSync(process.env.ALINK_TEST_STAGE_READY) && Date.now() < until) Atomics.wait(wait,0,0,20);',
  '  if (!fs.existsSync(process.env.ALINK_TEST_STAGE_READY)) process.exit(67);',
  '}',
  'if (process.env.ALINK_TEST_INSTALL_COLLISION) {',
  '  const dest = process.env.ALINK_TEST_INSTALL_COLLISION;',
  '  fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, "keep.txt"), "concurrent directory");',
  '}',
  'if (process.argv[2] === "init") {',
  '  fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, "keep.txt"), "initialized isolated data");',
  '} else if (process.argv[2] === "owner-token") {',
  '  console.log(fs.readFileSync(path.join(home, "keep.txt"), "utf8"));',
  '} else process.exit(66);',
].join("\n");
const manifest = { name: "alink-local", version: "0.1.1-dev.2" };
const receiptFile = join(dest, "alink-install.json");
const keepData = join(data, "keep.txt");
const env = { ...process.env };
delete env.ALINK_TEST_FAIL_INSTALL;
delete env.ALINK_TEST_INSTALL_COLLISION;
delete env.ALINK_TEST_STAGE_READY;
const exists = path => stat(path).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
const verifyNoStage = async () => assert.deepEqual((await readdir(root)).filter(name => name.startsWith(".alink-install-")), []);

function run(command, args, cwd, overrides = {}) {
  const result = spawnSync(command, args, { cwd, env: { ...env, ...overrides }, encoding: "utf8", timeout: 90_000 });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}
const ps = (file, args = [], cwd = root, overrides) =>
  run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, ...args], cwd, overrides);
const install = overrides => mac
  ? run(process.execPath, [join(source, "install-macos.mjs"), "install", "--destination", dest, "--data", data], root, overrides)
  : ps(join(source, "alink-install-windows.ps1"), ["-Destination", dest, "-DataDirectory", data], root, overrides);

try {
  await mkdir(join(app, "dist"), { recursive: true });
  await writeFile(join(app, "package.json"), JSON.stringify(manifest));
  await writeFile(join(app, "build-info.json"), JSON.stringify({
    product: "Alink", version: manifest.version, platform: process.platform, arch: process.arch,
  }));
  if (mac) {
    await cp(join(scripts, "alink-install-macos.mjs"), join(source, "install-macos.mjs"));
    await mkdir(join(app, "bin"));
    await mkdir(join(app, "licenses"));
    await mkdir(join(app, "patches"));
    for (const name of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "README.md"]) {
      await writeFile(join(app, name), "");
    }
    await writeFile(join(app, "bin", "alink.js"), fixtureCli);
    await writeFile(join(app, "dist", "alink-home.js"),
      'exports.loadAlinkConfig=env=>({stateDir:require("node:path").join(env.ALINK_HOME,"state")});');
    await writeFile(join(app, "dist", "alink-maintenance.js"), "exports.withAlinkIdleState=async (_dir,cb)=>cb();");
    await writeFile(join(app, "dist", "alink-installation-journal.js"), "exports.assertAlinkInstallationSettled=async()=>{};");
    const helpers = join(root, "fixture-bin");
    await mkdir(helpers);
    // Use the real native publication dependency; only pnpm's download is stubbed.
    const koffiDir = process.env.ALINK_INSTALL_TEST_KOFFI
      ? resolve(process.env.ALINK_INSTALL_TEST_KOFFI)
      : resolve(scripts, "../node_modules/koffi");
    await symlink(koffiDir, join(helpers, "koffi"), "dir");
    await writeFile(join(helpers, "pnpm"), [
      "#!/bin/sh", "set -eu", 'if [ "\${ALINK_TEST_FAIL_INSTALL:-}" = 1 ]; then exit 61; fi',
      "/bin/mkdir node_modules", '/bin/ln -s "$(dirname "$0")/koffi" node_modules/koffi',
    ].join("\n"), { mode: 0o755 });
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = helpers + delimiter + env[pathKey];
  } else {
    const runtime = join(source, "runtime");
    await mkdir(runtime);
    await copyFile(process.execPath, join(runtime, "node.exe"));
    await writeFile(join(app, "dist", "alink-cli.js"), fixtureCli);
    // Leave lifecycle/legacy-port fault injection to the real offline-package smoke.
    await writeFile(join(app, "dist", "alink-home.js"), 'exports.loadAlinkConfig=()=>({stateDir:"fixture",liteAdminPort:0});');
    await writeFile(join(app, "dist", "alink-maintenance.js"), "exports.withAlinkIdleState=async (_dir,cb)=>cb();");
    await writeFile(join(app, "dist", "alink-installation-journal.js"),
      'exports.assertAlinkInstallationSettled=async()=>{};exports.inspect=async p=>require("node:fs").existsSync(p);');
    for (const name of ["alink-install-windows.ps1", "alink-uninstall-windows.ps1",
      "alink-windows-path.ps1", "alink-windows-uninstall-guard.mjs"]) {
      await cp(join(scripts, name), join(source, name));
    }
    await cp(join(scripts, "alink-installed-cli.ps1"), join(source, "alink.ps1"));
  }

  const failed = install({ ALINK_TEST_FAIL_INSTALL: "1" });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, mac ? /Command failed: pnpm install/ : /Alink initialization failed/);
  assert.equal(await exists(dest), false, "failed install must not reserve the destination");
  assert.equal(await exists(data), false);
  await verifyNoStage();
  console.log("PASS: failure leaves no installation or staging directory");

  const collision = install({ ALINK_TEST_INSTALL_COLLISION: dest });
  assert.equal(collision.status, 1, collision.output);
  assert.match(collision.output, mac ? /Unable to publish the installation/ : /FullyQualifiedErrorId\s*:\s*IOException/);
  assert.deepEqual(await readdir(dest), ["keep.txt"]);
  assert.equal(await readFile(join(dest, "keep.txt"), "utf8"), "concurrent directory");
  await verifyNoStage();
  await rm(dest, { recursive: true });
  console.log("PASS: publication cannot replace a destination that appeared mid-install");

  const ready = join(root, "held-stage.txt");
  let holderExit;
  if (windows) {
    const holder = join(root, "hold-stage.ps1");
    await writeFile(holder, [
      "param([string]$RootPath,[string]$ReadyPath)",
      "$ErrorActionPreference='Stop'",
      "$stream=$null",
      "$deadline=(Get-Date).AddSeconds(10)",
      "while (-not $stream -and (Get-Date) -lt $deadline) {",
      "  $stage=Get-ChildItem -LiteralPath $RootPath -Directory -Filter '.alink-install-*' | Select-Object -First 1",
      "  if ($stage) {",
      "    try { $stream=[IO.File]::Open((Join-Path $stage.FullName 'runtime\\node.exe'),'Open','Read','ReadWrite') }",
      "    catch [IO.IOException] {}",
      "  }",
      "  if (-not $stream) { Start-Sleep -Milliseconds 30 }",
      "}",
      "if (-not $stream) { throw 'Installer staging executable did not appear' }",
      "try { [IO.File]::WriteAllText($ReadyPath,'held without delete sharing'); Start-Sleep -Milliseconds 1200 }",
      "finally { $stream.Dispose() }",
    ].join("\r\n"));
    const process = spawn("powershell.exe", ["-NoProfile","-ExecutionPolicy","Bypass","-File",holder,root,ready],
      { stdio: "inherit", windowsHide: true });
    holderExit = once(process, "exit");
    void holderExit.catch(() => undefined);
  }
  const success = install(windows ? { ALINK_TEST_STAGE_READY: ready } : {});
  if (holderExit) assert.equal((await holderExit)[0], 0);
  assert.equal(success.status, 0, success.output);
  if (windows) assert.equal(await readFile(ready, "utf8"), "held without delete sharing", success.output);
  const receipt = JSON.parse((await readFile(receiptFile, "utf8")).replace(/^\uFEFF/, ""));
  assert.equal(receipt.destination, dest);
  assert.equal(receipt[mac ? "home" : "dataDirectory"], data);
  assert.equal(await readFile(keepData, "utf8"), "initialized isolated data");
  await verifyNoStage();

  const owner = mac
    ? run(process.execPath, [join(dest, "install-macos.mjs"), "owner-token"], root)
    : ps(join(dest, "alink.ps1"), ["owner-token"]);
  assert.equal(owner.status, 0, owner.output);
  assert.match(owner.output, /initialized isolated data/);
  const restrictedUninstaller = join(root, "uninstall-no-filehash.ps1");
  if (windows) {
    await writeFile(restrictedUninstaller, [
      "param([string]$Uninstaller)",
      "$ErrorActionPreference='Stop'",
      "function Get-FileHash { throw 'Get-FileHash is not available in this fixture' }",
      "& $Uninstaller",
    ].join("\r\n"));
  }
  const uninstalled = mac
    ? run(process.execPath, [join(dest, "install-macos.mjs"), "uninstall"], root)
    : ps(restrictedUninstaller, [join(dest, "alink-uninstall-windows.ps1")]);
  assert.equal(uninstalled.status, 0, uninstalled.output);
  assert.equal(await exists(dest), false);
  assert.equal(await readFile(keepData, "utf8"), "initialized isolated data");
  console.log("PASS: same destination retries successfully; owner command and uninstall preserve data" +
    (windows ? " despite a short staging lock and unavailable Get-FileHash" : ""));
} finally {
  await rm(root, { recursive: true, force: true });
}
