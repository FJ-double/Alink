# Alink

Alink is a lightweight local MCP and Agent execution platform derived from TaskQuay and DevSpace. This is a development candidate, not a stable release.

## Development candidates

Requires Node.js 22.19 through 26 and the installed local Agent CLI you intend to use. Windows x64 supports a separate offline installer. The macOS arm64 Node-required archive includes a user installer and optional LaunchAgent registration, not an offline installer or production-ready release. Linux remains unvalidated. The runtime has Codex, Claude, Pi and OpenCode CLI drivers; other provider entries are not working adapters in this candidate.

On macOS extract the archive and run `node install-macos.mjs install`. This installs into `~/Library/Application Support/Alink/app`, uses the installed Node and pnpm, and initializes `~/.alink`. From that installed directory run `node install-macos.mjs enable-autostart` to start at user login, `owner-token` to retrieve the local owner token, or `uninstall` to stop safely, remove the LaunchAgent and application while retaining the data. Use `--destination` and `--data` on install for an isolated test instance. No sudo is needed. Existing installation directories are never overwritten.

Install production dependencies with `pnpm install --prod --frozen-lockfile` from the extracted package, then run:

```powershell
node bin/alink.js init
node bin/alink.js owner-token
node bin/alink.js serve
```

Open http://127.0.0.1:7687 and use the owner token locally. Do not send or publish that token. Configure authorized directories and individual permissions, enabled tools and Agents, then save and safely restart from the management page. Create a separate scoped MCP Token for your client. Default MCP URL: http://127.0.0.1:7686/mcp.

Data lives under the user's `.alink` directory; `ALINK_HOME` can select a separate empty directory. The installation never imports the existing TaskQuay configuration. New installations authorize no directories and disable Agents. Shell and Agent permissions are entry permissions, not OS-level sandboxes. A remote client with shell or Agent access may be able to access anything its local OS account can access. Keep the management listener local; expose the MCP endpoint only through an appropriately secured connection.

Configuration changes are staged until a safe restart. Active jobs block shutdown or restart; do not force-kill the runtime to apply settings. Provider-observed Token usage is available where supported, otherwise unknown.

Codex uses the installed CLI's app-server protocol, including native thread identity, exact turn control and observed usage. It does not register Desktop projects or require a bundled Codex binary. Set `CODEX_COMMAND` if the executable is not on PATH. The installed CLI must support app-server; actual model access depends on its configured authentication and provider.

Pi uses the installed CLI's JSONL RPC protocol (startup and a real model turn checked against Pi 1.5.0 on macOS). Set the provider environment variable `PI_COMMAND` to an executable or Windows CLI wrapper if Pi is not on PATH. Alink keeps separate Pi session files under its state directory, disables project extensions, MCP, skills and context discovery, and restricts built-in tools according to the configured write mode. Active-turn cancellation uses the exact RPC child. No Pi SDK is bundled.

OpenCode uses the installed CLI via a loopback HTTP server with a random port and password (API handshake and effective read-only permissions checked against OpenCode 1.19.5). Set `OPENCODE_COMMAND` in the provider environment if needed. Session data is isolated under Alink's state directory. Existing OpenCode data-directory login credentials are not copied; configure provider credentials explicitly through environment variables or an appropriate provider configuration. No OpenCode SDK is bundled. Live model inference and active-turn cancellation remain unvalidated.

OpenCode checks the requested model (or configured default) against its connected provider catalog before creating a session or submitting inference. If unavailable, configure a connected `provider/model` explicitly; Alink never silently substitutes a different provider. A connected model may still fail at the upstream service.

## POSIX validation boundary

On macOS/Linux the command runner uses native shells and detached process groups. It records the exact command operation and native machine/boot identity before dispatch. If the shell exits while its group is still present or unverified, its claim remains held. `recover_tasks` may reconcile a recorded command only after a different kernel boot is proven on the same machine. Same-boot crash recovery, escaped descendants and Agent process containment do not have Windows Job Object guarantees. Do not treat this source-validation mode as a production-ready replacement for the Windows candidate.

On macOS/Linux the Agent daemon normally uses a Unix-domain socket under its state directory. For long state paths it uses a deterministic short socket inside a private current-user-owned directory under `/tmp`. The lock, database and authentication secret stay in the configured state directory. An unsafe socket directory is rejected, not repaired by changing another user's permissions.

## License

MIT. See LICENSE, NOTICE and THIRD_PARTY_NOTICES.md. Original copyright and attribution are retained.

## Continuous integration

The reviewed CI configuration is provided as `scripts/alink-ci.yml`. It is an inactive template; a repository administrator with workflow permission must deliberately enable it. GitHub Actions has not been run for this preview.
