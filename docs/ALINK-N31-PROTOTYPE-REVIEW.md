# N31: public MCP onboarding prototypes

**Status: review only.** This branch collects three separately runnable prototypes plus a wired synthetic acceptance test. No production listener, installer action, WebUI action, provider configuration, DNS, or tunnel connects them. Normal local-only use is unchanged. A bundled cloudflared executable is not a configured connector.

| Component | Verified behavior | Not implemented |
| --- | --- | --- |
| [Native packaging and lifecycle](ALINK-PUBLIC-CONNECTOR-PROTOTYPE.md) | The Apple Silicon desktop ZIP and Windows offline ZIP/Setup include the pinned upstream binary and license. Tests check the binary hash and run only `--version`. Fake-child tests cover the private lease, freshness, single-child state and redacted status. | No real spawn, device authentication, credential storage/rotation, remote revocation, or independent endpoint proof. |
| [Local consent preview](../experiments/n31-cloud-link-prototype/README.md) | A separate synthetic UI distinguishes connector running from endpoint verification. It models a comparison code, narrow read approval and revocation. | No production WebUI route or real authorization. It does not send local paths, secrets or requests to a broker. |
| [Managed-link broker mock](../experiments/n31-cloud-broker-prototype/README.md) | Synthetic invitation/claim, expiring private leases, ownership-checked cleanup, and mock endpoint readiness tests. A test makes real requests only to an ephemeral loopback HTTP listener. | No provider API, durable store, tenant identity, production credential handling, OAuth, or real MCP client. |

## Run from the repository root

Use the repository-pinned Node and pnpm (24.23.0 and 11.25.0 for hosted verification), then install the frozen dependencies. The following command runs the native fake-child tests, both mock suites and the wired loopback test; the browser checks explicitly skip without a Chromium executable:

```sh
pnpm install --frozen-lockfile
node --import tsx --test src/alink-public-connector.test.ts experiments/n31-cloud-broker-prototype/mock-broker.test.mjs experiments/n31-cloud-link-prototype/model.test.mjs experiments/n31-cloud-link-prototype/browser.test.mjs experiments/n31-wired-fixture/loopback-mcp.test.mjs
```

Set `ALINK_TEST_CHROMIUM` to the full Chromium/Chrome executable to include the disposable browser check. To manually see the separate mock WebUI, run this from the repository root:

```sh
python3 -m http.server --bind 127.0.0.1 --directory experiments/n31-cloud-link-prototype 8191
```

Open `http://127.0.0.1:8191`; follow mock allocate, probe, consent, read and revoke. The preview uses reserved `.invalid` addresses and never reads a user folder. The exact native input `46dc5c744b17f623b5a80233578d384cd5d86ae2` passed [macOS arm64 and Windows x64 hosted package validation](https://github.com/FJ-double/Alink/actions/runs/47055717682). That is not public compatibility or public deployment evidence.

## Wired synthetic acceptance

The [wired test](../experiments/n31-wired-fixture/loopback-mcp.test.mjs) connects these same modules inside one disposable fixture. The broker issues a private `.invalid` lease to the fake owned child. The mock still withholds link readiness until an actual loopback probe observes the expected anonymous MCP challenge, matching synthetic resource metadata and absence of an admin route. A local model approval gives one client read-only access to one fixed, generated sample file. An actual MCP SDK client receives that file through Streamable HTTP, cannot read a second folder, and is denied with HTTP 403 using the same initialized client immediately after its grant is revoked. The test stops the fake child and destroys its own listener and generated file.

This uses no external network, Cloudflare account, real OAuth code/token exchange, natural-language cloud client, or real user files. Only one temporary `127.0.0.1` listener is opened, and the SDK transport is forbidden from following redirects or contacting any other origin. The native connector still always reports `publicReady: false`.

## What needs to connect before a live pilot

1. Bind the broker's `{version, deviceId, generation, publicHost, gateway, expiresAt, token}` private lease to authenticated single-use device enrollment, exact expected host and durable replay/revocation state. In the mock the generation and expiry are numeric; the token is synthetic, and Alink's lease expiry is not proof that an upstream token expires.
2. Translate native lifecycle and broker public observations into two independent, sanitized UI states. A running child or healthy heartbeat must never make a URL copyable on its own. An eventual OS adapter must re-verify the exact packaged binary at spawn, use a private directory and clean child environment, and prove owned child/process-tree exit before replacement even across startup failure, timeout or restart. Do not leak credentials into local WebUI, arguments, stderr or telemetry.
3. Put a dedicated, read-only MCP gateway on loopback, separate from the admin/general MCP listeners. Bind each local approval to a client, endpoint/device generation, short lifetime and opaque folder handle with an exact read-only action subset. Intersect the grant with current canonical local policy and deny every new request or refresh after revocation. No terminal, writes, deletes, processes, Agent, or owner/admin routes belong on the public path.
4. Implement and verify public HTTPS routing and independent endpoint proof separately. Add narrowly scoped OAuth with validated exact redirects, PKCE, resource/audience and per-connection authorization. Use an independent remote client to verify an actual allowed synthetic read, denials and revocation. Claim ChatGPT or Gemini compatibility only after separately permitted, successful tests in those real clients.

The next gate is a **real local adapter** in an isolated build: keep the simulated broker and no tunnel, but replace the fixture-only identity/approval checks with a durable device binding, loopback gateway and revocable narrow grant over separately generated test data. Verify owned child-tree cleanup with an inert subprocess, not cloudflared. A live tunnel and actual external OAuth tests still need separate approval and subsequent normal platform signing/release gates.
