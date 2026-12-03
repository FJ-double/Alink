import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { writeAlinkLicenseInventory } from "./alink-license-inventory.mjs";
import { bundleAlinkCloudflared } from "./alink-cloudflared-assets.mjs";

const root = resolve(import.meta.dirname, "..");
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Build on Apple Silicon macOS.");
if (process.env.ALINK_BUILD_GO_HOST || process.env.ALINK_BUILD_MUTATION_WORKER === "1" ||
    process.env.ALINK_BUILD_WORKER_FILE === "1" || process.env.ALINK_BUILD_AGENT_CACHE === "1") {
  throw new Error("The desktop prototype uses the bundled Node runtime only.");
}
// Official Node SHASUMS256.txt from this release. The optional local build
// input is checked against the same pin; the desktop app never downloads Node.
const nodeVersion = "24.23.0";
const nodeSha256 = "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6";
const nodeArchiveFolder = "node-v" + nodeVersion + "-darwin-arm64";
const output = join(root, "releases");
const stage = join(output, "alink-package");
const finalZip = join(output, "alink-macos-arm64-desktop.zip");
const scratch = await mkdtemp(join(tmpdir(), "alink-macos-desktop-"));
const hash = async file => {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
};
function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: root, stdio: "inherit", ...options });
}
try {
  const provided = process.env.ALINK_MACOS_NODE_TARBALL;
  const archive = provided ? resolve(provided) : join(scratch, nodeArchiveFolder + ".tar.gz");
  if (!provided) run("/usr/bin/curl", ["--fail", "--location", "--silent", "--show-error", "--max-time", "120",
    "--proto", "=https", "--output", archive, "https://nodejs.org/dist/v" + nodeVersion + "/" + nodeArchiveFolder + ".tar.gz"]);
  if (await hash(archive) !== nodeSha256) throw new Error("The official Node archive SHA-256 did not match.");
  run("/usr/bin/tar", ["-xf", archive, "-C", scratch, nodeArchiveFolder + "/bin/node", nodeArchiveFolder + "/LICENSE"]);
  const pinnedNode = join(scratch, nodeArchiveFolder, "bin", "node");
  const env = { ...process.env, PATH: dirname(pinnedNode) + ":" + process.env.PATH };
  run(pinnedNode, [join(root, "scripts/build-alink.mjs")], { env });

  const bundle = join(scratch, "Alink.app");
  const contents = join(bundle, "Contents");
  const resources = join(contents, "Resources");
  const bundledNode = join(resources, "runtime", "node");
  const app = join(resources, "runtime", "app");
  await mkdir(app, { recursive: true });
  await mkdir(join(contents, "MacOS"));
  await copyFile(pinnedNode, bundledNode);
  await chmod(bundledNode, 0o755);
  await copyFile(join(scratch, nodeArchiveFolder, "LICENSE"), join(resources, "runtime", "LICENSE"));
  const cloudflared = await bundleAlinkCloudflared(join(resources, "runtime"));
  for (const name of ["bin", "dist", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", "LICENSE", "NOTICE",
    "THIRD_PARTY_NOTICES.md", "licenses", "README.md", "build-info.json"]) {
    await cp(join(stage, name), join(app, name), { recursive: true });
  }
  run("pnpm", ["install", "--prod", "--offline", "--frozen-lockfile", "--config.node-linker=hoisted"], { cwd: app, env });
  // The standalone app never runs pnpm. Its generated install state can
  // include absolute build-machine paths and is not needed by Node.
  for (const name of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) {
    await rm(join(app, "node_modules", name), { force: true });
  }
  const virtualStore = join(app, "node_modules", ".pnpm");
  const storeContents = await readdir(virtualStore).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (storeContents.some(name => name !== "lock.yaml")) throw new Error("Unexpected non-hoisted package contents.");
  await rm(virtualStore, { recursive: true, force: true });
  // pnpm generates CLI symlinks for dependencies this app only imports.
  // Keep the upstream packages (including notices), not the unused shims.
  async function inspect(dir) {
    if (basename(dir) === "node_modules") await rm(join(dir, ".bin"), { recursive: true, force: true });
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error("Non-portable dependency link: " + path);
      if (item.isDirectory()) await inspect(path);
    }
  }
  await inspect(join(app, "node_modules"));
  console.log("Alink macOS dependency license inventory: " + JSON.stringify(await writeAlinkLicenseInventory(app)));
  run(bundledNode, ["-e", "const db=new (require('better-sqlite3'))(':memory:'); db.close();require('koffi');"], { cwd: app });
  await copyFile(join(root, "docs", "ALINK-MAC-DESKTOP.md"), join(resources, "About-this-build.md"));
  const info = JSON.parse(await readFile(join(app, "build-info.json"), "utf8"));
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(info.version)) throw new Error("Invalid application version.");
  await writeFile(join(contents, "Info.plist"), '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>\n' +
    '<key>CFBundleName</key><string>Alink</string>\n<key>CFBundleDisplayName</key><string>Alink</string>\n' +
    '<key>CFBundleIdentifier</key><string>com.fjdouble.alink.desktop</string>\n' +
    '<key>CFBundleExecutable</key><string>Alink</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n' +
    '<key>CFBundleShortVersionString</key><string>' + info.version.split(/[-+]/)[0] + '</string>\n' +
    '<key>CFBundleVersion</key><string>' + info.version.split(/[-+]/)[0] + '</string>\n' +
    '<key>LSMinimumSystemVersion</key><string>13.5</string>\n<key>NSHighResolutionCapable</key><true/>\n' +
    '</dict></plist>\n');
  run("/usr/bin/plutil", ["-lint", join(contents, "Info.plist")]);
  run("/usr/bin/xcrun", ["swiftc", "-target", "arm64-apple-macos13.5", "-swift-version", "5", "-parse-as-library", "-O",
    join(root, "scripts/alink-macos-launcher.swift"), "-o", join(contents, "MacOS", "Alink")]);

  const zip = join(scratch, "alink-macos-arm64-desktop.zip");
  run("/usr/bin/ditto", ["-c", "-k", "--keepParent", bundle, zip]);
  await copyFile(zip, finalZip);
  const metadata = { ...info, artifact: "alink-macos-arm64-desktop.zip", bytes: (await stat(finalZip)).size,
    sha256: await hash(finalZip), node: nodeVersion, nodeArchiveSha256: nodeSha256, cloudflared, developerIdSigned: false, notarized: false };
  await writeFile(finalZip + ".json", JSON.stringify(metadata, null, 2) + "\n");
  console.log(JSON.stringify(metadata));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
