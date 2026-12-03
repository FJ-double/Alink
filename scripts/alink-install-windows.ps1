param(
  [string]$Destination = (Join-Path $env:LOCALAPPDATA 'Alink\app'),
  [string]$DataDirectory = (Join-Path $env:USERPROFILE '.alink'),
  [switch]$AutoStart,
  [switch]$Start,
  [ValidateSet('node','go')][string]$Runtime = 'node'
)
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Alink requires Windows x64 and 64-bit PowerShell.' }
. (Join-Path $PSScriptRoot 'alink-windows-path.ps1')
$packageNode = Join-Path $PSScriptRoot 'runtime\node.exe'
if (-not (Test-Path -LiteralPath $packageNode -PathType Leaf)) { throw 'Offline runtime missing.' }
$Source = Get-AlinkPhysicalPath $packageNode $PSScriptRoot
$Destination = Get-AlinkPhysicalPath $packageNode ([IO.Path]::GetFullPath($Destination))
$DataDirectory = Get-AlinkPhysicalPath $packageNode ([IO.Path]::GetFullPath($DataDirectory))
if ((Test-AlinkPathContains $Destination $DataDirectory) -or (Test-AlinkPathContains $DataDirectory $Destination)) { throw 'Installation and data directories must be separate.' }
if ((Test-AlinkPathContains $Source $Destination) -or (Test-AlinkPathContains $Destination $Source)) { throw 'Use a new installation directory separate from the extracted package.' }
if (Test-Path -LiteralPath $Destination) { throw "Destination already exists: $Destination" }
$manifest = Get-Content -Raw -LiteralPath (Join-Path $Source 'app\package.json') | ConvertFrom-Json
$build = Get-Content -Raw -LiteralPath (Join-Path $Source 'app\build-info.json') | ConvertFrom-Json
if ($manifest.name -cne 'alink-local' -or $manifest.version -isnot [string] -or -not $manifest.version -or
    $build.product -cne 'Alink' -or $build.version -cne $manifest.version -or $build.platform -cne 'win32' -or $build.arch -cne 'x64') {
  throw 'Alink package version or platform is inconsistent.'
}
if ($build.nativeHost -and -not (Test-Path -LiteralPath (Join-Path $Source 'app\bin\alink-native-host.exe') -PathType Leaf)) {
  throw 'The declared Alink native host is missing from the package.'
}
if ($build.nativeHost.mutationWorker -and -not (Test-Path -LiteralPath (Join-Path $Source 'app\dist\alink-mutation-worker.js') -PathType Leaf)) {
  throw 'The declared Alink mutation worker is missing from the package.'
}
if ($Runtime -eq 'go' -and -not $build.nativeHost) { throw 'The Go runtime requires an Alink hybrid package.' }
$sha = [Security.Cryptography.SHA256]::Create()
try { $id = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Destination.ToLowerInvariant())))).Replace('-','').Substring(0,12) } finally { $sha.Dispose() }
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) "Alink-$id.lnk"
if ($AutoStart -and (Test-Path -LiteralPath $shortcut)) { throw "Autostart entry already exists: $shortcut" }
# Windows scanners may briefly open staged files without delete sharing.
# Retry only the same directory created by this installer, never a foreign path.
function Get-AlinkStageIdentity([string]$StagePath) {
  $js = @'
const s=require('node:fs').lstatSync(process.argv[1],{bigint:true});
if (!s.isDirectory() || s.isSymbolicLink() || s.ino===0n) process.exit(1);
console.log(s.dev+':'+s.ino);
'@
  $identity = & $packageNode -e $js -- $StagePath
  if ($LASTEXITCODE -ne 0 -or $identity -notmatch '^\d+:[1-9]\d*$') {
    throw 'Cannot verify the installer staging directory identity.'
  }
  return $identity
}
function Test-AlinkTransientFileError($ErrorRecord) {
  $exception = $ErrorRecord.Exception
  while ($exception.InnerException) { $exception = $exception.InnerException }
  return $exception -is [IO.IOException] -and (5,32,33 -contains ($exception.HResult -band 65535))
}
function Invoke-AlinkStageFileOperation([scriptblock]$Operation,[switch]$Publishing) {
  $waits = @(100,200,400,800,1000,1000)
  for ($attempt=0; ; $attempt++) {
    if ((Get-AlinkStageIdentity $stage) -ne $stageIdentity) {
      throw 'The installer staging directory changed; refusing further file operations.'
    }
    try { & $Operation; return }
    catch {
      if ($attempt -ge $waits.Count -or -not (Test-AlinkTransientFileError $_) -or
          ($Publishing -and (Test-Path -LiteralPath $Destination))) { throw }
      Start-Sleep -Milliseconds $waits[$attempt]
    }
  }
}
$oldHome = $env:ALINK_HOME
$parent = [IO.Path]::GetDirectoryName($Destination)
[IO.Directory]::CreateDirectory($parent) | Out-Null
$stage = Join-Path $parent ('.alink-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
$published = $false
$stageIdentity = $null
try {
  $stageIdentity = Get-AlinkStageIdentity $stage
  foreach($name in @('app','runtime','alink-uninstall-windows.ps1','alink.ps1','alink-windows-path.ps1','alink-windows-uninstall-guard.mjs')) {
    Copy-Item -LiteralPath (Join-Path $Source $name) -Destination $stage -Recurse
  }
  # The standard N29 bundle adds a native double-click WebUI launcher. Keep
  # compatibility with earlier offline ZIPs and optional hybrid bundles.
  $openApp = Join-Path $Source 'Alink.exe'
  if (Test-Path -LiteralPath $openApp -PathType Leaf) {
    Copy-Item -LiteralPath $openApp -Destination $stage
  }
  $node = Join-Path $Destination 'runtime\node.exe'
  $cli = Join-Path $Destination 'app\dist\alink-cli.js'
  $env:ALINK_HOME = $DataDirectory
  $initArgs = if ($Runtime -eq 'go') { @('--runtime','go') } else { @() }
  # Execute the same bundled Node from the extracted directory,
  # not the copy that Windows must be able to move and clean.
  & $packageNode (Join-Path $stage 'app\dist\alink-cli.js') init @initArgs
  if ($LASTEXITCODE -ne 0) { throw 'Alink initialization failed. Inspect the dedicated data directory before retrying.' }
  $receipt = @{ product='Alink'; schema=1; version=$manifest.version; destination=$Destination; dataDirectory=$DataDirectory; startupShortcut= $(if ($AutoStart) {$shortcut} else {$null}) }
  if ($Runtime -eq 'go') { $receipt.runtime = 'go' }
  $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stage 'alink-install.json') -Encoding UTF8
  $launcher = Join-Path $Destination 'start-alink.vbs'
  $serve = if ($Runtime -eq 'go') { '"{0}" serve-installed' -f (Join-Path $Destination 'app\bin\alink-native-host.exe') } else { '"{0}" "{1}" serve' -f $node, $cli }
  $quotedServe = '"' + $serve.Replace('"','""') + '"'
  $launchText = @"
Set shell = CreateObject("WScript.Shell")
shell.Environment("PROCESS")("ALINK_HOME") = "$($DataDirectory.Replace('"','""'))"
shell.CurrentDirectory = "$($Destination.Replace('"','""'))"
shell.Run $quotedServe, 0, False
"@
  Set-Content -LiteralPath (Join-Path $stage 'start-alink.vbs') -Value $launchText -Encoding Unicode
  if ($AutoStart) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $stage 'pending-autostart.lnk'))
    $link.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $link.Arguments = '"' + $launcher + '"'
    $link.WorkingDirectory = $Destination
    $link.Save()
  }
  # Same-parent directory move publishes atomically and refuses to replace a destination.
  Invoke-AlinkStageFileOperation { [IO.Directory]::Move($stage, $Destination) } -Publishing
  $published = $true
  if ($AutoStart) {
    # Registration is post-install; trouble here must not invalidate the installed app.
    try { [IO.File]::Move((Join-Path $Destination 'pending-autostart.lnk'), $shortcut) }
    catch { Write-Warning "Alink installed, but the Startup shortcut was not registered: $_" }
  }
  if ($Start) {
    try { Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + $launcher + '"') }
    catch { Write-Warning "Alink installed, but the launcher could not start: $_" }
  }
  Write-Output "Installed Alink: $Destination"
  Write-Output "Data: $DataDirectory"
  Write-Output 'Default local management: http://127.0.0.1:7687'
  Write-Output 'Use alink.ps1 owner-token to obtain the local administrator token.'
} finally {
  $env:ALINK_HOME = $oldHome
  if (-not $published -and $stageIdentity) {
    try {
      if (Test-Path -LiteralPath $stage) {
        Invoke-AlinkStageFileOperation { Remove-Item -LiteralPath $stage -Recurse -Force }
      }
    } catch { Write-Warning "Installer staging cleanup failed at $($stage): $_" }
  }
}
