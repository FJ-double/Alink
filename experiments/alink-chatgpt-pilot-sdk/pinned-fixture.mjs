// Test-only owned fixture. No path or data is accepted from an MCP request.
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function openPinnedSyntheticFile(marker) {
  if (typeof marker !== "string" || marker.length !== 54 || !/^ALINK_SYNTHETIC_PILOT_[a-f0-9]{32}$/.test(marker) ||
      !constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error("unsupported synthetic file fixture");
  const expected = Buffer.from(marker, "ascii");
  const dir = await mkdtemp(join(tmpdir(), "alink-pilot-owned-file-"));
  const path = join(dir, "marker.txt");
  const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let writer, descriptor, identity, closing;
  const exact = stat => stat.isFile() && stat.dev === identity.dev && stat.ino === identity.ino &&
    stat.size === BigInt(expected.length);
  try {
    writer = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | safeOpen, 0o600);
    await writer.writeFile(expected);
    identity = await writer.stat({ bigint: true });
    descriptor = await open(path, constants.O_RDONLY | safeOpen);
    if (!exact(await descriptor.stat({ bigint: true }))) throw Error("synthetic file identity mismatch");
    await writer.close();
    writer = undefined;
  } catch (error) {
    await Promise.allSettled([writer?.close(), descriptor?.close()]);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return Object.freeze({
    path, // Only for the owning test's replacement/tamper fixture.
    isClosed: () => descriptor.fd === -1,
    async read() {
      if (closing || !exact(await descriptor.stat({ bigint: true }))) throw Error("synthetic file unavailable");
      const bytes = Buffer.alloc(expected.length + 1);
      const { bytesRead } = await descriptor.read(bytes, 0, bytes.length, 0);
      if (closing || bytesRead !== expected.length || !bytes.subarray(0, bytesRead).equals(expected) ||
          !exact(await descriptor.stat({ bigint: true }))) throw Error("synthetic file unavailable");
      return marker;
    },
    close() {
      return closing ??= (async () => {
        try { await descriptor.close(); }
        finally { await rm(dir, { recursive: true, force: true }); }
      })();
    },
  });
}
