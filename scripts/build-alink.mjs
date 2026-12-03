import { chmod, copyFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { resolve, join, dirname, isAbsolute, relative, sep } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseDocument } from "yaml";
import { gunzipSync } from "node:zlib";
import { readAlinkGoNotices, writeAlinkGoNotices } from "./alink-go-notices.mjs";

const root = resolve(import.meta.dirname, "..");
const nativeHost = process.env.ALINK_BUILD_GO_HOST;
const mutationWorker = process.env.ALINK_BUILD_MUTATION_WORKER === "1";
const workerFile = process.env.ALINK_BUILD_WORKER_FILE === "1";
const agentCache = process.env.ALINK_BUILD_AGENT_CACHE === "1";
if (mutationWorker && !nativeHost) throw new Error("The bundled mutation worker requires ALINK_BUILD_GO_HOST.");
if (workerFile && !nativeHost) throw new Error("The worker file requires ALINK_BUILD_GO_HOST.");
if (agentCache && !nativeHost) throw new Error("Agent cache preparation requires ALINK_BUILD_GO_HOST.");
const output = nativeHost ? join(root, "releases", "hybrid") : join(root, "releases");
const stage = join(output, "alink-package");
const dist = join(stage, "dist");
const require = createRequire(join(root, "package.json"));
const platform = process.platform, arch = process.arch;
if (!((platform === "win32" && arch === "x64") || (platform === "darwin" && arch === "arm64"))) {
  throw new Error("Build on Windows x64 or macOS arm64.");
}
const target = platform === "win32" ? "windows-x64" : "macos-arm64";
const hostName = platform === "win32" ? "alink-native-host.exe" : "alink-native-host";
// A source archive carries its commit ID without implying that the extracted
// tree is pristine. A normal checkout must belong to the Alink root itself.
const sourceArchive = process.env.ALINK_BUILD_SOURCE_ARCHIVE;
if (!sourceArchive) {
  const checkout = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", windowsHide: true });
  if (checkout.status !== 0 || relative(realpathSync(root), realpathSync(checkout.stdout.replace(/\r?\n$/, ""))) !== "") {
    throw new Error("Build from the Alink repository root, or set ALINK_BUILD_SOURCE_ARCHIVE to the original source tar.gz.");
  }
}
let native;
if (nativeHost) {
  if (!isAbsolute(nativeHost) || !(await stat(nativeHost)).isFile()) {
    throw new Error("ALINK_BUILD_GO_HOST must name an absolute Go host executable.");
  }
  const path = realpathSync(nativeHost);
  const child = relative(stage, path);
  if (child === "" || (child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child))) {
    throw new Error("Keep the Go host executable outside the package staging directory.");
  }
  const command = process.env.ALINK_BUILD_GO ?? "go";
  const env = { ...process.env, GOPROXY: "off", GOTOOLCHAIN: "local" };
  const build = JSON.parse(execFileSync(command, ["version", "-m", "-json", path], { env, encoding: "utf8", windowsHide: true }));
  const settings = new Map((build.Settings ?? []).map(({ Key, Value }) => [Key, Value]));
  const sourceSha = settings.get("vcs.revision");
  if (build.Path !== "alink-native-host-study" || settings.get("GOOS") !== (platform === "win32" ? "windows" : "darwin") ||
    settings.get("GOARCH") !== (arch === "x64" ? "amd64" : "arm64") || settings.get("vcs.modified") !== "false" ||
    !/^[a-f0-9]{40}$/.test(sourceSha ?? "") || typeof build.GoVersion !== "string" || !build.GoVersion) {
    throw new Error("Use a clean Alink Go host build for the target platform.");
  }
  native = { path, sourceSha, goVersion: build.GoVersion, notices: await readAlinkGoNotices(command, build) };
  if (agentCache && execFileSync(path, ["print-agent-cache-directory"], {
    encoding: "utf8", timeout: 10_000, windowsHide: true,
  }).trim() !== ".agent-compile-cache") throw new Error("The native Alink host does not support the Agent cache directory.");
  if (workerFile) {
    native.workerScript = execFileSync(path, ["print-worker-script"], { timeout: 10_000, windowsHide: true });
    if (!native.workerScript.length) throw new Error("The native Alink host did not export a worker script.");
  }
}
await rm(stage, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", dist], { cwd: root, stdio: "inherit" });
const files = new Set();
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.name.endsWith(".js")) files.add(path);
  }
}
await walk(dist);
const retained = new Set();
async function visit(file) {
  if (retained.has(file)) return;
  if (!files.has(file)) throw new Error("Missing compiled runtime module: " + file);
  retained.add(file);
  const source = await readFile(file, "utf8");
  // Shared runtime still imports some Full modules. Keep their transitive
  // dependencies until the registration entrypoints are fully separated.
  for (const match of source.matchAll(/["'](\.\.?\/[A-Za-z0-9_./-]+\.js)["']/g)) {
    const target = resolve(dirname(file), match[1]);
    if (files.has(target)) await visit(target);
  }
}
for (const entry of ["alink-cli.js", "local-agent-daemon-main.js", "execution-runner-child.js", "provider-turn-child.js", "native-document-worker.js", "alink-public-connector.js", "alink-cloudflared-pin.js"])
  await visit(join(dist, entry));
for (const file of files) if (!retained.has(file)) await rm(file);
const base = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
// Only prune packages with no reference in the retained runtime graph.
// Keep an explicit list so optional/dynamic provider dependencies cannot be
// silently discarded by a heuristic scan.
const fullOnlyDependencies = ["@clack/prompts", "@modelcontextprotocol/ext-apps", "@pierre/diffs", "lucide", "react", "react-dom"];
const removedDependencies = fullOnlyDependencies.filter(name=>Object.hasOwn(base.dependencies,name));
const dependencies = { ...base.dependencies };
for (const file of retained) {
  const source = await readFile(file, "utf8");
  for (const name of fullOnlyDependencies) {
    if ([...source.matchAll(/["']([^"'\r\n]+)["']/g)].some(match => match[1] === name || match[1].startsWith(name + "/"))) {
      throw new Error("Removed package referenced by " + file + ": " + name);
    }
  }
}
for (const name of removedDependencies) delete dependencies[name];
for (const file of ["server.js", "project-console-router.js", "review-checkpoints.js", "codex-projects.js", "git-worktrees.js", "workspaces.js", "tool-surfaces/work-task.js"]) {
  if (retained.has(join(dist, file))) throw new Error("Full-only module retained: " + file);
}
const manifest = {
  name: "alink-local", version: base.version, private: true,
  description: "Alink — local MCP and Agent execution", type: "module",
  repository: { type: "git", url: "git+https://github.com/FJ-double/Alink.git" },
  license: base.license, engines: base.engines, packageManager: base.packageManager,
  bin: { alink: "bin/alink.js" },
  files: ["bin", "dist", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "licenses", "README.md", "build-info.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", ...(platform==="darwin"?["install-macos.mjs"]:[])],
  dependencies, devDependencies: base.devDependencies, overrides: base.overrides,
  os: [platform], cpu: [arch],
};
await writeFile(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
await mkdir(join(stage, "bin"), { recursive: true });
for (const file of ["alink.js", "run-entrypoint.js"]) await cp(join(root, "bin", file), join(stage, "bin", file));
if (native) {
  const executable = join(stage, "bin", hostName);
  await copyFile(native.path, executable);
  if (platform !== "win32") await chmod(executable, 0o755);
  if (native.workerScript) await writeFile(join(dist, "alink-worker-bootstrap.mjs"), native.workerScript);
}
for (const file of ["LICENSE", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) await cp(join(root, file), join(stage, file));
await cp(join(root, "patches"), join(stage, "patches"), { recursive: true });
await cp(join(root,"docs","ALINK-THIRD-PARTY-NOTICES.md"),join(stage,"THIRD_PARTY_NOTICES.md"));
await cp(join(root,"licenses","alink"),join(stage,"licenses"),{recursive:true});
if (native) {
  const { writeAlinkToolCatalog } = await import("./alink-tool-catalog.mjs");
  await writeAlinkToolCatalog(root, dist);
  await writeAlinkGoNotices(join(stage, "licenses", "go"), native.notices);
}
if (mutationWorker) {
  const { writeAlinkMutationWorker } = await import("./alink-mutation-worker.mjs");
  await writeAlinkMutationWorker(root, dist, join(stage, "licenses", "mutation-worker"));
}
if(platform==="darwin")await cp(join(root,"scripts","alink-install-macos.mjs"),join(stage,"install-macos.mjs"));
// Preserve pinned transitive/peer resolutions (including dev peer inputs).
// A frozen production install follows only the remaining importer dependencies.
const lockPath = join(stage, "pnpm-lock.yaml");
const lock = parseDocument(await readFile(lockPath, "utf8"));
for (const name of removedDependencies) {
  if (!lock.hasIn(["importers", ".", "dependencies", name])) throw new Error("Missing locked dependency: " + name);
  lock.deleteIn(["importers", ".", "dependencies", name]);
}
await writeFile(lockPath, lock.toString());
await writeFile(join(stage, "NOTICE"), "Alink is derived from TaskQuay (https://github.com/wrfgup/taskquay), an independently maintained fork of DevSpace (https://github.com/Waishnav/devspace).\nThe original MIT copyright notice is retained in LICENSE. See THIRD_PARTY_NOTICES.md for third-party distribution boundaries.\n");
await cp(join(root, "docs", "ALINK-README.md"), join(stage, "README.md"));
const sourceSha = sourceArchive
  ? execFileSync("git", ["get-tar-commit-id"], { input: gunzipSync(await readFile(sourceArchive)).subarray(0, 10240), encoding: "utf8" }).trim()
  : execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!/^[a-f0-9]{40}$/.test(sourceSha)) throw new Error("Invalid source revision.");
const dirty = sourceArchive ? null : !!execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim();
const { getDatabaseMigrationPlan } = await import(pathToFileURL(join(dist, "db", "migrations.js")).href);
await writeFile(join(stage, "build-info.json"), JSON.stringify({ product: "Alink", version: manifest.version,
  sourceSha, dirty, sourceProvenance: sourceArchive ? "git-archive-commit-id" : "git-checkout",
  ...(native && { nativeHost: { sourceSha: native.sourceSha, goVersion: native.goVersion,
    ...(mutationWorker && { mutationWorker: true }), ...(workerFile && { workerFile: true }),
    ...(agentCache && { agentCache: true }) } }),
  stateMigrations: getDatabaseMigrationPlan(),
  platform, arch, modules: retained.size, removedUnreachable: files.size - retained.size,
  directDependencies: Object.keys(dependencies).length, removedDependencies }, null, 2) + "\n");
console.log("Alink staging: " + stage + "; retained " + retained.size + " runtime modules, omitted " + (files.size - retained.size));
// Node-required developer distribution: include the frozen dependency lock,
// never local data, credentials, node_modules, or the private Git history.
const archive = join(output, "alink-"+target+"-node-required."+(platform==="win32"?"zip":"tar.gz"));
await rm(archive, { force: true });
execFileSync(platform==="win32"?"tar.exe":"tar", [platform==="win32"?"-a":"-z", "-cf", archive, "bin", "dist", "package.json",
  "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "licenses",
  "README.md", "build-info.json", ...(platform==="darwin"?["install-macos.mjs"]:[])], { cwd: stage, stdio: "inherit" });
console.log("Alink development archive: " + archive + " (" + (await stat(archive)).size + " bytes)");
