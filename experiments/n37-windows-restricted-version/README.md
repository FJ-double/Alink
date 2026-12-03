# N37 Windows restricted pinned-version experiment

Baseline: Alink 2f7f75d0ec8dcc5e70dc8ebed62e804111fce0a3. New isolated experiment only. The runner compiles with the two unchanged N35 native fixture sources. It changes no Alink settings, runtime imports, installer, services, or CI, and does not use credentials, network sockets, a tunnel, or a production binary.

## What this proves

- The runner compiles the deliberately inert child, and bakes the build's byte length and SHA-256 into the test harness. The harness accepts only the fixed child basename in its fresh local lab and two internally selected literal recipes. The verified file handle remains open without write or delete sharing through creation; the tests verify that both a write-open and rename are denied. Wrong length and same-size wrong bytes are rejected before profile creation or any process launch.
- The Windows call creates the child suspended, atomically in its own unnamed kill-on-last-close Job and with a uniquely named zero-capability AppContainer. It then verifies actual Job membership, primary/AppContainer token class, exact profile SID and actual zero-capability count before enabling the child to run.
- The inert version route checks exact stdout, root exit 0 and Job active count zero. The inert held version verifies the marker while the exact root is live, then requests stop on its owned Job only and checks both the exact root wait handle and Job active count zero. Child stdin is an empty private file; only exact stdio handles are inherited, not the Job or any other handles. The only ACL additions are read/execute for the exact temporary profile on its disposable case directory and child file.
- Fault injection tests do not change OS permissions. A wrong SID or nonzero count is injected only at the verification comparison; the actual OS token is still verified zero-capability. The exact suspended process is then stopped without resuming and no marker appears. Simulated unavailable profile API and unavailable security attribute never attempt a process launch. The unsupported case stays unsupported; there is no non-AppContainer fallback. Real native API failure follows the same fail-closed branch.
- The normal command removes the temporary profile and case scratch for its own generated names; the outer runner also removes its temporary build files. It does not address cleanup after abrupt death of the supervisor, which might leave a profile needing separate owner-verified reconciliation.

## Reproduce

Use a 64-bit Windows PowerShell from the exact review checkout. The script builds with the local .NET Framework compiler, and requires no downloads, privilege elevation, or system policy change:

```powershell
& '.\experiments\n37-windows-restricted-version\run-experiment.ps1'
```

HP Windows 10 19045 AMD64: two positive cases, six internal failures and two rejected CLI routes met their assertions. The freshly built inert child in this run was 3,584 bytes with SHA-256 79550ec59573a3c17ce5483ca29bb8cde65c6536b3cef2ed55ec34afd65cb02f; the receipt will vary by compiler build. The two positive cases resumed only after real native token proof; neither mismatch case resumed; all launched Jobs closed. The disposable profiles, build directories and source transfer were removed.

## The actual official executable remains blocked

Even --offline-version exits before any profile, asset lookup or process launch. N35's documented Windows x64 pin for cloudflared v2026.11.2 remains 55,470,800 bytes and SHA-256 555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113. N36 showed paired local TCP isolation only. N37 does not use that as a universal egress guard, and it does not execute the official file even if present. Meaningful follow-up requires separately approved stronger end-to-end isolation, not just passing this synthetic run. No tunnel mode, external endpoint or caller-configurable argv is offered.
