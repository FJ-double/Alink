import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { dirname, isAbsolute, join } from "node:path";
import { loadAlinkConfig } from "./app/dist/alink-home.js";
import { assertAlinkInstallationSettled, inspect } from "./app/dist/alink-installation-journal.js";
import { withAlinkIdleState } from "./app/dist/alink-maintenance.js";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const expected = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf8"));
const { destination, home, receiptHash, shortcut, shortcutHash } = expected;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function reserveManagementPort(port) {
  const listener = createServer(socket => socket.destroy());
  listener.listen({ port, host: "127.0.0.1", exclusive: true });
  try { await once(listener, "listening"); }
  catch (cause) { throw new Error("Cannot reserve the Alink management port; installation retained.", { cause }); }
  return () => new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
}

async function retire() {
  if (process.platform !== "win32" || !isAbsolute(destination) || dirname(destination) === destination || !isAbsolute(home)) {
    throw new Error("Could not establish Windows installation identity.");
  }
  const { stateDir, liteAdminPort } = loadAlinkConfig({ ALINK_HOME: home });
  await withAlinkIdleState(stateDir, async () => {
    await assertAlinkInstallationSettled(stateDir);
    // Hosts from before the lifecycle lock bind loopback management before MCP.
    const release = await reserveManagementPort(liteAdminPort);
    try {
      if (!(await lstat(destination)).isDirectory() || !same(await realpath(destination), destination) ||
          sha(await readFile(join(destination, "alink-install.json"))) !== receiptHash) {
        throw new Error("The installation changed while preparing removal; installation retained.");
      }
      const retired = await mkdtemp(join(dirname(destination), ".alink-retired-"));
      const moved = join(retired, "installation");
      // Retire the original path while startup is excluded. A later cleanup error
      // cannot leave a launchable path referring to a partly removed installation.
      try { await rename(destination, moved); }
      catch (error) {
        await rm(retired, { force: true, recursive: true });
        throw new Error("Could not retire the Windows installation directory; installation retained.", { cause: error });
      }
      try {
        if (shortcut && await inspect(shortcut)) {
          if ((await lstat(shortcut)).isFile() && sha(await readFile(shortcut)) === shortcutHash) await rm(shortcut);
          else console.warn("Startup shortcut changed while preparing removal; shortcut retained.");
        }
      } catch (error) { console.warn("Alink was retired but Startup shortcut cleanup failed:", error.message); }
      try { await rm(retired, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }); }
      catch (error) { console.warn("Alink was retired but files remain at", retired, "-", error.message); }
    } finally { await release(); }
  });
  console.log("Alink application removed. Data retained at: " + home);
}

retire().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
