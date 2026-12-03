# N38 standalone mock purchased activation

Run `node --test experiments/n38-mock-activation/ledger.test.mjs` from the
repository root with Node 24. No third-party dependencies, network, accounts,
billing, Cloudflare API, or deployed routes are used. The installer string is a
fixture label, not a package path or download URL. This module is not imported
by the shipping app.

- The seller fixture reserves one distinct tunnel, hostname, DNS record, route,
  and opaque synthetic connector credential per entitlement. A staged
  entitlement has not been activated or verified online. The mock delivery
  handoff contains only the installer label, entitlement ID, expiring activation
  code and its deadline. The seller can clear unused expired fixture credentials
  with `expireUnused(sellerHandle)`; expiry is enforced even before this
  cleanup. The audit digest remains as a no-reuse tombstone. There is no seller
  API key anywhere in the fixture.
- The first authenticated native installation for the entitled buyer that
  presents the correct unexpired code binds the entitlement to that exact
  installation. SQLite commits the binding and consumes the scoped connector
  credential together, before returning the one-time native receipt. Browser
  and wrong-buyer contexts cannot read the credential or consume a code.
  Replay, including after reopening the ledger, cannot reissue it or transfer
  the entitlement to another installation.
- The UI consumes the redacted `getStatus(buyerHandle, id)` projection, not
  `activate(nativeHandle, {id, code})`'s connector receipt. Activation values
  are `unactivated`, `expired`, or `device_bound`; tunnel observations are
  `not_checked`, `online`, or `offline`; MCP observations are `not_tested`,
  `passed`, or `failed`. Binding alone sets neither health signal. A current
  exact-endpoint probe in the same observed-online epoch is necessary before the
  synthetic MCP URL may be displayed. A tunnel offline/re-online transition
  clears readiness and rejects late probe results from the previous epoch.
  The trusted observer assigns counters when initiating observations, not
  when delivering results: `observationSeq` increases per entitlement and
  `probeSeq` increases per online epoch. The ledger persists their high-water
  marks and rejects older or same-sequence reports, including a delayed
  success after a newer negative result. These are synthetic ordering inputs,
  not live provider timestamps or a liveness guarantee.

## Using the fixture in local MVP acceptance

Create a private temporary `DatabaseSync` from `node:sqlite` and pass it to
`mockActivation({ db, actors })`. `actors` maps opaque in-process handles to
synthetic claims, for example `{role:"buyer", customer:"fixture-buyer"}` or
`{role:"native", customer:"fixture-buyer", device:<32 lowercase hex>}`.
The seller and health-observer handles use `seller` and `observer` roles.

The seller reserves `d-<32 lowercase hex>.connect.alink.invalid` with distinct
`fixture-*` asset references and a `MOCK_CONNECTOR_` + 64 hex credential. This
host carries the **reserved broker identifier**, not the as-yet-unbound customer's
local installation ID. After activation, the reserved broker ID is compatible
with N32/N36's required `binding.deviceId` and its exact
`https://<reserved-host>/mcp` resource. The acceptance runner may compose that
binding and the N37 loopback SDK fixture through a separate, synthetic consent
flow; the connector receipt must stay out of the UI. Initial fixture reports
use `reportTunnel(observer, {...matchingScope, outcome:"online", observationSeq:1})`
and, only with corresponding scope and evidence,
`reportMcp(observer, {...matchingScope, resource, outcome:"passed", observationEpoch:1, probeSeq:1})`.
Matching scope means entitlement ID, bound installation ID, reserved hostname
and exact tunnel reference.

Approval, successful read of the selected synthetic folder, denied read of a
different folder and denial of the same SDK client after revocation remain
separate acceptance steps. A mock provisioning observation is not evidence that
any genuine tunnel, cloud identity, consent, public client or installed device
worked. Nothing here performs billing, internet provisioning, customer account
sign-in, or BYO setup. One-time delivery deliberately does not recover an
interrupted post-commit response; seller rotation or a bounded same-device
receipt retry would be separate design work. Synthetic pre-delivery values are
stored in temporary SQLite only; production key management and secure deletion
are not modeled.
