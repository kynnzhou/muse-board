# Only run on a clean Windows CI runner. Do not attach to an existing user instance.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or -not $IsWindows) { throw 'Requires a clean GitHub Windows runner.' }
$binary = Resolve-Path (Join-Path $PSScriptRoot '../src-tauri/target/release/multi-agent-account-manager.exe')
$trace = Join-Path $env:LOCALAPPDATA 'Muse Board/logs/startup.log'
$started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
# A machine-wide WebView2 override must not redirect Muse Board into another app's profile.
$foreignProfile = Join-Path $env:TEMP ("muse-foreign-" + [guid]::NewGuid())
$app = Start-Process -FilePath $binary.Path -WorkingDirectory (Split-Path $binary.Path) -PassThru `
    -Environment @{ WEBVIEW2_USER_DATA_FOLDER = $foreignProfile }
try {
    $limit = [DateTime]::UtcNow.AddSeconds(60)
    do {
        Start-Sleep -Seconds 1
        $app.Refresh()
        if ($app.HasExited) { throw "Unexpected exit $($app.ExitCode)" }
        if (Test-Path -LiteralPath $trace) {
            $stages = @(Get-Content -LiteralPath $trace | Where-Object {
                $_.Contains(" pid=$($app.Id) ") -and [long]($_.Split(' ')[0]) -ge $started
            })
            if ($app.MainWindowHandle -ne 0 -and ($stages -match ' ui painted$')) {
                Start-Sleep -Seconds 15
                $app.Refresh()
                if ($app.HasExited -or $app.MainWindowHandle -eq 0 -or -not $app.Responding) { throw 'Window stopped responding' }
                if (Test-Path -LiteralPath $foreignProfile) { throw 'WebView2 used the inherited data folder' }
                Write-Output 'WebView2 rendered and main window remained responsive for 15 seconds.'
                return
            }
        }
    } while ([DateTime]::UtcNow -lt $limit)
    throw 'Timed out waiting for a visible window and the UI paint callback.'
} finally {
    if (-not $app.HasExited) { Stop-Process -InputObject $app -Force }
    if (Test-Path -LiteralPath $trace) { Get-Content -LiteralPath $trace -Tail 30 }
}
