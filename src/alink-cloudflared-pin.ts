// Upstream 2026.11.2 GitHub release asset metadata verifies the archive.
// Release notes list the inner darwin executable digest under the .tgz name.
export const ALINK_CLOUDFLARED = {
  version: "2026.11.2",
  releaseUrl: "https://github.com/cloudflare/cloudflared/releases/tag/2026.11.2",
  assetBaseUrl: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/",
  licenseSha256: "58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd",
  targets: {
    "darwin-arm64": {
      asset: "cloudflared-darwin-arm64.tgz",
      assetSize: 19889939,
      assetSha256: "f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55",
      executable: "cloudflared",
      executableSha256: "8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55",
    },
    "win32-x64": {
      asset: "cloudflared-windows-amd64.exe",
      assetSize: 55470800,
      assetSha256: "555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113",
      executable: "cloudflared.exe",
      executableSha256: "555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113",
    },
  },
} as const;
