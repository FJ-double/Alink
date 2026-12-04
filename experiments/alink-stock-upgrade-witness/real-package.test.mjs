/** Opt-in maintainer witness. Never point this at an existing installation. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const oldSource = "d06df1e871ca68913d79a959e2992120a1784221";
const reviewedParent = "37a154806d3ee66a883777cb60a9ce46219e2b92";
const oldVersion = "0.1.1-dev.2", newVersion = "0.1.1-dev.3";
const oldNodeVersion = "24.20.0", driverNodeVersion = "24.23.0";
const lockSha = "e44bc3e57ff5e9c69e37b650f6132fa1aef3847b71de6fdcee2f7491532ca1f7";
const mac = process.platform === "darwin", win = process.platform === "win32";
const asset = win ? "alink-windows-x64-offline.zip" : "alink-macos-arm64-node-required.tar.gz";
const approvedName = "ALINK_STOCK_UPGRADE_WITNESS";
const own = (dir, p) => { const r = relative(dir, p); return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep); };
const overlap = (a, b) => own(a, b) || own(b, a);
const physical = async (raw, kind) => {
  assert.ok(raw && isAbsolute(raw), "Use absolute paths for explicitly approved disposable witness inputs");
  const found = await Promise.all([realpath(raw), lstat(raw)]).catch(() => undefined);
  assert.ok(found && (win ? found[0].toLowerCase() === resolve(raw).toLowerCase() : found[0] === resolve(raw))
    && (kind === "directory" ? found[1].isDirectory() : found[1].isFile()), "Witness input is not a physical " + kind);
  return found[0];
};
const sha = async p => { const h = createHash("sha256"); for await (const c of createReadStream(p)) h.update(c); return h.digest("hex"); };
const json = async file => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
// Do not signal a child on elapsed time or output overflow. Abandon only the
// observation on timeout; keep the owned fixture for reconciliation.
const dependencyFailure = output => {
  if (/\bERR_PNPM_(?:NO_OFFLINE_META|META_FETCH_FAIL)\b/.test(output)) return "metadata";
  if (/\bERR_PNPM_(?:NO_OFFLINE_TARBALL|TARBALL_INTEGRITY|UNEXPECTED_STORE)\b/.test(output)) return "store";
  if (/\bERR_PNPM_(?:OUTDATED_LOCKFILE|FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|LOCKFILE_MISSING_DEPENDENCY|BROKEN_LOCKFILE)\b/.test(output)) return "lockfile";
  if (/\b(?:ELIFECYCLE|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL|ERR_PNPM_IGNORED_BUILDS)\b/.test(output)) return "lifecycle";
  return "nonzero";
};
const windowsInstallFailure = output => {
  if (/\bPathTooLongException\b|The specified path, file name, or both are too long|The filename or extension is too long/i.test(output)) return "path-length";
  if (/PSSecurityException|running scripts is disabled|is not digitally signed/i.test(output)) return "execution-policy";
  if (/ParameterArgumentValidationErrorEmptyStringNotAllowed,Microsoft\.PowerShell\.Commands\.JoinPathCommand/i.test(output)
    || (/Join-Path/i.test(output) && /Cannot bind argument to parameter ['"]Path['"] because it is an empty string/i.test(output))) return "empty-join-path";
  if (/Alink requires Windows x64 and 64-bit PowerShell/.test(output)) return "runtime-architecture";
  if (/Offline runtime missing|Alink package version or platform is inconsistent|declared Alink native host is missing|declared Alink mutation worker is missing/.test(output)) return "package-validation";
  if (/Installation and data directories must be separate|Use a new installation directory separate from the extracted package|Destination already exists/i.test(output)) return "destination-validation";
  if (/Cannot verify the installer staging directory identity|installer staging directory changed/i.test(output)) return "stage-identity";
  if (/Alink initialization failed/.test(output)) return "runtime-initialization";
  if (/UnauthorizedAccessException|Access to the path .* is denied|Access is denied/i.test(output)) return "access";
  if (/CopyItemCommand/.test(output)) return "copy";
  if (/The process cannot access the file because it is being used by another process|sharing violation/i.test(output)) return "sharing";
  return "nonzero";
};
const run = (bin, args, { timeout = 10000, classifyDependencies = false, classifyWindowsInstall = false,
  quietExitCodes, ...opts }, label) => new Promise((yes, no) => {
  const diagnostics = classifyDependencies || classifyWindowsInstall;
  let child;
  try { child = spawn(bin, args, { ...opts, shell: false, windowsHide: true,
    stdio: ["ignore", "pipe", diagnostics ? "pipe" : "ignore"] }); }
  catch { no(Error("Witness command could not start: " + label)); return; }
  const limit = 128 * 1024, chunks = [], stderr = [];
  let received = 0, overflow = false, failed = false, timedOut = false;
  const retain = (stream, sink) => {
    stream.on("data", chunk => {
      if (timedOut || overflow) return;
      received += chunk.length;
      if (received > limit) { overflow = true; chunks.length = stderr.length = 0; }
      else sink.push(chunk);
    });
    stream.on("error", () => { failed = true; });
  };
  retain(child.stdout, chunks);
  if (diagnostics) retain(child.stderr, stderr);
  child.once("error", () => { failed = true; });
  const timer = setTimeout(() => {
    timedOut = true; chunks.length = stderr.length = 0;
    // Never close the pipes on timeout; the sinks keep draining naturally while available.
    child.unref();
    child.stdout.unref?.();
    child.stderr?.unref?.();
    no(Error("Witness command not confirmed closed; preserve fixture: " + label));
  }, timeout);
  child.once("close", (code, signal) => {
    clearTimeout(timer);
    if (timedOut) return;
    if (quietExitCodes) {
      if (failed || overflow || signal || received !== 0 || !quietExitCodes.includes(code)) {
        no(Error("Windows Startup witness returned an unrecognized outcome: " + label));
      } else yes(code);
      return;
    }
    if (code !== 0 || signal || failed || overflow) {
      let category = "";
      if (diagnostics) {
        const classify = classifyWindowsInstall ? windowsInstallFailure : dependencyFailure;
        category = " (" + (overflow ? "output-limit" : failed ? "io" : signal ? "signal"
          : classify(Buffer.concat(chunks).toString("utf8") + "\n" + Buffer.concat(stderr).toString("utf8"))) + ")";
      }
      no(Error("Witness command failed or exceeded its bounded output: " + label + category));
    } else yes(Buffer.concat(chunks).toString("utf8").trim());
  });
});

const psFlags = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned"];
const startupParts = ["AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "StartUp"];
const windowsChildEnvironment = (p, home, scratch, withAppData) => ({
  PATH: p.PATH, HOME: home, USERPROFILE: home, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
  SystemRoot: p.SystemRoot, WINDIR: p.WINDIR, SystemDrive: p.SystemDrive,
  PROCESSOR_ARCHITECTURE: p.PROCESSOR_ARCHITECTURE,
  ...(withAppData ? { APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") } : {}),
});
const startupPath = home => join(home, ...startupParts);
const hostedWindowsRoot = async p => {
  assert.ok(win && process.arch === "x64" && p.GITHUB_ACTIONS === "true" && p.RUNNER_ENVIRONMENT === "github-hosted",
    "Windows Startup witness requires the isolated hosted Windows runner");
  const parent = await physical(p.ALINK_UPGRADE_FIXTURE_PARENT, "directory");
  const temp = await physical(await realpath(p.RUNNER_TEMP), "directory");
  assert.ok(own(temp, parent) && temp !== parent, "Windows Startup fixture must be freshly owned below hosted runner temp");
  for (const path of [homedir(), p.USERPROFILE, p.LOCALAPPDATA, p.APPDATA, p.SystemRoot, p.ProgramFiles, p.ProgramData]
    .filter(v => v && isAbsolute(v))) {
    const aliases = [resolve(path), await realpath(path).catch(() => resolve(path))];
    assert.ok(aliases.every(alias => !overlap(alias, parent)), "Windows Startup witness may not overlap the real account or system roots");
  }
  return parent;
};
const startupCheck = (ps, opts, command, expected, quietExitCodes, label) => run(ps, [...psFlags, "-Command", command],
  { ...opts, quietExitCodes, env: { ...opts.env, ALINK_SYNTHETIC_STARTUP_EXPECTED: expected } }, label);
const startupJoin = "$j=Join-Path $p 'Alink-witness-only.lnk';"
  + "$x=[IO.Path]::Combine($env:ALINK_SYNTHETIC_STARTUP_EXPECTED,'Alink-witness-only.lnk');"
  + "if(-not [string]::Equals($j,$x,[StringComparison]::OrdinalIgnoreCase)){exit 20};exit 0";
const startupRealCommand = "$ErrorActionPreference='Stop';try{$p=[Environment]::GetFolderPath('Startup');"
  + "if([string]::IsNullOrEmpty($p)){exit 18};"
  + "if(-not [string]::Equals($p,$env:ALINK_SYNTHETIC_STARTUP_EXPECTED,[StringComparison]::OrdinalIgnoreCase)){exit 19};"
  + startupJoin + "}catch{exit 20}";
const attributeCommand = "$ErrorActionPreference='Stop';try{$a=[IO.File]::GetAttributes($env:ALINK_SYNTHETIC_STARTUP_EXPECTED);"
  + "if((($a -band [IO.FileAttributes]::Directory) -eq 0) -or (($a -band [IO.FileAttributes]::ReparsePoint) -ne 0)){exit 20};exit 0}catch{exit 20}";
const verifyStartupChain = async (ps, opts, home, parts, create) => {
  let path = home;
  for (let i = 0; i <= parts.length; i++) {
    if (i) path = join(path, parts[i - 1]);
    const exists = await lstat(path).then(() => true, e => {
      if (e.code === "ENOENT") return false;
      throw Error("Cannot safely inspect the owned Startup fixture");
    });
    if (!exists && create && i) await mkdir(path, { mode: 0o700 });
    await physical(path, "directory");
    await startupCheck(ps, opts, attributeCommand, path, [0], "verify non-reparse Startup fixture ancestor");
  }
};
const startupStatus = code => code === 18 ? "empty" : code === 19 ? "outside" : "unexpected";
async function proveWindowsStartupBeforeBuild() {
  const p = process.env;
  assert.equal(process.versions.node, oldNodeVersion, "Run the Windows Startup preflight with pinned prior Node");
  const parent = await hostedWindowsRoot(p);
  const home = join(parent, "windows-home"), scratch = join(parent, "windows-probe-tmp");
  await mkdir(home, { mode: 0o700 });
  await mkdir(scratch, { mode: 0o700 });
  await Promise.all([physical(home, "directory"), physical(scratch, "directory")]);
  const ps = join(p.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const opts = { cwd: parent, env: windowsChildEnvironment(p, home, scratch, false) };
  const expect = startupPath(home);
  const emptyJoinCommand = "$ErrorActionPreference='Stop';$p=[Environment]::GetFolderPath('Startup');"
    + "if(-not [string]::IsNullOrEmpty($p)){exit 19};"
    + "try{$null=Join-Path $p 'Alink-witness-only.lnk';exit 20}catch{"
    + "if($_.FullyQualifiedErrorId -eq 'ParameterArgumentValidationErrorEmptyStringNotAllowed,Microsoft.PowerShell.Commands.JoinPathCommand'){exit 18};exit 20}";
  const emptyJoin = await startupCheck(ps, opts, emptyJoinCommand, expect, [18,19,20], "reproduce stock empty Startup join");
  if (emptyJoin !== 18) throw Error("Windows Startup preflight HOLD: baseline empty-path binding error not reproduced");
  console.log("ALINK_WINDOWS_STARTUP_JOIN_EMPTY_CONFIRMED");
  const withAppData = { ...opts, env: windowsChildEnvironment(p, home, scratch, true) };
  const dryLookup = "$ErrorActionPreference='Stop';try{$p=[Environment]::GetFolderPath('Startup','DoNotVerify');"
    + "if([string]::IsNullOrEmpty($p)){exit 18};"
    + "if([string]::Equals($p,$env:ALINK_SYNTHETIC_STARTUP_EXPECTED,[StringComparison]::OrdinalIgnoreCase)){exit 0};exit 19"
    + "}catch{exit 20}";
  const outcome = await startupCheck(ps, withAppData, dryLookup, expect, [0,18,19,20], "map synthetic Startup without creating it");
  if (outcome !== 0) throw Error("Windows Startup preflight HOLD: synthetic mapping " + startupStatus(outcome));
  // Only touch the known fixture subtree after Windows reports that exact path itself.
  await verifyStartupChain(ps, withAppData, home, startupParts, true);
  await verifyStartupChain(ps, withAppData, home, ["AppData", "Local"], true);
  const verified = await startupCheck(ps, withAppData, startupRealCommand, expect, [0,18,19,20], "verify physical synthetic Startup binding");
  if (verified !== 0) throw Error("Windows Startup preflight HOLD: physical mapping " + startupStatus(verified));
  assert.equal((await readdir(expect)).length, 0, "Owned Startup fixture must stay empty");
  console.log("ALINK_WINDOWS_OWNED_STARTUP_CONFIRMED: empty fixture, no shortcut written");
}

if (process.env.ALINK_WINDOWS_STARTUP_PREFLIGHT === "1") {
  await proveWindowsStartupBeforeBuild();
} else test("stock packaged N28 update and failed validation rollback retain a synthetic SQLite session", {
  skip: process.env[approvedName] !== "1",
}, async () => {
  assert.ok((win && process.arch === "x64") || (mac && process.arch === "arm64"), "Use a disposable supported native runner");
  assert.equal(process.versions.node, driverNodeVersion, "Use the candidate native runner Node version");
  const p = process.env;
  const expected = [p.ALINK_UPGRADE_OLD_SHA256, p.ALINK_UPGRADE_NEW_SHA256];
  const source = p.ALINK_UPGRADE_NEW_SOURCE_SHA;
  assert.ok(expected.every(h => /^[a-f0-9]{64}$/.test(h ?? "")) && /^[a-f0-9]{40}$/.test(source ?? "")
    && source !== oldSource && source !== reviewedParent,
    "Require pre-recorded owned build source and exact archive SHA-256 digests");
  assert.equal(await sha(new URL("../../package.json", import.meta.url)),
    "2adf9e2363e4b69cc377907a0024b2987d24c378de3c8ba21c06a48dd8a877b8", "Exact version-only driver source required");
  assert.equal(await sha(new URL("../../pnpm-lock.yaml", import.meta.url)), lockSha, "Candidate source dependency lock differs");
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const git = (args, label) => run("git", ["--no-pager", ...args], { cwd: checkout, env: {
    PATH: p.PATH, SystemRoot: p.SystemRoot, WINDIR: p.WINDIR, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: win ? "NUL" : "/dev/null",
  } }, label);
  assert.equal(await git(["rev-list", "--parents", "-n", "1", "HEAD"], "identify exact candidate child"),
    source + " " + reviewedParent, "Candidate must have exactly the reviewed direct parent");
  assert.equal(await git(["diff-tree", "--no-commit-id", "--no-ext-diff", "--no-renames", "--name-only", "-r", "HEAD^", "HEAD"],
    "verify version-only source change"), "package.json", "Candidate must contain only the version change");
  const status = await git(["-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=all"],
    "verify clean driver checkout");
  assert.ok(status === "" || status === "?? experiments/alink-stock-upgrade-witness/real-package.test.mjs",
    "Candidate checkout must be clean apart from this external witness source");
  const [parent, oldOriginal, newOriginal] = await Promise.all([
    physical(p.ALINK_UPGRADE_FIXTURE_PARENT, "directory"), physical(p.ALINK_UPGRADE_OLD_ARCHIVE, "file"),
    physical(p.ALINK_UPGRADE_NEW_ARCHIVE, "file"),
  ]);
  const blocked = [homedir(), p.USERPROFILE, p.LOCALAPPDATA, p.APPDATA,
    ...(win ? [p.SystemRoot, p.ProgramFiles, p.ProgramData] : ["/System", "/Library", "/private/var/root"])];
  const paths = [parent, oldOriginal, newOriginal];
  for (const b of blocked.filter(v => v && isAbsolute(v))) {
    const aliases = [resolve(b), await realpath(b).catch(() => resolve(b))];
    assert.ok(paths.every(a => aliases.every(a2 => !overlap(a, a2))), "Fixture must not overlap real profile or protected roots");
  }
  assert.ok(oldOriginal !== newOriginal && dirname(parent) !== parent, "Use two independent immutable archives and a dedicated fixture parent");
  assert.deepEqual(await Promise.all([sha(oldOriginal), sha(newOriginal)]), expected);
  const nativeOldNode = mac ? await physical(p.ALINK_UPGRADE_N28_NODE, "file") : undefined;
  const store = mac ? await physical(p.ALINK_UPGRADE_PNPM_STORE, "directory") : undefined;
  const cache = mac ? await physical(p.ALINK_UPGRADE_PNPM_CACHE, "directory") : undefined;
  const npmCache = mac ? await physical(p.ALINK_UPGRADE_NPM_CACHE, "directory") : undefined;
  if (mac) {
    const caches = [store, cache, npmCache];
    assert.ok(caches.every(path => dirname(path) === parent)
      && new Set(caches).size === caches.length && caches.every(path => !overlap(path, nativeOldNode)),
    "Dependency stores must be distinct private siblings within the owned hosted fixture");
    for (const b of blocked.filter(v => v && isAbsolute(v))) {
      const aliases = [resolve(b), await realpath(b).catch(() => resolve(b))];
      assert.ok([nativeOldNode, ...caches].every(a => aliases.every(a2 => !overlap(a, a2))),
        "Use a dedicated external pinned Node and offline caches");
    }
  }
  const windowsHome = win ? await physical(join(await hostedWindowsRoot(p), "windows-home"), "directory") : undefined;
  const lab = await realpath(await mkdtemp(join(parent, "alink-stock-upgrade-")));
  const osHome = windowsHome ?? join(lab, "home"), scratch = join(lab, "tmp");
  await mkdir(scratch);
  if (!win) await mkdir(osHome);
  const oldArchive = join(lab, "prior-archive"), newArchive = join(lab, "candidate-archive");
  await Promise.all([copyFile(oldOriginal, oldArchive, constants.COPYFILE_EXCL), copyFile(newOriginal, newArchive, constants.COPYFILE_EXCL)]);
  assert.deepEqual(await Promise.all([sha(oldArchive), sha(newArchive)]), expected);
  const tools = win ? join(p.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin";
  const tar = win ? join(tools, "tar.exe") : "/usr/bin/tar";
  const ps = join(tools, "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = win ? windowsChildEnvironment(p, osHome, scratch, true)
    : { PATH: p.PATH, HOME: osHome, TEMP: scratch, TMP: scratch, TMPDIR: scratch, CI: "true",
      pnpm_config_store_dir: store, PNPM_CONFIG_CACHE_DIR: cache, npm_config_cache: npmCache };
  const opts = { cwd: lab, env };
  const app = dir => win ? join(dir, "app") : dir;
  const entry = dir => win ? join(app(dir), "dist", "alink-cli.js") : join(dir, "bin", "alink.js");
  const node = dir => win ? join(dir, "runtime", "node.exe") : nativeOldNode;
  const build = dir => json(join(app(dir), "build-info.json"));
  const receipt = dir => json(join(dir, "alink-install.json"));
  const packagedLocks = new Map();
  const verifyBuild = async (dir, version, sourceSha) => {
    const b = await build(dir);
    assert.ok(b.product === "Alink" && b.version === version && b.sourceSha === sourceSha && b.dirty === false
      && b.platform === process.platform && b.arch === process.arch && !b.nativeHost, "Expected exact clean stock Node build");
    assert.equal((await json(join(app(dir), "package.json"))).version, version);
    // Build scripts remove omitted dependencies from the packaged importer. Do not compare
    // its transformed lock to the repository lock; pin each one from its reviewed archive.
    const locked = await sha(join(app(dir), "pnpm-lock.yaml"));
    if (packagedLocks.has(version)) assert.equal(locked, packagedLocks.get(version), "Installed package lock changed");
    else packagedLocks.set(version, locked);
    return b;
  };
  const extract = async (archive, label) => {
    const dst = join(lab, label);
    await mkdir(dst);
    await run(tar, ["-x", "--no-same-owner", "--no-same-permissions", "-k", "-f", archive, "-C", dst],
      { ...opts, timeout: 120000 }, "extract approved package");
    return win ? join(dst, "alink-windows-x64") : dst;
  };
  const prepareMac = async cwd => {
    if (!mac) return assert.fail("Unexpected Windows external dependencies");
    assert.ok(own(lab, await realpath(cwd)), "Offline installation escaped the fixture");
    await run("pnpm", ["install", "--prod", "--offline", "--frozen-lockfile"],
      { ...opts, cwd, timeout: 90000, classifyDependencies: true }, "prepare locked offline dependencies");
  };
  const cli = (dir, ...args) => run(node(dir), [entry(dir), ...args], opts, "check exact packaged CLI");
  const checkDb = async (dir, stateDir, root, action, backup) => {
    // Short-lived child owns the native addon, so Windows can later move the directory.
    const driver = "const [f,s,r,a,b]=process.argv.slice(1);let h;"
      + "if(a==='inspect-backup'){const {createRequire}=await import('node:module'),D=createRequire(f)('better-sqlite3');"
      + "const sqlite=new D(b,{readonly:true,fileMustExist:true});h={sqlite,close:()=>sqlite.close()};}"
      + "else{const m=await import(f);h=m.openDatabase(s);}"
      + "try{const d=h.sqlite;if(a==='seed'){d.prepare('insert into workspace_sessions(id,root,created_at,last_used_at) values (?,?,?,?)')"
      + ".run('alink-stock-upgrade-fixture',r,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');await d.backup(b);}"
      + "const row=d.prepare('select id,root,created_at,last_used_at from workspace_sessions where id=?').get('alink-stock-upgrade-fixture');"
      + "const history=d.prepare('select version,name from devspace_schema_migrations order by version').all();"
      + "const quick=d.pragma('quick_check',{simple:true});process.stdout.write(JSON.stringify({row,history,quick}));}finally{h.close();}";
    return JSON.parse(await run(node(dir), ["--input-type=module", "-e", driver, pathToFileURL(join(app(dir), "dist", "db", "client.js")).href,
      stateDir, root, action, backup ?? ""], opts, "exercise packaged SQLite in a closed child"));
  };
  const childOptions = (cwd, home) => ({ ...opts, cwd, env: { ...env, ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home } });
  // Packages are immutable inputs. A failure leaves only the new fixture lab, for safe reconciliation.
  let completed = false;
  const before = process.env;
  try {
    // This named Node test is run as its own test session. Product subprocesses and tmpdirs
    // see the hermetic fixture environment, not the launcher's account data or Node options.
    process.env = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string"));
    const { loadAlinkConfig } = await import("../../src/alink-home.js");
    const { checkAlinkUpdate } = await import("../../src/alink-update.js");
    const { activateAlinkInstallation, applyAlinkUpdate, assertAlinkInstallationSettled,
      recoverAlinkInstallation, stageVerifiedAlinkRelease } = await import("../../src/alink-update-activation.js");
    const noJournal = async stateDir => {
      await assertAlinkInstallationSettled(stateDir);
      await assert.rejects(access(join(stateDir, "alink-pending-installation.json")), { code: "ENOENT" });
    };
    if (mac) {
      assert.equal(await run(nativeOldNode, ["-p", "process.versions.node"], opts, "identify recorded N28 Node"), oldNodeVersion);
      assert.equal(await run("pnpm", ["--version"], opts, "identify pinned offline pnpm"), "11.25.0");
      const configuredCache = await run("pnpm", ["config", "get", "cacheDir"], opts, "read configured pnpm cache");
      assert.ok(configuredCache === cache, "Pinned pnpm did not select the dedicated verification cache");
    }
    const oldUnpacked = await extract(oldArchive, "old-unpacked");
    const newUnpacked = await extract(newArchive, "new-unpacked");
    await verifyBuild(oldUnpacked, oldVersion, oldSource);
    const newBuild = await verifyBuild(newUnpacked, newVersion, source);
    if (win) {
      assert.equal(await run(node(oldUnpacked), ["-p", "process.versions.node"], opts, "identify old bundled Node"), oldNodeVersion);
      assert.equal(await run(node(newUnpacked), ["-p", "process.versions.node"], opts, "identify candidate bundled Node"), driverNodeVersion);
    } else await prepareMac(newUnpacked);
    // Independent genuine readiness preflight, with its own empty data home and a short natural deadline.
    assert.equal(await run(node(newUnpacked), [entry(newUnpacked), "verify-update-runtime"],
      childOptions(newUnpacked, join(lab, "probe-data")), "preflight candidate package"), newVersion);

    const fixtures = async name => {
      const room = join(lab, name), destination = join(room, "app"), home = join(room, "data"), root = join(room, "workspace");
      await mkdir(room); await mkdir(root);
      if (win) {
        await verifyStartupChain(ps, opts, osHome, startupParts, false);
        await verifyStartupChain(ps, opts, osHome, ["AppData", "Local"], false);
        await startupCheck(ps, opts, startupRealCommand, startupPath(osHome), [0], "reconfirm owned Startup before unchanged N28 install");
        await run(ps, [...psFlags, "-File", join(oldUnpacked, "alink-install-windows.ps1"),
          "-Destination", destination, "-DataDirectory", home],
        { ...opts, timeout: 90000, classifyWindowsInstall: true }, "install N28 offline");
      } else await run(nativeOldNode, [join(oldUnpacked, "install-macos.mjs"), "install", "--destination", destination,
        "--data", home, "--offline"], { ...opts, timeout: 90000, classifyDependencies: true }, "install N28 offline");
      await verifyBuild(destination, oldVersion, oldSource);
      assert.equal(await cli(destination, "version"), oldVersion);
      const config = loadAlinkConfig({ ALINK_HOME: home });
      assert.ok(config.stateDir === join(home, "state"), "N28 data was not isolated");
      const stateDir = config.stateDir;
      const record = await receipt(destination);
      assert.ok(win ? record.startupShortcut === null : record.node === nativeOldNode, "Installer launch identity differs");
      const sqliteBackup = join(room, "closed-n28.sqlite");
      const seed = await checkDb(destination, stateDir, root, "seed", sqliteBackup);
      assert.ok(seed.row?.root === root && seed.quick === "ok" && Array.isArray(seed.history) && seed.history.length > 0,
        "Real N28 database seed was not read back");
      assert.deepEqual(seed.history, newBuild.stateMigrations, "Unexpected migration-plan change");
      assert.ok((await stat(sqliteBackup)).size > 0, "Closed synthetic SQLite backup is missing");
      assert.deepEqual(await checkDb(destination, stateDir, root, "inspect-backup", sqliteBackup), seed);
      const configDigest = await sha(join(home, "config.jsonc"));
      const launcherDigest = win ? await sha(join(destination, "start-alink.vbs")) : null;
      return { destination, stateDir, home, root, record, seed, configDigest, launcherDigest };
    };
    const unchanged = async (f, version) => {
      assert.equal(await cli(f.destination, "version"), version);
      await verifyBuild(f.destination, version, version === oldVersion ? oldSource : source);
      assert.deepEqual(await receipt(f.destination), { ...f.record, version });
      assert.equal(await sha(join(f.home, "config.jsonc")), f.configDigest);
      if (win) assert.equal(await sha(join(f.destination, "start-alink.vbs")), f.launcherDigest);
      assert.deepEqual(await checkDb(f.destination, f.stateDir, f.root, "read"), f.seed);
      await noJournal(f.stateDir);
      assert.equal(await recoverAlinkInstallation({ destination: f.destination, stateDir: f.stateDir }), false);
    };
    const releaseList = "https://api.github.com/repos/FJ-double/Alink/releases?per_page=30";
    const tag = "v" + newVersion;
    const url = "https://github.com/FJ-double/Alink/releases/download/" + tag + "/" + asset;
    const size = (await stat(newArchive)).size;
    const request = async input => {
      if (input === releaseList) return Response.json([{ tag_name: tag, draft: false, prerelease: true,
        assets: [{ name: asset, state: "uploaded", browser_download_url: url, size, digest: "sha256:" + expected[1] }] }]);
      if (input === url) return new Response(Readable.toWeb(createReadStream(newArchive)), { headers: { "Content-Length": String(size) } });
      throw Error("Witness refused an unexpected request");
    };
    const alreadyVerified = () => sha(newArchive).then(actual => assert.equal(actual, expected[1]));
    const approved = await checkAlinkUpdate({ currentVersion: oldVersion, platform: process.platform, arch: process.arch, includePrereleases: true }, request);
    assert.ok(approved.status === "update_available" && approved.version === newVersion && approved.asset.sha256 === expected[1],
      "Updater did not approve the exact fixture release");

    const success = await fixtures("successful-update");
    await alreadyVerified();
    const installed = await applyAlinkUpdate({ destination: success.destination, stateDir: success.stateDir, approved,
      includePrereleases: true }, request, prepareMac);
    assert.equal(installed.version, newVersion);
    assert.equal(installed.previousVersion, oldVersion);
    assert.equal(installed.backupPath, null); // No schema change in this exact curated version pair.
    assert.ok(own(lab, await realpath(installed.previousInstallation)), "Previous package escaped the fixture");
    await verifyBuild(installed.previousInstallation, oldVersion, oldSource);
    await unchanged(success, newVersion);

    const refusal = await fixtures("validation-refused");
    const stage = { destination: refusal.destination, stateDir: refusal.stateDir, currentVersion: oldVersion,
      version: newVersion, workspace: await mkdtemp(join(dirname(refusal.destination), ".alink-update-")) };
    await alreadyVerified();
    await stageVerifiedAlinkRelease({ ...stage, archive: newArchive }, prepareMac);
    let validated = 0;
    const sentinel = Error("Synthetic validation refusal after the real package switch");
    await assert.rejects(activateAlinkInstallation({ ...stage, validate: async installedDirectory => {
      validated++;
      assert.ok(installedDirectory === refusal.destination, "Unexpected installed destination during validation");
      await verifyBuild(installedDirectory, newVersion, source);
      assert.deepEqual(await receipt(installedDirectory), { ...refusal.record, version: newVersion });
      throw sentinel;
    } }), e => e === sentinel);
    assert.equal(validated, 1);
    await unchanged(refusal, oldVersion);
    completed = true;
  } finally {
    process.env = before;
    if (completed) await rm(lab, { recursive: true, force: true });
  }
});
