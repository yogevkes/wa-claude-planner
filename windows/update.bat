@echo off
rem Updates the code from GitHub. Keeps config.json, data\ and instances\ untouched.
chcp 65001 >nul
cd /d "%~dp0.."
set "ROOT=%CD%"
set "TMPDIR=%TEMP%\wa-claude-update"
if exist "%TMPDIR%" rmdir /s /q "%TMPDIR%"
mkdir "%TMPDIR%"
echo Downloading the latest version...
rem --ssl-no-revoke: some PCs cannot reach the certificate revocation servers (curl error 35)
curl -L -s -S --fail --ssl-no-revoke -o "%TMPDIR%\main.zip" https://github.com/yogevkes/wa-claude-planner/archive/refs/heads/main.zip || (echo Download failed & pause & exit /b 1)
tar -xf "%TMPDIR%\main.zip" -C "%TMPDIR%" || (echo Extract failed & pause & exit /b 1)
robocopy "%TMPDIR%\wa-claude-planner-main" "%ROOT%" /E /XD data instances node_modules .git /XF config.json /NFL /NDL /NJH /NJS /NP
if %ERRORLEVEL% GEQ 8 (echo Copy failed & pause & exit /b 1)
call npm install --no-fund --no-audit
rem The tray program is rebuilt from the new code; it can't be replaced while it runs
call "%ROOT%\windows\build-tray.cmd" || echo The tray program is running: run stop-bot.bat, then windows\build-tray.cmd, then start-bot.bat.
echo.
echo Updated. Restart the bot(s) to use the new version: stop-bot.bat, then start-bot.bat.
pause
