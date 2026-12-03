# N31 managed-link broker mock

Source-only prototype against the N29 `bb124e5` design baseline. No production package imports this folder. It uses only Node built-ins. From the repo root:

```sh
node experiments/n31-cloud-broker-prototype/mock-broker.test.mjs
```

The suite runs 11 isolated transitions and one ephemeral loopback HTTP exercise. It does not require a Cloudflare account, domain, API key, SSH, provider account, or MCP app. It does not create DNS records or tunnels, invoke cloudflared, start a public listener, or authorize local file access. Only the test contains an HTTP listener; it binds `127.0.0.1` on a random port and is always closed. Public addresses are synthetic reserved `.invalid`; output contains no credentials.

## Boundaries

- Native start binds an operation to a hash of a device proof; the local installation owns the proof and the browser displays only a comparison code. Browser approval checks a synthetic invited account and creates no provider resources until the authenticated device claims. The mock account/invitation check and volatile state are not production identity, rate limits, or persistence.
- The fake provider has separate tunnel, ingress, DNS, and connector records. Post-write errors exercise idempotent reconciliation from the same journal/driver across broker re-instantiation. This is not evidence of real Cloudflare write semantics or disk durability.
- Only the authenticated device sees the one-generation `privateLease`. It is safe to retry before successful acknowledgement, then the status projection cannot redisclose it. The test tokens are random and prefixed `MOCK_ONLY_`. The mock lease TTL is local Alink policy, not a claim about Cloudflare token expiry.
- WebUI sees only a redacted status: `mode:"mock"`, `state`, `verified`, optional `publicMcpUrl` / `lastHeartbeat` / `cleanupPending`. Before online, an observed mock connector must answer anonymous MCP 401 with its exact OAuth resource, return matching protected-resource metadata, and not expose the management route. The test does not run OAuth, a remote MCP client, or any genuine connector.
- Local disable stops the own synthetic connector first; revoke/disconnect/DNS removal are ownership-checked and retriable. Foreign records and other devices are preserved. Sleeping/disconnected devices report offline, not a new hostname. Remote-only disable under provider outage still needs an explicit, verified fail-closed production strategy; this mock does not prove such propagation.
- Folder and granted operations stay local and are separate from the broker and tunnel. There is no real tenant configuration, reusable Owner Token, Cloudflare secret, OAuth credential, external telemetry, or filesystem path input.

A live pilot would require an explicitly approved dedicated test namespace/account, scoped server-side credentials, provider-specific reconciliation and revocation checks, a separate loopback MCP gateway, and a real cloud MCP OAuth test against synthetic read-only data.
