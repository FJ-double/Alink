# N32 isolated device binding and consent

This source-only experiment adds a device-bound local authorization database to the
N31 synthetic loopback MCP gateway. It is not imported by the production CLI or server.
It does not start a tunnel, claim an account, or expose a folder on the network.
All example hosts end in `.invalid`; the tests create and clean temporary directories.

A trusted native caller owns a protected SQLite database, an authenticated broker
enrollment and a private device proof. Only the device ID, proof digest and exact
resource are enrolled. Enrolling the same binding is idempotent; a different binding
cannot take over, and disabled bindings cannot be re-enrolled in place. The proof
itself is **not** stored here. Secure OS storage/provisioning of that proof and DB
permissions remain prerequisites for a real adapter. No restore/rollback resistance
is asserted against someone who can replace the private database.

The local owner approves an exact set of (authenticated client, resource, folder
ID, canonical local directory identity, operation) entries. Approval is one
transaction; failed scopes do not leave partial grants. Only read, list_directory
and search are representable. A grant ID is **not a credential**. Each request
checks the current binding and grant; each tool authorization checks the exact
operation and locally registered root. Remapping a UI label or replacing a root
with a different observed directory identity does not broaden an existing grant.
The demo only opens a fixed synthetic file: this root check is **not** a general
filesystem sandbox. Before a real file API is wired, apply the existing path and
handle containment policy to each open (including child paths and concurrent moves).

The wired test enrolls/approves after local consent, reads over actual loopback MCP,
and receives a controlled 403 with no read while the database is closed. It then
reopens the local DB and reads again using the same SDK client. A second DB handle
revokes while the UI still shows the old approval: the next request gets 403 with
no additional file read. Disabling a device invalidates all its grants across DB
reopens. This is not proof of real OAuth, broker authentication, OS keychain,
real cloud access or native Windows/macOS execution.

From repo root, with project dependencies installed:

    node --import tsx --test experiments/n32-device-consent/store.test.mjs experiments/n31-wired-fixture/loopback-mcp.test.mjs
