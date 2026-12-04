# Synthetic device entitlement to connector witness

This experiment exercises the real source controller through a synthetic
authenticated transport and a fake owned child. It starts no processes,
opens no sockets, and has no application entry point, admin route or UI.
Run from the exact source checkout with Node 24:

    node --experimental-transform-types --test experiments/n38-device-connector/coordinator.test.mjs

The verified-handle map in the test stands in for a device-bound transport;
the coordinator verifies fixture scope and lease semantics, not signatures
or buyer identity. Its .invalid host and FIXTURE token cannot serve as a
production protocol. The one-time binding code and its expiry are outside
this module and must not be reused as a connector lease. Monotonic generation
and high-water time are in-memory for this one coordinator, not a durable
anti-replay guarantee across restart. A thrown spawn callback is ambiguous:
the fixture disables permanently and never asserts that a child is gone.
A real adapter must durably retain ownership before a launch can occur and
supply explicit proof of closure or explicit proof of no child.
No native ownership, account activation, Cloudflare provisioning, OAuth/MCP
readiness, or restart revocation is proven by this witness.
