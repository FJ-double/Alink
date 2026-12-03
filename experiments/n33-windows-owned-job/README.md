# N33–N35 Windows owned-Job proof (experimental, not wired)

Audited Alink baseline `8c0a77cb108d90357dcaf429cba3d0c188b419aa`. The production connector declares an injected `startOwned` and the resolution contract for `closed`; this experiment is not imported by the controller or any installer. The older general Windows Job wrapper's post-launch PID assignment is not used to launch this fixture.

The C# 5 fixture creates two distinct unnamed, non-inheritable Jobs with `KILL_ON_JOB_CLOSE` and no breakaway flags. `CreateProcessW` attaches each new suspended fixture root to its own private Job via `PROC_THREAD_ATTRIBUTE_JOB_LIST`, confirms membership and accounting through the directly returned handle, and only then resumes its main thread. Each root starts one synthetic grandchild. Its original kernel creation time and private Job membership must match the observed handle; there is no name-based or arbitrary PID signaling.

For ordinary shutdown, `TerminateJobObject` is a request acknowledgment, not closure proof. `ConfirmClosed` requires the private Job's active count to reach zero AND both observed fixture-process handles to signal, so a timed-out poll cannot report success. Process names are diagnostic for this test: Windows added two owned `conhost.exe` companions, and the test requires all owned members, not just the two fixture images, to disappear. If the Job assignment or pre-resume verification fails, the directly returned still-suspended fixture handle is used for cleanup, with no fallback launch or PID lookup.

## Reproduce (disposable Windows x64 only)

Open 64-bit PowerShell. Copy the source into a fresh isolated directory before compiling; the executable writes its fixture markers beside itself. No network, real connector, package manager, privilege elevation, or service installation is required.

```powershell
$lab = Join-Path $env:TEMP ('alink-n33-owned-job-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($lab)
Copy-Item -LiteralPath .\experiments\n33-windows-owned-job\owned-job-fixture.cs -Destination $lab
Copy-Item -LiteralPath .\experiments\n33-windows-owned-job\n35-windows-offline-recipe.cs -Destination $lab
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe = Join-Path $lab 'owned-job-fixture.exe'
& $csc /nologo /target:exe /langversion:5 /platform:x64 /optimize+ ('/out:' + $exe) (Join-Path $lab 'owned-job-fixture.cs') (Join-Path $lab 'n35-windows-offline-recipe.cs')
if ($LASTEXITCODE -ne 0) { throw 'Fixture compile failed' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'Fixture proof failed' }
```

## Actual isolated HP proof

Windows 10 build 19045 AMD64, supervisor already in an enclosing Job. Each of the two private Jobs had one fixture root, one fixture grandchild and two owned console helpers. Root A exited with its explicit normal fixture code first; A still had active count 2 and closure was properly denied. Stopping A then returned active count 0 and grandchild exit code 73 while B's complete four-member identity set remained unchanged. Stopping B returned count 0 and both its root and grandchild exit codes 73.

The original N33-only `owned-job-fixture.cs` SHA-256 was `d8966d489c5f5d514ee498a3c69b4d9c5fb894d03a439f2ba878be16e84e577e`.

Not proven by this fixture: arbitrary Windows architectures, Job policies that reject nesting, arbitrary supervisor lifecycles beyond the N34 crash fixture below, or an actual cloudflared tunnel/process behavior. The optional hash-pinned cloudflared version-only probe is separate from any process-tree evidence. No production integration, release, public hostname, DNS, account access or credentials.

