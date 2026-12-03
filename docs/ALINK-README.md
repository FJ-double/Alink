# Alink

Alink is a lightweight local MCP and Agent execution platform derived from TaskQuay and DevSpace. This is a development candidate, not a stable release.

## Development candidates

Alink development candidates support Windows x64 and macOS arm64. The Windows x64 offline installer includes Node.js and production dependencies. The macOS arm64 archive requires Node.js 22.19 through 26 and pnpm 11.25.0 and includes a user installer with optional LaunchAgent registration. Install the local Agent CLI you intend to use. Alink includes drivers for Codex, Claude, Pi and OpenCode.

On macOS extract the archive and run `node install-macos.mjs install`. This installs into `~/Library/Application Support/Alink/app`, uses the installed Node and pnpm, and initializes `~/.alink`. From that installed directory run `node install-macos.mjs enable-autostart` to start at user login, `owner-token` to retrieve the local owner token, or `uninstall` to stop safely, remove the LaunchAgent and application while retaining the data. Use `--destination` and `--data` on install for an isolated test instance. No sudo is needed. Existing installation directories are never overwritten.

For manual use of the Windows or macOS Node-required archive, install Node.js 22.19 through 26 and pnpm 11.25.0, then install production dependencies with `pnpm install --prod --frozen-lockfile` from the extracted package. Run:

```powershell
node bin/alink.js init
node bin/alink.js owner-token
node bin/alink.js serve
```

Open http://127.0.0.1:7687 and use the owner token locally. Do not send or publish that token. Configure authorized directories and individual permissions, enabled tools and Agents, then save and safely restart from the management page. Create a separate scoped MCP Token for your client. Default MCP URL: http://127.0.0.1:7686/mcp.

Data lives under the user's `.alink` directory; `ALINK_HOME` can select a separate empty directory. The installation never imports the existing TaskQuay configuration. New installations authorize no directories and disable Agents. Shell and Agent permissions are entry permissions, not OS-level sandboxes. A remote client with shell or Agent access may be able to access anything its local OS account can access. Keep the management listener local; expose the MCP endpoint only through an appropriately secured connection.

For the local Node runtime, use the WebUI’s folder apply action to make directory changes active for new MCP and Agent requests without restarting the listener or the Agent daemon. If a change grants existing clients more directory access, review that effect before confirming. Removing or narrowing active access is blocked while work may still use it; the app does not kill tasks. Shell and Agent processes are not filesystem sandboxes.

Other settings are staged until a safe restart. Optional Go/hybrid and stopped services do not hot-apply changes. Active jobs block shutdown or restart; do not force-kill the runtime to apply settings. Provider-observed Token usage is available where supported, otherwise unknown.

Codex uses the installed CLI's app-server protocol, including native thread identity, exact turn control and observed usage. It does not register Desktop projects or require a bundled Codex binary. Set `CODEX_COMMAND` if the executable is not on PATH. The installed CLI must support app-server; actual model access depends on its configured authentication and provider.

Pi uses the installed CLI's JSONL RPC protocol. On macOS, Pi 1.5.0 has passed live cloud inference, session continuation and active-turn cancellation. Set the provider environment variable `PI_COMMAND` to an executable or Windows CLI wrapper if Pi is not on PATH. Alink keeps separate Pi session files under its state directory, disables project extensions, MCP, skills and context discovery, and restricts built-in tools according to the configured write mode. Active-turn cancellation uses the exact RPC child. No Pi SDK is bundled.

OpenCode uses the installed CLI via a loopback HTTP server with a random port and password. OpenCode 1.19.5 has passed authentication and effective read-only permission checks, as well as live cloud inference, session continuation and active-turn cancellation on macOS. Set `OPENCODE_COMMAND` in the provider environment if needed. Session data is isolated under Alink's state directory. Configure provider credentials through environment variables or OpenCode provider configuration.

OpenCode checks the requested model or configured default against its connected provider catalog before creating a session. Set up the provider in OpenCode, then select a listed `provider/model`. For a custom provider, add the model to its OpenCode configuration if the gateway lists it but OpenCode does not.

Claude Code 2.1.302 has passed live cloud inference, session continuation across Windows Job Objects, and active-turn cancellation on Windows x64 using an existing cloud provider configuration.

Run `node bin/alink.js check-update` to look up a newer published build for the current platform. Use `--prerelease` to include preview releases.

From a separately extracted package, add `--destination ABSOLUTE_PATH` to check a specific installed copy. Set `ALINK_HOME` to that installation's data directory if it differs from the default.

To install an available update, save the output of `check-update --destination "ABSOLUTE_INSTALL_PATH"` to a JSON file and review the selected version. Shut down the installed Alink, then run the following from the separately extracted package.

