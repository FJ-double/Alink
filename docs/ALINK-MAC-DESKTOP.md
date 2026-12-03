# Alink desktop prototype for Apple Silicon

This internal prototype includes Alink, the pinned macOS ARM64 Node runtime,
the production dependency tree and its notices. It needs Apple Silicon and
macOS 13.5 or later. No command line, preinstalled Node, pnpm, Agent CLI or
administrator account is required to configure the local file tools.

**Not a public macOS installer.** This prototype has not been Developer ID
signed or Apple notarized. Use only a verified, locally built copy for
development and test. If macOS declines to launch the app, do not disable
Gatekeeper or remove quarantine. Public distribution needs a signed,
notarized candidate and verification on a clean Mac.

1. Extract the ZIP and open **Alink.app** in Finder. Leave the app running in
   the Dock. With a browser selected by macOS, its local setup page opens.
2. Select a small test folder, enable only the permissions and tools required,
   then select the wizard’s apply action. A fresh profile starts with no
   allowed folders, read-only tools only, and no shell, Agent, write or
   delete access. The default browser gets a 60-second one-use pairing
   grant that starts a 30-minute session in the current tab. Management
   stays on this computer.
3. To reopen the page, click Alink's Dock icon or choose **Alink → Open Alink
   Setup**. Choose **Quit Alink** when finished. If safe shutdown was refused
   while work is active, let it finish before retrying.

No existing manual Alink configuration is imported. Desktop data is kept at
`~/Library/Application Support/Alink/Desktop`, outside the app.
The prototype does not add a login item, run in the background after a normal quit, or create a tunnel. It uses the usual Alink local ports by default
(7686 for MCP, 7687 for setup); do not run another default-port instance at
the same time. Quitting then moving the app to the Trash leaves the data in
place; remove that data separately only if you no longer need it.

Maintainers can build this package from a locked checkout with
`pnpm install --frozen-lockfile` and
`node scripts/package-alink-macos-desktop.mjs` on an Apple Silicon Mac with
Xcode Command Line Tools installed. Set `ALINK_MACOS_NODE_TARBALL` to a
local copy of the pinned official Node archive to avoid downloading it
during packaging. The SHA-256 is checked in either case. The build
identifies its source, dependency and distribution status in
`releases/alink-macos-arm64-desktop.zip.json`.

For isolated maintainer test profiles, run
`node scripts/smoke-alink-macos-desktop.mjs releases/alink-macos-arm64-desktop.zip`.
Append `--finder` only in an authorized interactive Mac session to test the
actual app opening the default browser. Launch Services sets the absolute `ALINK_DESKTOP_HOME` override for its new Alink process.
Node's license is at `Contents/Resources/runtime/LICENSE`; the
package notices and `license-inventory.json` are under
`Contents/Resources/runtime/app`.
