# N35 macOS offline connector proof

This isolated Apple Silicon experiment drives the existing public connector
controller through the N34 owned process-group adapter for the official
bundled binary. It is unsupported by default and has no service, installer,
runtime endpoint or UI wiring. No command, host or credential can be supplied
to its connect action. The controller's synthetic local marker never reaches
the child.

When explicitly enabled with a disposable fixture application, the recipe
reads only the expected package executable name, verifies it against the
repository pin, and makes a private copy of the verified bytes. It runs only
`--no-autoupdate --version` under the macOS legacy sandbox tool's deny-network
profile with an isolated, explicit environment. If that tool is not available
or rejects the profile, there is no execution fallback. The asynchronous
ownership handoff never waits for the child to report readiness. A version
proof requires a zero exit code, matching output, positive process-group
cleanup and removal of the private executable snapshot. `publicReady` remains
false regardless of the offline result.

On a supported Mac, point the following test at a disposable `.app` laid out
as the actual package, with the official pin already verified in
`Contents/Resources/runtime/cloudflared/cloudflared`:

```sh
ALINK_N35_OFFLINE_PINNED_APP=/absolute/path/to/disposable/Alink.app \
  node --experimental-transform-types --test --test-isolation=none \
  experiments/n35-macos-offline-connector/darwin-version-proof.test.mjs
```

The official binary proves only version-mode execution and closure. The
long-lived stop, crash, and readiness-rejection cases use inert processes
in the separate N33/N34 fixtures. No public provisioning, authorization,
live connector, release packaging, or real client HTTPS/OAuth/MCP flow is
validated by these tests. The experimental offline sandbox is not an
application or product confinement design.
