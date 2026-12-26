@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || (echo Unable to open the application folder. & pause & exit /b 1)
title Muse Board - Startup diagnostics
echo Starting Muse Board. This local check takes up to 15 seconds.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference='Stop'; $base=Join-Path $env:LOCALAPPDATA 'Muse Board\logs'; [void][IO.Directory]::CreateDirectory($base);" ^
  "$report=Join-Path $base 'diagnosis.txt'; $trace=Join-Path $base 'startup.log'; $exe=Join-Path $pwd 'Muse Board.exe'; if (!(Test-Path -LiteralPath $exe)) { $exe=Join-Path $pwd 'multi-agent-account-manager.exe' };" ^
  "$lines=@('Muse Board - startup diagnostics', ('Windows '+[Environment]::OSVersion.Version), ('64-bit OS: '+[Environment]::Is64BitOperatingSystem), ('WebView2Loader.dll present: '+(Test-Path -LiteralPath (Join-Path $pwd 'WebView2Loader.dll'))));" ^
  "$edge='Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'; $versions=@(foreach ($root in 'HKCU:\Software','HKLM:\Software\WOW6432Node','HKLM:\Software') { (Get-ItemProperty -LiteralPath (Join-Path $root $edge) -Name pv -ErrorAction SilentlyContinue).pv | Where-Object { $_ -match '^[0-9.]+$' } });" ^
  "$lines+='WebView2 registry version(s): '+($versions -join ', ');" ^
  "$lines+='Existing Muse Board processes: '+@(Get-Process -Name 'Muse Board' -ErrorAction SilentlyContinue).Count;" ^
  "try { $started=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $lines+='App version: '+[Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileVersion; $p=[Diagnostics.Process]::Start($exe); $lines+='PID: '+$p.Id;" ^
  "if ($p.WaitForExit(15000)) { $lines+=('Exit code: 0x{0:X8}' -f $p.ExitCode); if ($p.ExitCode -eq 0) { $lines+='Check for an existing instance in the system tray.' } } else { $p.Refresh(); $lines+='Running after 15s. Window detected: '+($p.MainWindowHandle -ne 0) };" ^
  "if (Test-Path -LiteralPath $trace) { $lines+=@(Get-Content -LiteralPath $trace -Tail 100 | Where-Object { $_.Contains((' pid='+$p.Id+' ')) -and [long]($_.Split(' ')[0]) -ge $started }) }" ^
  "} catch { $e=$_.Exception.GetBaseException(); $lines+=('Launch/check error: 0x{0:X8}' -f $e.HResult); if ($e -is [ComponentModel.Win32Exception]) { $lines+='Windows error: '+$e.NativeErrorCode } };" ^
  "$lines; Set-Content -LiteralPath $report -Value $lines -Encoding UTF8; Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\notepad.exe') -ArgumentList ([string][char]34+$report+[char]34)"
if errorlevel 1 pause
endlocal
