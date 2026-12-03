# Resolve existing ancestors without losing a future directory's final components.
# Node's native realpath follows junctions and expands 8.3 aliases.
function Get-AlinkPhysicalPath([string]$NodePath,[string]$PathValue) {
  if (-not [IO.Path]::IsPathRooted($PathValue)) { throw 'An absolute Alink path is required.' }
  $script = @'
const fs=require('node:fs'), p=require('node:path');
function canonical(path) {
  try { fs.lstatSync(path); }
  catch(e) {
    const parent=p.dirname(path);
    if(e.code!=='ENOENT'||parent===path) throw e;
    return p.join(canonical(parent),p.basename(path));
  }
  return fs.realpathSync.native(path);
}
const path=canonical(p.resolve(process.argv[1]));
console.log(Buffer.from(path,'utf8').toString('base64'));
'@
  $encoded = & $NodePath -e $script -- $PathValue
  if ($LASTEXITCODE -ne 0 -or -not $encoded) { throw "Cannot establish physical Alink path: $PathValue" }
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
}

function Test-AlinkPathContains([string]$Parent,[string]$Child) {
  return $Parent -eq $Child -or $Child.StartsWith($Parent.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)
}
