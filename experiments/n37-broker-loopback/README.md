# N37 localhost enrollment to MCP SDK

Run with the repository dependencies installed:

    node --test experiments/n37-broker-loopback/transport.test.mjs

This source-only experiment does not change the packaged server or WebUI. The
automated journey uses one temporary HTTP server bound exclusively to
`127.0.0.1` on an ephemeral port, with a synthetic owner, device and client.
No DNS is looked up for its placeholder resource, and all requests stay on the
local listener. Nothing is installed or deployed.

1. The device fixture requests a comparison code for the registered client.
2. The owner fixture selects one local folder by a symbolic ID and confirms the
   code. N36/N32 persist the challenge and exact local consent, respectively.
3. The client fixture redeems once and receives an ephemeral MCP session
   capability. An actual MCP SDK client initializes and reads only the approved
   synthetic folder. Another registered but unapproved folder is denied.
4. The owner revokes while the same SDK client is connected. Its next tool
   call and tools listing are both denied with HTTP 403, without reading files.

Control routes reject missing or wrong role, cross-origin/mismatched host,
malformed/duplicate-key/extra-field JSON, injected identities or filesystem
paths, and payloads exceeding 4,096 bytes (including chunked input). The MCP
route uses the same bounded body parser. It validates a closed allowlist
(`initialize`, `notifications/initialized`, `tools/list`, and `tools/call`
for `read_sample`) before handing accepted messages to the real SDK. Only
the fixture SDK's current protocol version and nonnegative 31-bit numeric
request IDs are supported. Unsupported messages and protocol headers yield
a generic HTTP 400 without reflecting rejected fields or IDs. The fixture
has no request logging, and native failures do not disclose paths. Successful pairing intentionally returns the temporary code, and
successful redemption returns only a mock resource and temporary session token
to the corresponding fixture actor. The native device proof never appears in
a successful response or is accepted from HTTP.

The fixture does **not** provide an OAuth server, browser login, real cloud
identity, cross-host/distributed transaction guarantees, real provider, general
filesystem sandbox, or production session lifecycle. The three role credentials
and the MCP capabilities are synthetic, ephemeral values supplied inside the
test harness. There is no restart or transport-wide token recovery claim. The
same process role-separates control methods for this test; that is not deployed
isolation between local owner controls and a cloud ingress.
