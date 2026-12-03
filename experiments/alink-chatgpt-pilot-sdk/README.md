# Alink synthetic S256-to-MCP SDK loopback witness

This source-only experiment builds directly on the independent grant contract
`3cbb47c5ccd7968d0fbcb5c43e6023ecbb25d4b8` (N38), without changing it or any
product routes. Run with Node 24 and the repository's lockfile dependencies:

```sh
node --test experiments/alink-chatgpt-pilot-sdk/mcp-fixture.test.mjs experiments/alink-chatgpt-pilot-grants/grants.test.mjs
```

The fixture creates a fresh temporary SQLite authorization store and a random,
harmless marker in memory. The synthetic client creates an actual S256
challenge; the private in-process owner explicitly approves the pinned policy;
the client exchanges the code in process for one opaque scoped access token.
Mismatched resource, wrong verifier and replay are rejected. The real installed
MCP JavaScript SDK then initializes, lists only `read_fixture`, and reads the
marker over actual HTTP on an ephemeral `127.0.0.1` port. The fixture has no
filesystem-read tool, cannot select another file, and exposes no write/command/
agent tools. Revocation via a different SQLite connection, and expiry at the
exact access deadline, both cause the same initialized client to receive HTTP
403 on its next read/list, with no further marker read.

Only POST `/mcp` is mounted. The observed resource and fixed callback remain
`.invalid` strings, never contacted. Inbound checks cover exact loopback
authority, supported protocol and bounded JSON with closed schemas for the
fixture SDK's initialize, initialized notification, list and one call.
Bodies, rejected fields, token values and IDs are not logged or exposed in
errors. The fixture uses a fresh stateless SDK server per request, deny-by-default
token checks around parsing and reading, generic rejection, local client request
timeouts, and closes owned connections and temporary DBs after each test.

This is **not** a public transport, real OAuth exchange or a ready pilot. Public
discovery and challenge metadata, redirects/callback delivery, signed-in browser
authorization and state, TLS/Cloudflare/edge trust, refresh/revocation
interoperability, production credential storage, real filesystem containment,
watchdog, packaging, public fallback/cleanup, and actual ChatGPT/Gemini account
and workspace behavior remain outside this experiment. It does not modify the
stock management listener or use an Owner Token, real account or device.