```sh
node bin/alink.js apply-update --destination "ABSOLUTE_INSTALL_PATH" --confirm confirmed-update.json
```

Use `--prerelease` on both commands when opting into preview releases. In an extracted Windows offline package, use `.\runtime\node.exe .\app\bin\alink.js` as the command prefix. Alink rechecks the approved release, verifies the downloaded SHA-256 before extraction, and switches the installation only while it is idle. The result reports the preserved previous installation and any SQLite migration backup.

After shutting down Alink, run `node bin/alink.js prepare-update --build-info PATH` from the installed app. Use the selected candidate's `build-info.json`. The command checks the migration plan, saves a SQLite backup in the dedicated state directory, and reports whether returning to this binary would require restoring that backup.

If Alink reports an interrupted installation switch, open a separately extracted, trusted Alink package with its production dependencies installed. Set `ALINK_HOME` to the affected data directory if it differs from the default. From that separate package, run `node bin/alink.js recover-installation --destination "ABSOLUTE_INSTALL_PATH"`. In the extracted Windows offline package, use `.\runtime\node.exe .\app\bin\alink.js` in place of `node bin/alink.js`. Recovery checks the pending switch record and restores the previous app directory. If the interrupted update included a database migration, it restores that update's SQLite backup before putting the previous app back. Recovery applies only while the switch is pending, before the new service can accept work.

### Build a local hybrid candidate

Set `ALINK_BUILD_GO_HOST` to the absolute path of the Alink Go host built from a clean checkout for the target platform. Run `pnpm build:alink`. The builder records the Go source revision and toolchain in `build-info.json` and writes the candidate under `releases/hybrid`. Set `ALINK_BUILD_GO` when the Go executable is outside `PATH`. Use the same Go toolchain and local module cache as the host build so the archive can include the corresponding notices.

Set `ALINK_BUILD_MUTATION_WORKER=1` to include the bundled write and patch worker in a hybrid candidate. Use Go host revision `644a73f` or a later revision with bundled-worker support. The build uses the installed esbuild from the existing lockfile and includes an inventory of bundled JavaScript notices. Hybrid packages built without this setting use the split worker modules.

Set `ALINK_BUILD_WORKER_FILE=1` with a Go host that supports `print-worker-script` to start workers from a script file. The build copies the script from that host. At runtime the host uses the file when its bytes match the embedded script and otherwise starts the embedded script.

Set `ALINK_BUILD_AGENT_CACHE=1` with a Go host that supports `print-agent-cache-directory` to prepare a local Node compile cache for the Agent worker. Go installations prepare it at the final destination during initialization or upgrade. The cache occupies about 1 MB and is generated on the user's machine. The Go worker can start with an empty or unavailable cache.

Choose `--runtime go` in the macOS hybrid installer or `-Runtime go` in the Windows hybrid installer to use Go for login startup. A routine install uses Node. The selected runtime is kept in the installation receipt and preserved by updates. The installed CLI manages settings and shutdown. The Go host uses Node for on-demand workers.

## macOS process lifecycle

On macOS the command runner records the operation and native machine and boot identity before dispatch. Use the returned `execution_id` with `session_id` for polling, input and termination. A foreground completion covers the shell and its original process group. A descendant can leave that group. Cancellation, signal exit, lingering processes or pipes, and unverified settlement retain the claim. If the command reply is lost, use `terminal_sessions` with `action: "status"`, the original directory and `request_key`. The `recovery` field shows whether the claim is still active or quarantined. `recover_tasks` can settle a claim before dispatch or after a different kernel boot on the same machine. A dispatched command without sufficient termination evidence remains quarantined during the same boot.

On macOS the Agent daemon normally uses a Unix-domain socket under its state directory. For long state paths it uses a deterministic short socket inside a private current-user-owned directory under `/tmp`. The lock, database and authentication secret stay in the configured state directory. An unsafe socket directory is rejected, not repaired by changing another user's permissions.

macOS Agent claims record the linked execution and native boot identity. An interrupted Agent with an unconfirmed outcome keeps its lock during the same boot. `recover_tasks` shows the claim in the original authorized Agent workspace. A verified later boot on the same machine can release the workspace while keeping the interrupted turn marked for reconciliation.

Alink uses an exclusive operating-system-backed lease for the macOS Agent daemon. After a daemon crash, Alink can restart the MCP listener and allow recovery queries while uncertain tasks continue to hold their workspace claims.

Restart cancels Agent work that the queue and execution ledger prove never entered dispatch. The cancelled request and its zero-inference receipt remain available for inspection.

## License

MIT. See LICENSE, NOTICE and THIRD_PARTY_NOTICES.md. Original copyright and attribution are retained.
