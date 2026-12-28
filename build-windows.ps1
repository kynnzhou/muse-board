# Muse Board • Windows x64, Node 22.18+, stable Rust MSVC and VS C++ Build Tools.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
function Invoke-BoardBuildStep {
    param([string[]] $Arguments)
    & npm.cmd @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Build stopped at npm $Arguments" }
}
Invoke-BoardBuildStep -Arguments @('ci', '--no-fund', '--no-audit')
Invoke-BoardBuildStep -Arguments @('run', 'test:board')
Invoke-BoardBuildStep -Arguments @('run', 'tauri', '--', 'build', '--ci', '--config', (Join-Path $PSScriptRoot 'scripts/windows/resources.json'), '--bundles', 'nsis')
Get-ChildItem -LiteralPath 'src-tauri/target/release/bundle/nsis' -Filter '*.exe'
