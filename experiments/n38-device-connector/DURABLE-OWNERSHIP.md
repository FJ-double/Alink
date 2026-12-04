# Synthetic durable ownership witness

This experiment wraps only the V3 coordinator's injected verification/start
seam. It has no product wiring, process launcher or recovery endpoint.
Pass an explicitly established private fixture SQLite connection and an
independently supplied fixture ID. Bootstrap is a separate trusted test
operation and is never invoked by normal reopen. On an absent, foreign or
unreadable ledger, the adapter refuses. Journal mode and synchronous commit
are checked; full storage loss, replacement with a valid old database copy
and malicious overwrite are outside this local witness.

Each attempt claims a generation/owner inside a SQLite immediate transaction
before the injected adapter can start anything. Only the original in-memory
handle's affirmative close can release that exact reservation. An uncertain
or failed open/start/stop/close cannot manufacture ownership proof. Clock
rollback and revoke stick to the fixture, including after confirmed close.
A failed revoke throws without acknowledgement and immediately blocks the
current wrapper, even after storage recovers. After a failed, uncommitted idle
revoke, a restarted process cannot infer intent if no reservation was persisted.
An in-flight launch is not atomically canceled by cross-process revoke; the
fixture assumes a single authorized launch/revoke owner. No native identity or
tree cleanup, connector credentials, or public readiness is established here.

```sh
node --experimental-transform-types --test experiments/n38-device-connector/durable-ownership.test.mjs
```

Tests only use synthetic SQLite and fake handles. Two isolated local Node
test workers exercise contention and abrupt ledger-owner death without
starting a connector, issuing a signal, or accessing network/user state.
