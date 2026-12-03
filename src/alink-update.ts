import semver from "semver";
import { z } from "zod";

const repository = "FJ-double/Alink";
const releaseApi = "https://api.github.com/repos/" + repository + "/releases?per_page=30";
const downloadBase = "https://github.com/" + repository + "/releases/download/";
const releaseAssetOrigins = new Set(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const releaseList = z.array(z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(z.object({
    name: z.string(),
    state: z.string(),
    browser_download_url: z.string(),
    size: z.number().int().nonnegative(),
    digest: z.string().nullish(),
  })),
})).max(30);

interface UpdateOptions {
  currentVersion: string;
  includePrereleases?: boolean;
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
}

export async function checkAlinkUpdate(options: UpdateOptions, request: typeof fetch = fetch) {
  const { currentVersion, platform, arch } = options;
  if (!semver.valid(currentVersion)) throw new Error("The installed Alink version is invalid.");
  const expectedName = platform === "win32" && arch === "x64" ? "alink-windows-x64-offline.zip"
    : platform === "darwin" && arch === "arm64" ? "alink-macos-arm64-node-required.tar.gz"
    : undefined;
  if (!expectedName) return { status: "unsupported_platform", currentVersion } as const;

  const response = await request(releaseApi, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Alink/" + currentVersion },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Alink release metadata request failed with HTTP " + response.status + ".");
  const parsed = releaseList.safeParse(await response.json());
  if (!parsed.success) throw new Error("GitHub returned invalid Alink release metadata.");

  const candidates = parsed.data.flatMap((release) => {
    const version = semver.valid(release.tag_name);
    if (!version || release.tag_name !== "v" + version || release.draft || !semver.gt(version, currentVersion)) return [];
    if (!options.includePrereleases && (release.prerelease || semver.prerelease(version))) return [];
    return [{ release, version }];
  });
  candidates.sort((left, right) => semver.rcompare(left.version, right.version));
  const latest = candidates[0];
  if (!latest) return { status: "up_to_date", currentVersion } as const;

  const matches = latest.release.assets.filter((asset) => asset.name === expectedName && asset.state === "uploaded" && asset.size > 0);
  const asset = matches.length === 1 ? matches[0] : undefined;
  const url = downloadBase + latest.release.tag_name + "/" + expectedName;
  const digest = asset?.digest?.match(/^sha256:([a-f\d]{64})$/i)?.[1];
  if (!asset || asset.browser_download_url !== url || !digest) {
    return { status: "asset_unavailable", currentVersion, version: latest.version, expectedName } as const;
  }
  return { status: "update_available", currentVersion, version: latest.version, tag: latest.release.tag_name,
    asset: { name: asset.name, url, size: asset.size, sha256: digest.toLowerCase() } } as const;
}

export type AvailableAlinkUpdate = Extract<Awaited<ReturnType<typeof checkAlinkUpdate>>, { status: "update_available" }>;

const approvedUpdate = z.object({
  status: z.literal("update_available"), currentVersion: z.string(), version: z.string(), tag: z.string(),
  asset: z.object({ name: z.string(), url: z.string(), size: z.number().int().positive(), sha256: z.string().regex(/^[a-f\d]{64}$/) }),
});

export function parseAlinkUpdateApproval(value: unknown): AvailableAlinkUpdate {
  const approved = approvedUpdate.safeParse(value);
  if (!approved.success) throw new Error("The confirmation file must contain an available candidate from Alink check-update.");
  return approved.data;
}

async function requestReleaseAsset(url: string, request: typeof fetch): Promise<Response> {
  const signal = AbortSignal.timeout(120_000);
  for (let hop = 0; hop < 5; hop++) {
    const response = await request(url, {
      headers: { Accept: "application/octet-stream", "Accept-Encoding": "identity", "User-Agent": "Alink updater" },
      redirect: "manual",
      signal,
    });
    if (!redirectStatuses.has(response.status)) return response;

    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw new Error("The Alink release asset redirect has no destination.");
    const next = new URL(location, url);
    if (!releaseAssetOrigins.has(next.origin) || next.username || next.password) {
      throw new Error("The Alink release asset redirect is outside the allowed GitHub origins.");
    }
    url = next.href;
  }
  throw new Error("Too many redirects for the Alink release asset.");
}

/** Supplies candidate bytes to the staging verifier after validating the
 * confirmed release, its source, and the stream size. The caller must finish
 * integrity verification before publishing a staged archive. */
export async function receiveAlinkUpdate(
  options: UpdateOptions & { approved: AvailableAlinkUpdate },
  consume: (chunk: Uint8Array) => void | Promise<void>,
  request: typeof fetch = fetch,
) {
  const { approved, currentVersion } = options;
  if (approved.currentVersion !== currentVersion || semver.valid(approved.version) !== approved.version ||
    !semver.valid(currentVersion) || !semver.gt(approved.version, currentVersion)) {
    throw new Error("Confirm a specific Alink update for the currently installed version.");
  }
  const candidate = await checkAlinkUpdate({
    ...options,
    includePrereleases: options.includePrereleases || Boolean(semver.prerelease(approved.version)),
  }, request);
  if (candidate.status !== "update_available" || candidate.tag !== approved.tag || candidate.version !== approved.version ||
    candidate.asset.name !== approved.asset.name || candidate.asset.url !== approved.asset.url ||
    candidate.asset.size !== approved.asset.size || candidate.asset.sha256 !== approved.asset.sha256) {
    throw new Error("The confirmed Alink candidate is unavailable or has changed. Check for updates again.");
  }

  const response = await requestReleaseAsset(candidate.asset.url, request);
  const encoding = response.headers.get("content-encoding");
  const length = response.headers.get("content-length");
  if (response.status !== 200 || !response.body || (encoding !== null && encoding.toLowerCase() !== "identity") ||
    (length !== null && length !== String(candidate.asset.size))) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The Alink release asset response does not match the confirmed archive.");
  }
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > candidate.asset.size) throw new Error("The Alink archive exceeded its published size.");
      await consume(chunk.value);
    }
    if (received !== candidate.asset.size) throw new Error("The Alink archive ended before its published size.");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return candidate;
}
