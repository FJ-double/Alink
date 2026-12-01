# Changelog

## 0.1.1-dev.2

- Read the installed version from matching package and build metadata when the original `0.1.0-dev.1` installer omitted it from the receipt.

## 0.1.1-dev.1

- Limit development candidates to Windows x64 and macOS ARM64.
- Require exact macOS terminal execution identity. Recover a command before dispatch when the ledger proves that it never started, and retain claims when cancellation or termination cannot be verified.
- Recover macOS Agent workspace claims only against an exact execution and a verified later boot on the same machine. Preserve uncertain turn outcomes for reconciliation.
- Restore the macOS MCP listener after an Agent daemon crash. The daemon lease comes from SQLite, so an unrelated process reusing the old PID cannot block recovery.
- Settle macOS Agent work that can be proven to have stopped before dispatch, while preserving the claims for dispatched work with unknown outcomes.
- Record the package manifest version in new installation receipts and verify that the candidate metadata identifies the expected platform.
- Show local MCP and management listener addresses, the running version, uptime, and detected Agent executable paths to the local owner.
- Check published Alink releases for a newer package matching the current platform. Preview releases require explicit opt-in.
- Apply a confirmed release from a separate Alink package. Verify the downloaded asset against its published SHA-256 before extraction and switch only while the target is idle.
- Prepare an update while Alink is idle by checking the candidate's migration plan and saving a consistent SQLite backup for rollback.
- Recover an interrupted installation directory switch from a separate Alink package, even if the original app path is missing.
- Rehearse SQLite migrations on a copy and restore the original database if an installation switch with a migration fails before service admission.
- Reject in-place updates while the original preview host is still listening. Preserve database changes made after the previous app was restored, even if the recovery record remains.
- On macOS, refuse uninstall while a manually started host is running or an unresolved task still holds a claim.
- Match Codex receipts to the exact active turn and record confirmed interruptions as cancellations.
- Distinguish disconnected OpenCode providers from missing model catalog entries before inference. Report confirmed Pi cancellations with the provider cancellation code.
- Recheck the confirmed installed version before staging and again under the idle lock before switching the installation.
- Persist the macOS installation directory switch before writing the migrated database. Keep recovery pending when the previous installation and live migration history disagree.
- Show the recovery state of an exact macOS command claim when its client looks up a lost response by request key.
- Record source archive provenance explicitly and reject build provenance from an unrelated parent Git repository.
- Run Windows Claude Code `.cmd` and `.bat` launchers with the existing wrapper-aware subprocess launcher and terminate the wrapper's child tree on cancellation.

macOS uses process groups for command execution. Descendants can leave those groups, so foreground completion covers the root and original group.

## 0.1.0-dev.1

- First public preview of the independent Alink MCP and local Agent runtime, with a Windows x64 offline installer and a Node-required macOS ARM64 archive.
