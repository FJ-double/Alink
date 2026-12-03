# N37 isolated loopback and Windows restricted version proofs

- [Loopback broker/MCP tests](../experiments/n37-broker-loopback/README.md):
  an actual SDK client reads a generated sample over `127.0.0.1`, after
  explicit synthetic enrollment and a narrow owner approval. Replay,
  pre-consent access, wrong roles, malformed inputs, and a new call on a
  revoked grant are denied. The `.invalid` value is a resource identifier,
  not a reachable public endpoint. These tests do not establish real OAuth,
  broker identity, deployment, or distributed consistency.
- [Windows restricted version harness](../experiments/n37-windows-restricted-version/README.md):
  the newly built, deliberately inert and hash-pinned child exercises
  handle-based pinning, suspended Job/AppContainer/token checks, natural and
  stopped exit, and cleanup. The runner has no official-binary input and
  explicitly rejects that invocation. It does not establish general
  outbound/IPC denial or run cloudflared.

Review-only CI retains the N36 local Windows denial witness and shared
hash-only Windows Setup verification on both exact review branch names,
including an eventual PR head. The Mac version check still requires its
non-skipped deny-network witness and has no unconfined fallback. Only the
N37 review branch/head runs the two new experiments. No production setting,
service, tunnel, public route, credential, release or user data is touched.
