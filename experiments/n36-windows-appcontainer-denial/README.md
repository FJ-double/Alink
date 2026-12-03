# N36 Windows zero-capability AppContainer witness (experiment only)

Baseline: 32be8ece618dc04d5a312b6dfd4f62b34e499416. This fixture is not loaded by Alink, the connector, an installer, or a CI job. It does not execute cloudflared.

## What is tested

- The exact same inert executable tries one TCP connection to a temporary listener bound only to 127.0.0.1. Two ordinary processes complete a nonce echo before and after the restricted case. The listener's socket and port are unchanged throughout. No external address or DNS lookup is involved.
- The restricted process is created suspended, already in an unnamed non-inheritable kill-on-close Job and with a uniquely named zero-capability AppContainer identity. Before resuming it, the parent verifies Job membership and reads the actual primary process token's AppContainer flag, exact SID and capability count. The two ordinary process tokens are also checked.
- A permitted pair of isolated stdio handles confirms that the restricted workload reached its connect call and reports the exact native result. No listener socket or other parent handle is inherited. The only extra permissions granted to the exact temporary AppContainer SID are read/execute on the disposable fixture directory and executable. No AppContainer write ACL is added. Existing Windows-granted AppContainer access is unchanged.
- Only native Windows 10013 (access denied) or 10060 (timeout) qualifies, and only if both ordinary controls succeed, the restricted connection never appears in the listener, and all private Jobs actually close. A harness timeout, 10061 (refused), unexpected exit, runtime startup failure, unavailable token proof, or unconfirmed cleanup is a test failure.
- Normal completion closes all known handles and the listener, deletes the newly created profile via its exact name, and removes the disposable lab. No firewall, loopback exemption, machine policy, account, service or existing file changes are made.

## Reproduce (native Windows x64)

Open 64-bit PowerShell from the checkout. The built-in .NET Framework C# compiler is enough; no download or elevation is needed on the tested HP.

```powershell
$lab = Join-Path $env:TEMP ('alink-n36-appcontainer-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($lab)
try {
    $source = '.\experiments\n36-windows-appcontainer-denial\appcontainer-denial-fixture.cs'
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $exe = Join-Path $lab 'alink-n36-witness.exe'
    & $csc /nologo /target:exe /langversion:5 /platform:x64 ('/out:' + $exe) $source
    if ($LASTEXITCODE -ne 0) { throw 'AppContainer witness build failed' }
    & $exe
    if ($LASTEXITCODE -ne 0) { throw 'AppContainer witness failed' }
} finally {
    Remove-Item -LiteralPath $lab -Recurse -Force
}
```

## Verified scope

HP Windows 10 build 19045 AMD64: exact C# SHA-256 19b7763464ca9a3784026fc8c4176a35054d7963c51173adfa7c38b18f641981. Both ordinary controls echoed, the suspended restricted token had the exact fresh SID and zero capabilities, the restricted workload attempted the connect, Winsock returned 10060, and no restricted connection reached the listener. All private Jobs reached active count zero; the disposable profile and outer scratch directory were removed. The exact native operation exited 0.

This is evidence of the paired local TCP isolation behavior, not a WFP event/reason lookup, a test of all egress/IPC protocols, or an official-binary run. For an eventual integration, retain all N35 binary pins and fixed --version, require both the Job and the exact zero-capability process token before resume, use the narrow handle allow-list, and fail closed if the policy or cleanup cannot be verified. After a host/supervisor crash a Job closes its members, but a profile itself may persist; a production implementation would need separately validated deletion/reconciliation of only its own recorded profiles. If AppContainer policy is unsupported, skip the version execution instead of retrying without isolation. Real tunnel operation would never use this no-network version-only recipe.

Microsoft: [AppContainer isolation](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation), [process setup](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer), [token query fields](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ne-winnt-token_information_class), [profile deletion](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-deleteappcontainerprofile).
