# Windows MSVC library tests need the same Common Controls activation context as Tauri.
param([Parameter(Mandatory)][string]$TestExe, [string[]]$TestArgs = @())
$ErrorActionPreference = 'Stop'
$mt = Get-ChildItem "${env:ProgramFiles(x86)}/Windows Kits/10/bin/*/x64/mt.exe" |
  Sort-Object FullName -Descending | Select-Object -First 1
if (!$mt) { throw 'Windows SDK manifest tool not found' }
$exe = (Resolve-Path -LiteralPath $TestExe).Path
$temp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $copy = Join-Path $temp 'lib-test.exe'
  Copy-Item -LiteralPath $exe -Destination $copy
  $manifest = Join-Path $temp 'test.manifest'
  @'
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency><dependentAssembly>
    <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
  </dependentAssembly></dependency>
</assembly>
'@ | Set-Content -Encoding ascii -LiteralPath $manifest
  & $mt.FullName -nologo -manifest $manifest "-outputresource:$copy;#1"
  if ($LASTEXITCODE) { throw 'Manifest embedding failed' }
  & $copy @TestArgs
  if ($LASTEXITCODE) { throw "Library tests failed ($LASTEXITCODE)" }
} finally {
  Remove-Item -LiteralPath $copy,$manifest -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $temp -Force
}
