# N36 isolated enrollment and Windows local denial

No production route, helper, server, endpoint or user setting is changed.
These fixtures run only on the review branch.

- [Mock broker enrollment](../experiments/n36-broker-enrollment/README.md)
  uses synthetic actors and two temporary local SQLite stores. It checks
  comparison-code binding, a single redemption and replay across reopen,
  plus native-scope approval and revocation. This is not distributed
  durability, real broker authentication, OAuth, or an external request.
- [Windows AppContainer witness](../experiments/n36-windows-appcontainer-denial/README.md)
  runs one inert executable against a single temporary IPv4 loopback listener.
  It requires the exact fresh zero-capability token, two ordinary control
  echoes, a native denial/transport-timeout result without a restricted
  connection, confirmed Job closure and removal of the disposable profile.
  Review CI compiles the same standalone fixture. An unsupported/rejecting
  host leaves the witness unproven and fails the step; there is no fallback,
  firewall edit, or machine-wide exemption. This does not prove all egress
  or IPC denial, profile reconciliation after a crash, or containment of the
  real Windows cloudflared binary.
- The previous Mac recipe still requires a real, non-skipped deny-network
  witness before its hash-pinned packaged binary can run in fixed version
  mode. The previous N35 official Windows recipe is still explicitly not
  executed. On N36 the ordinary Windows Setup package smoke keeps
  installer, source/metadata and installed pinned-asset SHA-256 verification,
  but does not launch the installed cloudflared or claim a version result.
  No public service, tunnel, authorization or external client test is
  introduced by N36.
