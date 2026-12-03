# N33 offline lifecycle experiments

N33 adds review-only native fixtures from the N32 baseline. No production
controller, installer, account, credential, real tunnel, DNS or public route
is changed. These tests use inert owned processes and synthetic state only.

## macOS Apple Silicon

After installing the existing frozen project dependencies, from the repo root:

```sh
node --import tsx --test experiments/n33-macos-connector-lifecycle/owned-process-group.test.mjs experiments/n33-macos-connector-lifecycle/controller.test.mjs
```

The expected inert result is six passing tests and one optional probe skipped.
The owned process group clears its known fixture descendants before closure
is reported; the tests check an unrelated peer, early/lost readiness, and
retention of the original controller claim across an unconfirmed stop. Loss of
owner IPC is an observed fixture case, not a general supervisor-crash warranty.
If `ALINK_N33_OFFLINE_CLOUDFLARED` points to the exact pinned official Darwin
binary on a native machine, the optional test checks its hash and runs only
`--version`. It is not needed in the inert job and does not validate a tunnel.

## Windows x64

See the [standalone fixture and reproduction](../experiments/n33-windows-owned-job/README.md).
The inert Job is proven empty only after job accounting and the known fixture
handles agree; root-only exit is insufficient and a separate Job is protected.
CI runs in a fresh runner temp directory with bounded startup/lifetime and waits
on its own top-level fixture handle.

Neither result demonstrates cleanup of a real connector, every hard-crash or
process-escape case, production wiring, or external MCP/HTTPS/OAuth readiness.
Those require separate design and approval before enabling public access.

## N34: an isolated supervisor crash

N34 extends the inert proof without enabling anything in the application.
On macOS run the additional hard-crash fixture after the ordinary tests:

```sh
node --import tsx --test experiments/n33-macos-connector-lifecycle/supervisor-crash.test.mjs
```

It kills only the exact disposable supervisor after an independent in-group
reaper has been armed. The observer checks that the owned group is absent
and an unrelated peer is still live. This is a single-supervisor fault with
a surviving reaper; it does not model every supervisor/reaper failure or a
descendant leaving its process group.

On Windows run the same compiled fixture again with `--crash-test`, as described
in the [Windows reproduction](../experiments/n33-windows-owned-job/README.md).
It covers a contained-before-resume root and a running owned subtree, with the
sibling Job still intact. Duplicated process wait handles witness exit without
keeping the crashed supervisor's Job handle alive. It does not test arbitrary
Job policies or escaping/unrelated processes.

These fixtures do not run cloudflared or change policy, DNS, credentials,
OAuth or public routes. Offline synthetic evidence does not qualify a live
connector for production.
