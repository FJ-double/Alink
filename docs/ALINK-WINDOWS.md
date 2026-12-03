# Alink offline Windows x64 development candidate

## Windows Setup preview

The standard Windows build also produces `AlinkSetup.exe`, a per-user offline installer that contains the same ZIP. In an approved internal test environment, double-click it and choose **Install Alink**. It installs without an administrator account, Node, pnpm, or internet access. It opens the local WebUI in your default browser; an installed copy can be opened again using **Alink.exe** in its installation folder. Local-only is the default. Setup does not add an automatic sign-in startup entry or expose a public address.

The current Setup prototype is **unsigned** and not for public distribution. Do not disable or bypass Windows protections if they block it. For testing use an approved development environment. The underlying ZIP and its scripts are retained for developer diagnostics.

## Advanced offline ZIP

Extract the entire ZIP, then open 64-bit PowerShell in the extracted directory.

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\alink-install-windows.ps1 -AutoStart -Start
```

The installer does not download Node.js, npm packages or Agent CLIs. It installs into `%LOCALAPPDATA%\Alink\app`, initializes the independent `%USERPROFILE%\.alink` data directory, and optionally creates a current-user Startup shortcut. No administrator rights or system-wide service registration are required. The shortcut starts Alink at user logon, not before logon.

Use `-Runtime go` with a hybrid package to select the Go host for `-Start` and the Startup shortcut. The installed CLI manages shutdown for either runtime.

Get the administrator token from the installed directory:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "$env:LOCALAPPDATA\Alink\app\alink.ps1" owner-token
```

Open http://127.0.0.1:7687. Configure roots, tools and Agents, then apply settings with a safe restart. Create a separate MCP token. Do not expose the administration listener to the internet.

To stop the entire Alink host, run the same installed CLI with `shutdown`. Active work blocks shutdown.

To uninstall:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "$env:LOCALAPPDATA\Alink\app\alink-uninstall-windows.ps1"
```

The uninstaller refuses removal while an installed runtime is still running and cannot safely shut down. The independent data directory is preserved. An existing installation directory is never overwritten by this installer.

This is a development candidate. Codex, Claude, Pi and OpenCode are the currently included Agent drivers. Codex and Pi completed real model calls on macOS. OpenCode protocol and model preflight tests pass, but actual inference on the tested configured service timed out; Claude real-model validation remains incomplete. No model accounts, credentials or Agent SDKs are bundled. Shell and Agent permission are not an operating-system sandbox. Use only trusted clients, keep the management listener local, and review THIRD_PARTY_NOTICES.md before redistribution.
