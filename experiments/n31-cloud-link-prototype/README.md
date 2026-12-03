# N31: Alink cloud-client consent preview

**Isolation:** This source-only preview is not imported by Alink, bundled by an installer, or connected to a broker. It fetches only its static files from localhost. All folders, clients, status checks, grants, and calls are synthetic and held in memory. The address ends in `.invalid` and cannot be used. No ChatGPT or Gemini client has been linked or verified.

## Try it locally

From this folder, run `node --test model.test.mjs`. To inspect the page, serve only this folder with `python3 -m http.server --bind 127.0.0.1 8191` and visit `http://127.0.0.1:8191`. The page lives outside Alink's production listener. An optional browser smoke uses `ALINK_TEST_CHROMIUM=/path/to/chromium node --test browser.test.mjs` with a disposable profile.

1. Allocate a simulated address and start the simulated connector. The address is not copyable yet.
2. Pass the separate simulated probe, then request access as the simulated client.
3. Enter the eight-character comparison code in the local card. Choose one folder and one read-class action; no access is preselected.
4. Simulate the allowed call and revoke the grant. These steps never read files or call MCP.

## Proposed boundary for a real implementation

| Boundary | Owner flow | Never implied or sent |
| --- | --- | --- |
| Broker / edge | An owner-reviewed invitation activates one opaque HTTPS `/mcp` address. A trusted provisioning response and authenticated independent probe establish endpoint identity and health. | A tunnel ID, heartbeat, allocated address, or connector process alone does not prove reachability. The broker never receives the Alink Owner Token, local file paths, or per-folder authorization payload. |
| Native connector | Displays a sanitized lifecycle (`unsupported`, `idle`, `starting`, `running`, `stopping`, `failed`) separately from endpoint state. | No raw stderr, credentials, arbitrary forwarded destination, or assumption that `running` means client connected. |
| Local owner consent | An authenticated, CSRF-protected local management page shows remote client identity, an expiring request, requested folder operations and approved subsets. | The public edge never routes management endpoints. Forwarded loopback/Host and reverse proxy headers never grant local-owner authority. The comparison code is used to correlate displays, not as a bearer credential. No reusable Owner Token enters a public form or URL. |
| Public MCP authorization | For a validated compatible client, bind consent to its client identity, validated redirect, endpoint/device generation, intended MCP audience, selected scope, and short-lived single-use exchange. Require a per-connection grant on each request; prove real access only with a scoped MCP acceptance call. | No automatic provider enablement, shared global folder scope, private credentials in URLs, or claim that approving a grant connects a named client. Existing connections do not acquire later-added folders without separate approval. |

A production grant needs an opaque folder handle and an individually approved read/list/search action set. Native enforcement must intersect that grant with the active owner policy, deny paths outside canonical approved roots, and avoid revealing even the names of ungranted roots. Do not allow remote write, delete, terminal, process, or Agent surfaces in this prototype's release scope. Rotation of the endpoint or device identity invalidates outstanding approvals; revocation denies later calls and refresh without relying on a cached UI state. Lifetime, redirects, OAuth tokens and authenticated probe mechanics need separate implementation and exact-client validation; these are intentionally not simulated as secure network behavior.

Release acceptance would require separate gates for provisioned HTTPS routing, no management exposure via the proxy, independent verified endpoint, expiring consent and one-time exchange, actual allowed/denied canonical path reads, revocation during a running session, and real compatibility checks for each client named. Local diagnostics never satisfy those gates.
