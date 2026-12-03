# N31 public connector packaging prototype

The Apple Silicon desktop ZIP and the standard Windows offline ZIP/Setup
prototype include the official cloudflared 2026.11.2 standalone binaries.
Node-required archives and optional hybrid backends do not get a connector.
The binaries and upstream license stay beside Alink's bundled runtime. No
cloudflared package installer or system-wide service is used.

At build time, the release asset size and GitHub release asset SHA-256
are pinned. Apple Silicon also verifies the extracted executable SHA-256;
the release notes list this inner hash under the archive name. Maintainers
may supply a previously obtained asset by setting ALINK_BUILD_CLOUDFLARED_ASSET.
It must pass the same checks. Native package smoke tests verify the
packaged binary's hash and invoke only --version.

The native module models an explicit connect/disconnect request, a private
authenticated device lease, replay/expiry checks and one owned child. The
UI-facing state cannot disclose credentials and does not claim the MCP
endpoint is reachable just because a process is running. A future OS-owned
adapter must isolate config and user directories, disable cloudflared
auto-update, keep the connector token in the private child environment
(not command arguments or logs), and prove child cleanup before allowing
another connection. The Alink lease lifetime does not imply that the
Cloudflare token itself expires.

This branch is an isolated prototype: it does not wire the broker, launch a
live connector, expose the terminal or admin panel, or change Cloudflare DNS
or tunnels. An actual public MCP path needs a separate loopback gateway,
explicit authorization for the deployment and independent HTTPS, OAuth and
client acceptance. Local-only use stays available.
