# Source-only isolated Windows experiment; no downloads or official asset operations.
$ErrorActionPreference = 'Stop'
$lab = Join-Path $env:TEMP ('alink-n37-restricted-version-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($lab)
try {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $sibling = Join-Path (Split-Path -Parent $PSScriptRoot) 'n33-windows-owned-job'
    $child = Join-Path $lab 'n37-inert-version.exe'
    $exe = Join-Path $lab 'n37-restricted-version.exe'
    $pin = Join-Path $lab 'N37FixturePin.cs'
    & $csc /nologo /langversion:5 /target:exe /platform:x64 ('/out:' + $child) (Join-Path $PSScriptRoot 'inert-version-child.cs')
    if ($LASTEXITCODE -ne 0) { throw 'N37 inert child build failed' }
    $bytes = [IO.File]::ReadAllBytes($child)
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = [BitConverter]::ToString($hasher.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
    } finally { $hasher.Dispose() }
    $pinText = ('internal static class N37FixturePin {{ internal const long Size = {0}; internal const string Sha256 = "{1}"; }}' -f $bytes.Length,$digest)
    [IO.File]::WriteAllText($pin,$pinText)
    Write-Output ('InertBuildPin=' + $bytes.Length + ',' + $digest)
    & $csc /nologo /langversion:5 /target:exe /platform:x64 /main:RestrictedVersionExperiment ('/out:' + $exe) (Join-Path $sibling 'owned-job-fixture.cs') (Join-Path $sibling 'n35-windows-offline-recipe.cs') (Join-Path $PSScriptRoot 'restricted-version-fixture.cs') $pin
    if ($LASTEXITCODE -ne 0) { throw 'N37 composition build failed' }

    $saved = $env:ALINK_N37_PARENT_SENTINEL
    try {
        $env:ALINK_N37_PARENT_SENTINEL='inert-only-test-marker'
        & $exe
        if ($LASTEXITCODE -ne 0) { throw 'N37 restricted composition failed' }
    } finally { $env:ALINK_N37_PARENT_SENTINEL=$saved }

    # No actual binary/network path is touched in these negative CLI cases.
    $stdout = Join-Path $lab 'rejected.stdout'
    $stderr = Join-Path $lab 'rejected.stderr'
    $blocked = Start-Process -FilePath $exe -ArgumentList '--offline-version' -Wait -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    if ($blocked.ExitCode -ne 2 -or [IO.File]::ReadAllText($stderr) -notmatch 'official binary is blocked' -or (Get-Item -LiteralPath $stdout).Length -ne 0) { throw 'official entry did not fail closed' }
    $bad = Start-Process -FilePath $exe -ArgumentList @('--version','arbitrary-extra') -Wait -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    if ($bad.ExitCode -ne 2 -or [IO.File]::ReadAllText($stderr) -notmatch 'Unknown experiment argv' -or (Get-Item -LiteralPath $stdout).Length -ne 0) { throw 'unknown argv not rejected' }
    Write-Output 'N37CliGuards=pass; official and arbitrary argv blocked'
} finally {
    Remove-Item -LiteralPath $lab -Recurse -Force
}
Write-Output ('N37RunnerLabRemoved=' + (-not (Test-Path -LiteralPath $lab)))
