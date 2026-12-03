// Isolated N35 Darwin proof only. No package registration, tunnel or user input.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ALINK_CLOUDFLARED } from "../../src/alink-cloudflared-pin.ts";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";
import { startOwnedDarwinGroup } from "../n33-macos-connector-lifecycle/owned-process-group.mjs";

const pin = Object.freeze({ ...ALINK_CLOUDFLARED.targets["darwin-arm64"] });
const fixedVersion = ALINK_CLOUDFLARED.version;
const fixtureDevice = "offline-darwin-version-proof";
const sandbox = "/usr/bin/sandbox-exec";
const denyNetwork = "(version 1)(allow default)(deny network*)";
const unsuccessful = Object.freeze({ verified: false, publicReady: false });
const verified = Object.freeze({
  verified: true, version: fixedVersion, cleanup: "confirmed", publicReady: false,
});
const fail = () => Error("Offline Darwin version proof could not be prepared.");

async function verifiedBinaryCopy(appRoot) {
  const bundleBinary = join(appRoot, "Contents", "Resources", "runtime", "cloudflared", pin.executable);
  // Do not follow the executable's final symlink, consult PATH or execute the
  // bundle path after hashing. Pin the exact bytes written to private scratch.
  const input = await open(bundleBinary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 96 * 1024 * 1024) throw fail();
    bytes = Buffer.allocUnsafe(stat.size);
    let off = 0;
    while (off < bytes.length) {
      const { bytesRead } = await input.read(bytes, off, bytes.length - off, off);
      if (!bytesRead) throw fail();
      off += bytesRead;
    }
    if ((await input.read(Buffer.alloc(1), 0, 1, bytes.length)).bytesRead ||
        createHash("sha256").update(bytes).digest("hex") !== pin.executableSha256) throw fail();
  } finally { await input.close(); }
  const directory = await mkdtemp(join(tmpdir(), "alink-offline-version-"));
  const executable = join(directory, pin.executable);
  const clean = async () => {
    try { await unlink(executable); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    await rmdir(directory);
  };
  try {
    await writeFile(executable, bytes, { flag: "wx", mode: 0o500 });
    return { directory, executable, clean };
  } catch (err) {
    await clean();
    throw err;
  }
}

/** appRoot is supplied only by the local exercise harness, never a route.
 * No option accepts a binary, argument list, user credentials or endpoint. */
export function createDarwinOfflineVersionProof(options = {}) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype ||
      Reflect.ownKeys(options).some(k => k !== "enabled" && k !== "appRoot"))
    throw TypeError("Only the isolated offline version recipe is supported.");
  const enabled = Object.hasOwn(options, "enabled") && options.enabled === true && process.platform === "darwin" && process.arch === "arm64";
  const appRoot = options.appRoot;
  if (enabled && (typeof appRoot !== "string" || !isAbsolute(appRoot))) throw fail();

  let current, generation = 0;
  const controller = new AlinkPublicConnector(enabled ? {
    deviceId: fixtureDevice, expectedPublicHost: "offline.invalid",
    validateLease: async request => {
      if (request !== current) throw fail();
      return {
        version: 1, generation: request.generation, deviceId: fixtureDevice,
        gateway: "local-mcp-gateway", publicHost: "offline.invalid",
        expiresAt: Date.now() + 10_000, token: "OfflineSyntheticFixtureMarkerOnly",
      };
    },
    startOwned: async lease => {
      const owned = current;
      if (!owned || owned.generation !== lease.generation) throw fail();
      const snapshot = await verifiedBinaryCopy(appRoot);
      let output = "", group;
      try {
        group = startOwnedDarwinGroup({
          executable: sandbox, // a missing/denied OS sandbox never falls back
          args: ["-p", denyNetwork, snapshot.executable, "--no-autoupdate", "--version"],
          cwd: snapshot.directory,
          env: { HOME: snapshot.directory, TMPDIR: snapshot.directory, LANG: "C" },
          onFixtureOutput: text => { output += text; },
        });
      } catch (cause) {
        await snapshot.clean();
        throw cause;
      }
      owned.owned = true;
      const closed = group.closed.then(() => snapshot.clean());
      void Promise.all([group.started, group.rootResult, closed]).then(
        ([, root]) => owned.receipt.resolve(root?.code === 0 && root.signal === null &&
          output.trim().startsWith("cloudflared version " + fixedVersion + " ") ? verified : unsuccessful),
        () => owned.receipt.resolve(unsuccessful),
      );
      void closed.then(() => { if (current === owned) current = undefined; }, () => {});
      // Handoff occurs now, before observing started/version output. A
      // failing or slow spawn can't give up the controller's owned group.
      return { closed, stop: group.stop };
    },
  } : undefined);

  return Object.freeze({
    status: () => controller.status(),
    disconnect: () => controller.disconnect(),
    async connect(...arguments_) {
      if (arguments_.length) throw TypeError("The offline test accepts no connection arguments.");
      if (!enabled) return { state: controller.status(), proof: Promise.resolve(unsuccessful) };
      if (current) return { state: controller.status(), proof: current.receipt.promise };
      const attempt = { generation: ++generation, receipt: Promise.withResolvers(), owned: false };
      current = attempt;
      const state = await controller.connect(attempt);
      if (!attempt.owned) {
        attempt.receipt.resolve(unsuccessful);
        if (current === attempt) current = undefined;
      }
      return { state, proof: attempt.receipt.promise };
    },
  });
}
