$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'alink-windows-path.ps1')
if ((Get-Item -LiteralPath $PSScriptRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Alink installation must be a real directory.' }
$node = Join-Path $PSScriptRoot 'runtime\node.exe'
$destination = Get-AlinkPhysicalPath $node $PSScriptRoot
$receiptPath = Join-Path $destination 'alink-install.json'
if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'Alink installation receipt missing; refusing removal.' }
# Use .NET directly; Windows PowerShell may run without Get-FileHash on PATH.
function Get-AlinkSha256([string]$FilePath) {
  $digest = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::OpenRead($FilePath)
    try { return [BitConverter]::ToString($digest.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $stream.Dispose() }
  } finally { $digest.Dispose() }
}
$receiptHash = Get-AlinkSha256 $receiptPath
$receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
if ($receipt.product -ne 'Alink' -or $receipt.schema -ne 1 -or (Get-AlinkPhysicalPath $node $receipt.destination) -ne $destination) { throw 'Alink installation identity mismatch.' }
$dataHome = Get-AlinkPhysicalPath $node $receipt.dataDirectory
if ((Test-AlinkPathContains $destination $dataHome) -or (Test-AlinkPathContains $dataHome $destination)) { throw 'Installation and data directories must be separate.' }
$node = Join-Path $destination 'runtime\node.exe'
$cli = Join-Path $destination 'app\dist\alink-cli.js'
$executables = @(@($destination,$receipt.destination,$PSScriptRoot) | ForEach-Object {
  Join-Path $_ 'runtime\node.exe'
  Join-Path $_ 'app\bin\alink-native-host.exe'
})
function Get-AlinkProcesses {
  # Both Windows process views must agree that the installed runtimes are idle.
  $cim = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='alink-native-host.exe'" -ErrorAction Stop |
    Where-Object { $executables -contains $_.ExecutablePath } | ForEach-Object { $_.ProcessId })
  $native = @(Get-Process -Name node,alink-native-host -ErrorAction SilentlyContinue |
    Where-Object { $executables -contains $_.Path } | ForEach-Object { $_.Id })
  @($cim + $native | Sort-Object -Unique)
}
if ((Get-AlinkProcesses).Count -gt 0) {
  $oldHome = $env:ALINK_HOME
  try {
    $env:ALINK_HOME = $dataHome
    & $node $cli shutdown
    if ($LASTEXITCODE -ne 0) { throw 'Safe shutdown refused; installation retained.' }
  } finally { $env:ALINK_HOME = $oldHome }
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-AlinkProcesses).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if ((Get-AlinkProcesses).Count -gt 0) { throw 'Alink processes remain; installation retained.' }
}
$shortcut = $null
$shortcutHash = $null
if ($receipt.startupShortcut -and (Test-Path -LiteralPath $receipt.startupShortcut)) {
  $shortcut = $receipt.startupShortcut
  $startup = [Environment]::GetFolderPath('Startup')
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
  $shortcutHash = Get-AlinkSha256 $shortcut
  $launcherArg = [regex]::Match($link.Arguments, '^"([^"]+)"$')
  if ((Split-Path -Parent $shortcut) -ne $startup -or (Split-Path -Leaf $shortcut) -notmatch '^Alink-[A-F0-9]{12}\.lnk$' -or -not $launcherArg.Success -or
      (Get-AlinkPhysicalPath $node ($launcherArg.Groups[1].Value)) -ne (Join-Path $destination 'start-alink.vbs') -or
      (Get-AlinkPhysicalPath $node $link.TargetPath) -ne (Get-AlinkPhysicalPath $node (Join-Path $env:WINDIR 'System32\wscript.exe'))) {
    throw 'Startup shortcut identity mismatch; refusing removal.'
  }
}
# Run maintenance outside the installation so Windows can rename/remove the
# installed executables while the helper holds the shared lifecycle lease.
$temp = Join-Path ([IO.Path]::GetTempPath()) ('alink-uninstall-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($temp) | Out-Null
try {
  Copy-Item -LiteralPath $node -Destination (Join-Path $temp 'node.exe')
  Copy-Item -LiteralPath (Join-Path $destination 'app') -Destination $temp -Recurse
  Copy-Item -LiteralPath (Join-Path $destination 'alink-windows-uninstall-guard.mjs') -Destination $temp
  $record = @{ destination=$destination; home=$dataHome; receiptHash=$receiptHash; shortcut=$shortcut; shortcutHash=$shortcutHash } | ConvertTo-Json -Compress
  $argument = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($record))
  $outside = Split-Path -Parent $destination
  Set-Location $outside
  [Environment]::CurrentDirectory = $outside
  & (Join-Path $temp 'node.exe') (Join-Path $temp 'alink-windows-uninstall-guard.mjs') $argument
  if ($LASTEXITCODE -ne 0) { throw 'Guarded removal did not complete.' }
} finally {
  # The external helper has exited and no longer owns files in its scratch copy.
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
