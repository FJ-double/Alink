param(
  [string]$Destination = (Join-Path $env:LOCALAPPDATA 'Alink\app'),
  [string]$DataDirectory = (Join-Path $env:USERPROFILE '.alink'),
  [switch]$AutoStart,
  [switch]$Start
)
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Alink requires Windows x64 and 64-bit PowerShell.' }
$Source = [IO.Path]::GetFullPath($PSScriptRoot)
$Destination = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory).TrimEnd('\')
if ($Destination -eq $DataDirectory -or $DataDirectory.StartsWith($Destination+'\',[StringComparison]::OrdinalIgnoreCase) -or $Destination.StartsWith($DataDirectory+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Installation and data directories must be separate.' }
if (Test-Path -LiteralPath $Destination) { throw "Destination already exists: $Destination" }
if (-not (Test-Path -LiteralPath (Join-Path $Source 'runtime\node.exe'))) { throw 'Offline runtime missing.' }
$manifest = Get-Content -Raw -LiteralPath (Join-Path $Source 'app\package.json') | ConvertFrom-Json
$build = Get-Content -Raw -LiteralPath (Join-Path $Source 'app\build-info.json') | ConvertFrom-Json
if ($manifest.name -cne 'alink-local' -or $manifest.version -isnot [string] -or -not $manifest.version -or
    $build.product -cne 'Alink' -or $build.version -cne $manifest.version -or $build.platform -cne 'win32' -or $build.arch -cne 'x64') {
  throw 'Alink package version or platform is inconsistent.'
}
$sha = [Security.Cryptography.SHA256]::Create()
try { $id = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Destination.ToLowerInvariant())))).Replace('-','').Substring(0,12) } finally { $sha.Dispose() }
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) "Alink-$id.lnk"
if ($AutoStart -and (Test-Path -LiteralPath $shortcut)) { throw "Autostart entry already exists: $shortcut" }
$oldHome = $env:ALINK_HOME
try {
  New-Item -ItemType Directory -Path $Destination | Out-Null
  foreach($name in @('app','runtime','alink-uninstall-windows.ps1','alink.ps1')) {
    Copy-Item -LiteralPath (Join-Path $Source $name) -Destination $Destination -Recurse
  }
  $node = Join-Path $Destination 'runtime\node.exe'
  $cli = Join-Path $Destination 'app\dist\alink-cli.js'
  $env:ALINK_HOME = $DataDirectory
  & $node $cli init
  if ($LASTEXITCODE -ne 0) { throw 'Alink initialization failed. Inspect the dedicated installation and data directories.' }
  $receipt = @{ product='Alink'; schema=1; version=$manifest.version; destination=$Destination; dataDirectory=$DataDirectory; startupShortcut= $(if ($AutoStart) {$shortcut} else {$null}) }
  $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Destination 'alink-install.json') -Encoding UTF8
  $launcher = Join-Path $Destination 'start-alink.vbs'
  $launchText = @"
Set shell = CreateObject("WScript.Shell")
shell.Environment("PROCESS")("ALINK_HOME") = "$($DataDirectory.Replace('"','""'))"
shell.CurrentDirectory = "$($Destination.Replace('"','""'))"
shell.Run """$node"" ""$cli"" serve", 0, False
"@
  Set-Content -LiteralPath $launcher -Value $launchText -Encoding Unicode
  if ($AutoStart) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    $link.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $link.Arguments = '"' + $launcher + '"'
    $link.WorkingDirectory = $Destination
    $link.Save()
  }
  if ($Start) { Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + $launcher + '"') }
  Write-Output "Installed Alink: $Destination"
  Write-Output "Data: $DataDirectory"
  Write-Output 'Default local management: http://127.0.0.1:7687'
  Write-Output 'Use alink.ps1 owner-token to obtain the local administrator token.'
} finally { $env:ALINK_HOME = $oldHome }