Microsoft: [process creation job-list attribute](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute), [nested Job accounting](https://learn.microsoft.com/windows/win32/procthread/nested-jobs), [Job lifetime and breakaway](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects).

## N34: unexpected supervisor termination

Follow-up baseline: 61872228e87ca99cdd5343b9b39e761b4abb28e1. The new fixture entry point does not call the ordinary stop routine.

1. Force termination of a disposable supervisor after private Job membership is verified, but while its exact fixture root is still suspended. The report is BOUND, never READY. Confirm the root wait handle signals and no child code wrote any marker.
2. Start two independent supervisors, each with a private Job. A supervisor publishes READY only after the root and synthetic grandchild are running, and after taking a stable snapshot of the private Job's complete member count and identities.
3. From the directly launched supervisor handle, the observer duplicates only restricted query/synchronize **process** handles, with no inherited handle and no Job handle. Recheck each handle's kernel PID and creation time, and reject overlaps. Force termination of only the exact target supervisor process, then require its deliberate fixture exit code and all target member handles to signal inside one five-second budget.
4. Verify that the peer supervisor and every previously observed member are still alive. Then terminate only that known peer supervisor and prove its members also closed.

The crash process never explicitly stops the Job. Windows closes the last Job handle during supervisor termination; the still-open individual process handles let the observer wait without keeping the Job open. No member is terminated individually in this case.

Run this from the same fresh disposable lab built above (original smoke and crash mode use different subdirectories):

```powershell
& $exe --crash-test
if ($LASTEXITCODE -ne 0) { throw 'Supervisor crash proof failed' }
# Only after both fixture runs have exited, remove this exact unique disposable lab.
# Remove-Item -LiteralPath $lab -Recurse -Force # Only when done with all desired lab gates.
```

**HP Windows 10 19045 AMD64:** Built with the built-in x64 C# compiler, using the exact SHA-256 27aa5d3217536bca199212069c9e3e4134a1c1b5faf1fa019887993d533e7b3f. The fixture inherited an outer Job. On this run the pre-resume root closed in 3 ms; all four running target members (root, grandchild, two console helpers) closed in 5 ms. All four peer members and their supervisor remained alive, then closed during that supervisor's own crash test in 6 ms. The N33 ordinary-stop fixture also passed. The outer native command exited 0 and removed the complete lab. Timing and descendant exit status are observations, not portable guarantees.

This establishes Windows behavior for the observed owned, non-breakaway synthetic tree on that host only. This is not an Alink runtime adapter, doesn't test the termination of Alink's actual parent while the supervisor stays alive, doesn't cover externally brokered Windows processes or Job configurations incompatible with nesting, and doesn't run cloudflared. A future adapter should fail closed on rejected attachment/verification, keep the Job handle single-owner and non-inheritable, and not interpret supervisor exit by itself as confirmed connector cleanup.

See Microsoft's [Job lifetime / inheritance](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) and [restricted handle duplication](https://learn.microsoft.com/en-us/windows/win32/api/handleapi/nf-handleapi-duplicatehandle) contracts.

## N35: fixed offline Windows recipe and controller exercise

Exact starting point was 36a70349a489852b6f7e6c6f104045e228a578f4. The controller under src/alink-public-connector.ts is unchanged.

- **Inert controller path:** Node starts the lab C# helper with one fixed fixture mode and an explicit environment. The synthetic lease never supplies a process path, argument, token, or environment entry. The helper owns a private non-inheritable Job. Its running fixture binds root and grandchild before emitting READY. STOP is restricted to the exact helper pipe; EOF detects the loss of that control pipe. STOP-ACCEPTED is only a request receipt. CLOSED requires private Job active count zero plus signaled exact wait handles, followed by successful helper exit. Missing proof does not release the controller's ownership. These tests do not run a model or a tunnel.
- **Official version-only path:** The native helper will only accept a fixed basename beside itself, on a local fixed drive, with no reparse handles on the inspected path. The release is cloudflared v2026.11.2 x64, exactly 55,470,800 bytes, SHA-256 555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113. Hash verification uses the held file handle and retains that lock through process creation. The only process argv after that is --version. The child receives an isolated environment and an allow-list of just empty stdin and dedicated output handles through STARTUPINFOEX. Unknown extra argv and a bad asset fail before spawn. Success requires version output, root exit 0, and the same private Job close proof. No download, broker access, shell, credentials or tunnel startup is performed by the helper.

On a fresh local lab, compile both C# files as above and exercise the exact checked-out controller with Node 24:

```powershell
$env:ALINK_N35_HELPER = $exe
node --experimental-transform-types --test '.\experiments\n33-windows-owned-job\n35-windows.test.mjs'
if ($LASTEXITCODE -ne 0) { throw 'N35 Windows experiment failed' }
Remove-Item Env:ALINK_N35_HELPER
```

Run the four tests before supplying the official asset. Negative tests insist on a fresh lab without an existing cloudflared file, and the inert version verification uses a distinct command/marker. If the verified [official Windows AMD64 release asset](https://github.com/cloudflare/cloudflared/releases/tag/2026.11.2) is already available from the packaging job, place the unchanged bytes in *this isolated lab only* as cloudflared-windows-amd64.exe and run the following from a fresh lab (or defer):

```powershell
& $exe --offline-version
if ($LASTEXITCODE -ne 0) { throw 'Pinned official version proof failed' }
```

**Actual HP Windows x64:** Node v24.20.0 and the built-in C# compiler ran 4/4 tests; both older standalone Job regressions also passed, including the nested Job case. Both coupled controller generations saw READY, STOP-ACCEPTED and positive CLOSED. Pipe EOF cleanly stopped its own fixture, the inert version isolated environment/stdin and output, and both invalid size and valid-size/wrong digest were rejected before spawning. Temporary files were removed. The official executable itself was not available on HP and was **not run**. Using only --version isn't an OS-wide network sandbox, and this prototype does not claim Windows ARM64, signer/package readiness, a production helper trust policy, external network, Cloudflare Tunnel, OAuth, or ChatGPT linkage.
