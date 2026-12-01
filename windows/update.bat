@echo off
rem Updates to the latest release from GitHub (the code and the tray program, the same files as the
rem release zip). Keeps config.json, data\ and instances\ untouched.
chcp 65001 >nul
cd /d "%~dp0.."
set "ROOT=%CD%"
set "TMPDIR=%TEMP%\wa-claude-update"
if exist "%TMPDIR%" rmdir /s /q "%TMPDIR%"
mkdir "%TMPDIR%"
echo Downloading the latest version...
rem --ssl-no-revoke: some PCs cannot reach the certificate revocation servers (curl error 35)
curl -L -s -S --fail --ssl-no-revoke -o "%TMPDIR%\app.zip" https://github.com/yogevkes/wa-claude-planner/releases/latest/download/WA-Claude-Planner.zip || (echo Download failed & pause & exit /b 1)
tar -xf "%TMPDIR%\app.zip" -C "%TMPDIR%" || (echo Extract failed & pause & exit /b 1)
rem Stop everything first (started again below)
call "%ROOT%\windows\setup-console.cmd" >nul 2>&1
node "%ROOT%\src\launch.js" --shutdown
rem an older version's tray program (2.1-2.2) is no longer used
if exist "%ROOT%\windows\bin\WA-Claude-Planner.exe" "%ROOT%\windows\bin\WA-Claude-Planner.exe" --stop --all --include-tray
robocopy "%TMPDIR%\wa-claude-planner" "%ROOT%" /E /R:2 /W:2 /XD data instances node_modules .git /XF config.json /NFL /NDL /NJH /NJS /NP
if %ERRORLEVEL% GEQ 8 (echo Copy failed & pause & exit /b 1)
call npm install --omit=dev --no-fund --no-audit
echo.
echo Updated. Starting WA-Claude Planner again...
call "%ROOT%\start-bot.bat"
