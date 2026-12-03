# Alink synthetic HTTP OAuth-to-MCP loopback witness

This source-only experiment sits atop `4334352921c20cd8736821d5621a91ee16258948`.
It changes neither the previous grant and SDK fixtures nor the shipped HTTP
server. Run with Node 24 and the repository's locked dependencies:

```sh
node --test experiments/alink-chatgpt-pilot-http/oauth-loopback.test.mjs experiments/alink-chatgpt-pilot-sdk/mcp-fixture.test.mjs experiments/alink-chatgpt-pilot-grants/grants.test.mjs
```

Three temporary listeners bind only to ephemeral `127.0.0.1` ports: a mock
OAuth/MCP edge, the independent test client's callback, and the prior verified
MCP SDK fixture behind the edge. There is no DNS/tunnel, browser, account,
external endpoint, or ordinary document. The MCP content is a harmless
generated marker held in memory; the test creates only its SQLite state files.

1. Anonymous POST `/mcp` returns 401 with a protected-resource metadata link
   whose resource and advertised issuer match the exact edge HTTP origin.
   Discovery reports one authorization-code flow, one client-auth method
   (`none` for the fixture public client), and S256 only.
2. The test client submits one exact client, resource, callback and scope with
   S256 and fresh state over HTTP. The initial authorization request stages
   consent; it cannot return the code without explicit approval from a separate
   in-process fixture owner. There is no HTTP approval or local-admin route.
   Its one-use continuation is a fixture convenience, not a browser login flow.
3. The edge returns the code only in an exact registered HTTP callback redirect,
   with state and issuer. The separate client listener verifies both before
   exchange. The client rejects stale state or a mismatched issuer, and the
   edge rejects a wrong binding, wrong verifier or spent code. Only validated
   wire values map internally onto the unchanged grant contract's fixed
   `.invalid` identifiers; it never uses a supplied URL to choose a destination.
   The first empty ledger attachment pins the exact wire client, issuer,
   resource and callback in the same SQLite store as its grant families.
   An unbound store containing families is rejected. On reopen an explicit,
   identical issuer/port and callback are required; a distinct registration
   cannot adopt that DB, and an independently bound store does not accept the
   first one's bearer. Database access is trusted in this fixture.
4. The actual locked MCP SDK initializes and reads one marker with the exchanged
   bearer. Private revocation immediately denies the same client's next read or
   list. The same bearer survives a verified exact-registration reopen only;
   that does not recover a pending in-memory continuation. The hard deadline
   disables edge routes; explicit teardown closes all
   three listeners and removes test state. Nothing is published.

The experiment exercises pieces of [RFC 6749 §4.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1),
[RFC 7636 S256](https://www.rfc-editor.org/rfc/rfc7636#section-4.2),
[RFC 8414](https://www.rfc-editor.org/rfc/rfc8414),
[RFC 8707](https://www.rfc-editor.org/rfc/rfc8707),
[RFC 9207](https://www.rfc-editor.org/rfc/rfc9207),
and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728). This is not conformance
or real public OAuth evidence. Loopback HTTP is not public HTTPS. Live TLS/edge
trust, real client registration including DCR, authenticated browser and CSRF
handling, general redirect/error handling, refresh, real account consent or
credential storage, actual file containment, background watchdog, packaging,
and ChatGPT/Gemini eligibility/interoperability remain out of scope. Successful
callback and token responses necessarily contain synthetic code/state or bearer;
other diagnostics are generic and no request values are logged.
