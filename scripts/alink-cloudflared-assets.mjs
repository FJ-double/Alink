import { closeSync, openSync } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { ALINK_CLOUDFLARED } from "../src/alink-cloudflared-pin.ts";

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function isAbsent(path) {
  try { await lstat(path); return false; }
  catch (error) { if (error.code !== "ENOENT") throw error; return true; }
}
function pin(target) {
  const selected = ALINK_CLOUDFLARED.targets[target];
  if (!selected) throw new Error("No verified cloudflared bundle for this platform.");
  return selected;
}

/** Maintainer packaging only. No tunnel command is run, downloaded executable auto-update,
 * service registration or existing user cloudflared directory is touched. */
export async function bundleAlinkCloudflared(runtime, {
  target = process.platform + "-" + process.arch,
  assetPath = process.env.ALINK_BUILD_CLOUDFLARED_ASSET,
} = {}) {
  const selected = pin(target);
  const destination = join(runtime, "cloudflared");
  if (!await isAbsent(destination)) throw new Error("Use a new, empty cloudflared bundle destination.");
  const tmp = await mkdtemp(join(runtime, ".cloudflared-build-"));
  try {
    const asset = assetPath ? resolve(assetPath) : join(tmp, selected.asset);
    if (!assetPath) {
      execFileSync(process.platform === "win32" ? "curl.exe" : "/usr/bin/curl", [
        "--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--proto-redir", "=https",
        "--max-time", "120", "--max-filesize", String(selected.assetSize + 1024),
        "--output", asset, ALINK_CLOUDFLARED.assetBaseUrl + selected.asset,
      ], { stdio: "inherit", windowsHide: true });
    }
    const input = await lstat(asset);
    if (!input.isFile() || input.size !== selected.assetSize || await digest(asset) !== selected.assetSha256) {
      throw new Error("The official cloudflared release asset size or SHA-256 did not match.");
    }
    const executable = join(tmp, selected.executable);
    if (target === "darwin-arm64") {
      const tar = process.platform === "win32" ? "tar.exe" : "/usr/bin/tar";
      const names = execFileSync(tar, ["-tf", asset], { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 });
      if (names.trim() !== selected.executable) throw new Error("Unexpected cloudflared release archive contents.");
      const fd = openSync(executable, "wx", 0o755);
      try {
        execFileSync(tar, ["-xOf", asset, selected.executable], { timeout: 15_000, stdio: ["ignore", fd, "inherit"] });
      } finally { closeSync(fd); }
    } else {
      // The Windows asset is the stand-alone PE, not the service installer.
      await copyFile(asset, executable);
    }
    if (await digest(executable) !== selected.executableSha256) throw new Error("Published cloudflared executable SHA-256 did not match.");
    if (process.platform !== "win32") await chmod(executable, 0o755);
    if (!assetPath) await rm(asset);
    const license = join(dirname(import.meta.filename), "cloudflared-licenses", "cloudflared-v" + ALINK_CLOUDFLARED.version + "-LICENSE");
    if (await digest(license) !== ALINK_CLOUDFLARED.licenseSha256) throw new Error("The bundled cloudflared license did not match upstream.");
    await copyFile(license, join(tmp, "LICENSE"));
    await writeFile(join(tmp, "manifest.json"), JSON.stringify({
      version: ALINK_CLOUDFLARED.version, target, asset: selected.asset, assetSha256: selected.assetSha256,
      executable: selected.executable, executableSha256: selected.executableSha256,
      releaseUrl: ALINK_CLOUDFLARED.releaseUrl,
      activation: "not-wired",
    }, null, 2) + "\n", { flag: "wx" });
    await rename(tmp, destination);
    return { version: ALINK_CLOUDFLARED.version, executableSha256: selected.executableSha256, activation: "not-wired" };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

/** Read the fixed packaged executable and enforce the exact repository hash without executing it. */
export async function verifyAlinkCloudflaredHash(runtime) {
  const target = process.platform + "-" + process.arch;
  const selected = pin(target);
  const path = join(runtime, "cloudflared", selected.executable);
  if (await digest(path) !== selected.executableSha256) throw new Error("Packaged cloudflared SHA-256 did not match.");
  return path;
}

/** Recheck the exact packaged binary before the one allowed native probe. */
export async function verifyAlinkCloudflaredVersion(runtime) {
  const path = await verifyAlinkCloudflaredHash(runtime);
  const version = execFileSync(path, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (!version.startsWith("cloudflared version " + ALINK_CLOUDFLARED.version + " ")) {
    throw new Error("Packaged cloudflared returned an unexpected version.");
  }
}
