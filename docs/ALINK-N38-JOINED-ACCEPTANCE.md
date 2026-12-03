# N38 joined local installation rehearsal (review only)

The native package smoke has a maintainer-only option to join these steps in
one fresh Alink profile: stock WebUI pairing from the real installed or
packaged CLI, test-only purchase UI overlay in the same stock admin tab,
one-use native binding in a synthetic SQLite ledger, explicit installed
read-only sample authorization, independent SDK read and outside denial,
then revocation of that same SDK client by the stock admin API. A simulated
tunnel-up state never unlocks a proof; the overlay shows its clearly marked
invalid-domain demo address only after the real local SDK read and denial.
There is no overlay in the packaged default app or product server route.

Evidence levels:

- Windows native automation invokes stock Setup.exe with temporary dirs,
  then installed Alink.exe without touching the host's default browser. It
  pairs an isolated headless browser and tests safe unattended uninstall.
  It checks the Windows official connector's pinned hash, never executes it.
- macOS native automation runs the bundled CLI/WebUI from the actual
  extracted app with isolated dirs. No Finder click, default browser or
  native Launch Services gesture is asserted. Separate authorized Mac
  version-only verification remains gated by its deny-network test.
- Linux source-built rehearsal compiles and uses the real CLI and server in
  a separate artifact-shaped directory, with no source-server fallback,
  simulates the purchase, and validates the same stock local SDK transport.
  It is not a Windows or macOS installation result.
- A clean interactive non-developer guest launch still has to be verified.
  Neither this fixture overlay nor standalone prototypes are customer
  purchase entry points. The next minimal shipped change is a stock
  local-WebUI purchase/consent page reachable after normal install with a
  bounded local API, not the browser-injected overlay.

Maintainer invocations (use a trusted isolated headless Chromium executable):

```sh
ALINK_TEST_CHROMIUM=/path/to/chromium node scripts/smoke-alink-n38-built.mjs
# after building the native artifact on each OS:
node scripts/smoke-alink-windows-setup.mjs --require-pair --cloudflared-hash-only --n38-journey
node scripts/smoke-alink-macos-desktop.mjs releases/alink-macos-arm64-desktop.zip --n38-journey
```

No real credentials, user files, external hostname, Cloudflare operation,
OAuth, public endpoint, production install, or approval for a public trial.
