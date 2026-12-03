$ErrorActionPreference = 'Stop'
$destination = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$receiptPath = Join-Path $destination 'alink-install.json'
if (-not (Test-Path -LiteralPath $receiptPath)) { throw 'Alink installation receipt missing; refusing removal.' }
$receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
if ($receipt.product -ne 'Alink' -or $receipt.schema -ne 1 -or $receipt.destination -ne $destination) { throw 'Alink installation identity mismatch.' }
$node = Join-Path $destination 'runtime\node.exe'
$cli = Join-Path $destination 'app\dist\alink-cli.js'
$executables = @($node,(Join-Path $destination 'app\bin\alink-native-host.exe'))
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
    $env:ALINK_HOME = $receipt.dataDirectory
    & $node $cli shutdown
    if ($LASTEXITCODE -ne 0) { throw 'Safe shutdown refused; installation retained.' }
  } finally { $env:ALINK_HOME = $oldHome }
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-AlinkProcesses).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if ((Get-AlinkProcesses).Count -gt 0) { throw 'Alink processes remain; installation retained.' }
}
if ($receipt.startupShortcut -and (Test-Path -LiteralPath $receipt.startupShortcut)) {
  $shortcut = $receipt.startupShortcut
  $startup = [Environment]::GetFolderPath('Startup')
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
  if ((Split-Path -Parent $shortcut) -ne $startup -or (Split-Path -Leaf $shortcut) -notmatch '^Alink-[A-F0-9]{12}\.lnk$' -or $link.Arguments -ne ('"' + (Join-Path $destination 'start-alink.vbs') + '"')) { throw 'Startup shortcut identity mismatch; refusing removal.' }
}
# Keep the installer receipt and uninstaller intact until application files are
# removed. Native image/antivirus handles can briefly outlive process exit.
function Remove-AlinkComponent([string]$path) {
  for ($attempt=0; $attempt -lt 12; $attempt++) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    if ((Get-AlinkProcesses).Count -gt 0) { throw 'Alink processes remain; refusing further removal.' }
    try { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop; return }
    catch {
      if ($attempt -eq 11) { throw }
      Start-Sleep -Milliseconds 500
    }
  }
}
Remove-AlinkComponent (Join-Path $destination 'app')
Remove-AlinkComponent (Join-Path $destination 'runtime')
if ($shortcut -and (Test-Path -LiteralPath $shortcut)) { Remove-Item -LiteralPath $shortcut }
# Only remove this explicitly installed application tree; never delete user data.
Set-Location (Split-Path -Parent $destination)
Remove-Item -LiteralPath $destination -Recurse -Force
Write-Output "Alink application removed. Data retained at: $($receipt.dataDirectory)"
