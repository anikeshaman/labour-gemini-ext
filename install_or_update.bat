@echo off
title LABOUR Gemini Extension - Install / Update
cd /d "%~dp0"
echo ================================================
echo   LABOUR ^<-^> Gemini Auto Reviewer
echo   1-Click GitHub Install / Update
echo ================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$zipUrl='https://github.com/anikeshaman/labour-gemini-ext/archive/refs/heads/main.zip?t=' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds();" ^
  "$tmp=Join-Path $env:TEMP ('labour_ext_' + [Guid]::NewGuid().ToString('N'));" ^
  "$zip=Join-Path $tmp 'ext.zip';" ^
  "New-Item -ItemType Directory -Force -Path $tmp | Out-Null;" ^
  "Write-Host 'Downloading latest version from GitHub...' -ForegroundColor Cyan;" ^
  "Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing;" ^
  "Expand-Archive -Path $zip -DestinationPath $tmp -Force;" ^
  "$src=Join-Path $tmp 'labour-gemini-ext-main';" ^
  "if (-not (Test-Path (Join-Path $src 'manifest.json'))) { throw 'manifest.json missing in downloaded zip'; }" ^
  "Get-ChildItem -Path $src -Force | Where-Object { $_.Name -notin @('.git','.gitignore','install_or_update.bat') } | ForEach-Object { Copy-Item -Path $_.FullName -Destination (Get-Location).Path -Recurse -Force };" ^
  "Remove-Item -Path $tmp -Recurse -Force;" ^
  "$ver=(Get-Content (Join-Path (Get-Location).Path 'manifest.json') -Raw | ConvertFrom-Json).version;" ^
  "Write-Host ('SUCCESS! Updated to v' + $ver) -ForegroundColor Green;" ^
  "Write-Host 'Saved LABOUR IDs and settings remain safe in Chrome.' -ForegroundColor Yellow;"
if errorlevel 1 (
  echo.
  echo UPDATE FAILED! Check internet connection and try again.
  pause
  exit /b 1
)
echo.
echo Next step:
echo   1. Open chrome://extensions
echo   2. Developer mode ON -> Load unpacked (first time) OR click Reload icon (update)
echo.
pause
