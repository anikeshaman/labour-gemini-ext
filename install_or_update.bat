@echo off
title LABOUR Gemini Extension - Install / Update
cd /d "%~dp0"
echo ================================================
echo   LABOUR ^<-^> Gemini Auto Reviewer
echo   Private-Repo Compatible Updater
echo ================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$metaUrl='https://gist.githubusercontent.com/anikeshaman/773aefc76d522dc091c8fa143b0c7e81/raw/version.json?t=' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds();" ^
  "Write-Host 'Checking latest version...' -ForegroundColor Cyan;" ^
  "$meta=Invoke-RestMethod -Uri $metaUrl -UseBasicParsing;" ^
  "$zipUrl=$meta.zip_url;" ^
  "$dlUrl=$meta.download_url;" ^
  "Write-Host ('Latest version: v' + $meta.version) -ForegroundColor Green;" ^
  "if (-not $zipUrl) { Write-Host ('Open download page: ' + $dlUrl) -ForegroundColor Yellow; Start-Process $dlUrl; exit 0; }" ^
  "$tmp=Join-Path $env:TEMP ('labour_ext_' + [Guid]::NewGuid().ToString('N'));" ^
  "$zip=Join-Path $tmp 'ext.zip';" ^
  "New-Item -ItemType Directory -Force -Path $tmp | Out-Null;" ^
  "try {" ^
  "  Write-Host 'Downloading update zip...' -ForegroundColor Cyan;" ^
  "  Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing;" ^
  "  Expand-Archive -Path $zip -DestinationPath $tmp -Force;" ^
  "  $manifest=Get-ChildItem -Path $tmp -Recurse -Filter 'manifest.json' | Select-Object -First 1;" ^
  "  if (-not $manifest) { throw 'manifest.json missing in downloaded zip'; }" ^
  "  $src=$manifest.Directory.FullName;" ^
  "  Get-ChildItem -Path $src -Force | Where-Object { $_.Name -notin @('.git','.gitignore','install_or_update.bat') } | ForEach-Object { Copy-Item -Path $_.FullName -Destination (Get-Location).Path -Recurse -Force };" ^
  "  $ver=(Get-Content (Join-Path (Get-Location).Path 'manifest.json') -Raw | ConvertFrom-Json).version;" ^
  "  Write-Host ('SUCCESS! Updated to v' + $ver) -ForegroundColor Green;" ^
  "  Write-Host 'Saved LABOUR IDs and settings remain safe in Chrome.' -ForegroundColor Yellow;" ^
  "} catch {" ^
  "  Write-Host ('Direct download unavailable (private repo). Opening download page: ' + $dlUrl) -ForegroundColor Yellow;" ^
  "  if ($dlUrl) { Start-Process $dlUrl; }" ^
  "} finally {" ^
  "  if (Test-Path $tmp) { Remove-Item -Path $tmp -Recurse -Force; }" ^
  "}"
echo.
echo Next step:
echo   1. Open chrome://extensions
echo   2. Click Reload icon on LABOUR ^<-^> Gemini Auto Reviewer
echo.
pause
