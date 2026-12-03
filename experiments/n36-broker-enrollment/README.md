# N36 isolated broker enrollment round-trip

From the repository root with dependencies installed:

    node --test experiments/n36-broker-enrollment/flow.test.mjs

This fixture is not imported by the installer or server. It starts neither a local
listener nor a tunnel. The harness provides synthetic pre-identified actors,
ownership and device proof. The two temporary SQLite files represent the mock
broker journal and native owner state; both are managed by the same test process.
The `.invalid` resource is a namespace placeholder, not a reachable endpoint.

1. The native fixture explicitly enrolls its private device binding via N32.
   A registered synthetic client requests a comparison code tied to one exact
   owner, installation, client and resource. The mock broker persists only its
   digest and grant phase; no local path, operations or native grant ID go there.
2. The local owner confirms that code and selects one known folder. The native
   grant and its record tying it to that exact challenge commit in one SQLite
   transaction. Only `read` is exercised; a client cannot select a native path.
   Reapproval cannot change the scope or implicitly install another device.
3. The matching client/device context redeems the comparison code once, only after
   matching local consent is committed and before the two-minute boundary. The
   broker transaction records spent state before returning a mock resource, and
   replay remains denied after closing and reopening both stores. Request
   authorization requires completed redemption and the live, exact native grant.
   A second local owner connection can revoke; the same previously initialized
   caller is denied on its next call. An unavailable store returns denial.
   The two-minute deadline is for challenge redemption, not a session lease.

The tests cover a failed local-approval link rolling back the native grant,
approval surviving a restart before redemption, redemption surviving another
restart, and revocation across independent connections and reopen. This does
not establish correctness under simultaneous separate hosts, disk snapshot
rollback, failure after a server commit but before receipt delivery, or a remote
filesystem read racing an authorization change. No real OAuth, browser login,
rate limiting, operating-system credential storage, provider provisioning or
hosted routing is implemented. A future remote design must replace supplied
fixture identities with authenticated channels and verify cross-service recovery;
these SQLite transactions do not provide a distributed transaction.
