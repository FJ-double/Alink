import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiveAlinkUpdate, type AvailableAlinkUpdate } from "./alink-update.js";

/** Hand the private archive to the installer only after verifying its bytes. */
export async function withVerifiedAlinkUpdate<T>(options: Parameters<typeof receiveAlinkUpdate>[0],
  install: (archive: string, candidate: AvailableAlinkUpdate) => Promise<T>, request: typeof fetch = fetch): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "alink-download-"));
  const archive = join(directory, "release-archive");
  try {
    const file = await open(archive, "wx", 0o600);
    let candidate: AvailableAlinkUpdate;
    try {
      const digest = createHash("sha256");
      candidate = await receiveAlinkUpdate(options, async chunk => {
        await file.writeFile(chunk);
        digest.update(chunk);
      }, request);
      if (digest.digest("hex") !== candidate.asset.sha256) {
        throw new Error("The downloaded Alink release failed its published SHA-256 checksum.");
      }
    } finally { await file.close(); }
    return await install(archive, candidate);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
