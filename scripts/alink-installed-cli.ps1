$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'alink-windows-path.ps1')
if ((Get-Item -LiteralPath $PSScriptRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Alink installation must be a real directory.' }
$node = Join-Path $PSScriptRoot 'runtime\node.exe'
$destination = Get-AlinkPhysicalPath $node $PSScriptRoot
$receipt = Get-Content -LiteralPath (Join-Path $destination 'alink-install.json') -Raw | ConvertFrom-Json
if ($receipt.product -ne 'Alink' -or $receipt.schema -ne 1 -or (Get-AlinkPhysicalPath $node $receipt.destination) -ne $destination) { throw 'Installation identity mismatch.' }
$oldHome = $env:ALINK_HOME
try {
  $env:ALINK_HOME = Get-AlinkPhysicalPath $node $receipt.dataDirectory
  & $node (Join-Path $destination 'app\dist\alink-cli.js') @args
  exit $LASTEXITCODE
} finally { $env:ALINK_HOME = $oldHome }
