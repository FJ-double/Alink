# N33 Windows owned-Job proof (experimental, not wired)

Audited Alink baseline `8c0a77cb108d90357dcaf429cba3d0c188b419aa`. The production connector declares an injected `startOwned` and the resolution contract for `closed`; this experiment is not imported by the controller or any installer. The older general Windows Job wrapper's post-launch PID assignment is not used to launch this fixture.

The C# 5 fixture creates two distinct unnamed, non-inheritable Jobs with `KILL_ON_JOB_CLOSE` and no breakaway flags. `CreateProcessW` attaches each new suspended fixture root to its own private Job via `PROC_THREAD_ATTRIBUTE_JOB_LIST`, confirms membership and accounting through the directly returned handle, and only then resumes its main thread. Each root starts one synthetic grandchild. Its original kernel creation time and private Job membership must match the observed handle; there is no name-based or arbitrary PID signaling.

For ordinary shutdown, `TerminateJobObject` is a request acknowledgment, not closure proof. `ConfirmClosed` requires the private Job's active count to reach zero AND both observed fixture-process handles to signal, so a timed-out poll cannot report success. Process names are diagnostic for this test: Windows added two owned `conhost.exe` companions, and the test requires all owned members, not just the two fixture images, to disappear. If the Job assignment or pre-resume verification fails, the directly returned still-suspended fixture handle is used for cleanup, with no fallback launch or PID lookup.

## Reproduce (disposable Windows x64 only)

Open 64-bit PowerShell. Copy the source into a fresh isolated directory before compiling; the executable writes its fixture markers beside itself. No network, real connector, package manager, privilege elevation, or service installation is required.

```powershell
$lab = Join-Path $env:TEMP ('alink-n33-owned-job-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($lab)
Copy-Item -LiteralPath .\experiments\n33-windows-owned-job\owned-job-fixture.cs -Destination $lab
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe = Join-Path $lab 'owned-job-fixture.exe'
& $csc /nologo /target:exe /platform:x64 /optimize+ ('/out:' + $exe) (Join-Path $lab 'owned-job-fixture.cs')
if ($LASTEXITCODE -ne 0) { throw 'Fixture compile failed' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'Fixture proof failed' }
```

## Actual isolated HP proof

Windows 10 build 19045 AMD64, supervisor already in an enclosing Job. Each of the two private Jobs had one fixture root, one fixture grandchild and two owned console helpers. Root A exited with its explicit normal fixture code first; A still had active count 2 and closure was properly denied. Stopping A then returned active count 0 and grandchild exit code 73 while B's complete four-member identity set remained unchanged. Stopping B returned count 0 and both its root and grandchild exit codes 73.

`owned-job-fixture.cs` SHA-256: `d8966d489c5f5d514ee498a3c69b4d9c5fb894d03a439f2ba878be16e84e577e`.

Not proven by this fixture: arbitrary Windows architectures, Job policies that reject nesting, handling an abruptly dead supervisor outside this test, or an actual cloudflared tunnel/process behavior. The optional hash-pinned cloudflared version-only probe is separate from any process-tree evidence. No production integration, release, public hostname, DNS, account access or credentials.

Microsoft: [process creation job-list attribute](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute), [nested Job accounting](https://learn.microsoft.com/windows/win32/procthread/nested-jobs), [Job lifetime and breakaway](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects).
