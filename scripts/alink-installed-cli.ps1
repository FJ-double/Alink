$ErrorActionPreference = 'Stop'
$receipt = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'alink-install.json') -Raw | ConvertFrom-Json
if ($receipt.product -ne 'Alink' -or $receipt.destination -ne $PSScriptRoot) { throw 'Installation identity mismatch.' }
$oldHome = $env:ALINK_HOME
try {
  $env:ALINK_HOME = $receipt.dataDirectory
  & (Join-Path $PSScriptRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'app\dist\alink-cli.js') @args
  exit $LASTEXITCODE
} finally { $env:ALINK_HOME = $oldHome }
