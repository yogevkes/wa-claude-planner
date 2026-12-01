@echo off
rem First-run setup (start-bot.bat calls this every time; it's quick once done): installs Node.js with winget
rem if it's missing and the app's components (npm ci), in this console window. Leaves Node.js on PATH.
rem the installed app ships its own Node.js in node\
if exist "%~dp0..\node\node.exe" set "PATH=%~dp0..\node;%PATH%"
where node >nul 2>&1 || if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>&1 && goto modules
echo Installing Node.js - approve the Windows permission prompt if it appears...
winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>&1 && goto modules
echo.
echo Node.js could not be installed automatically. Install the LTS version from nodejs.org
echo ^(the page is opening now^), then run start-bot.bat again.
start "" https://nodejs.org/en/download
exit /b 1
:modules
if exist "%~dp0..\node_modules\baileys\package.json" exit /b 0
echo Installing the app's components - this takes a minute or two...
pushd "%~dp0.."
call npm ci --omit=dev --no-fund --no-audit
set "ERR=%ERRORLEVEL%"
popd
if not "%ERR%"=="0" (
  echo Installing the components failed - check the internet connection and run start-bot.bat again.
  exit /b 1
)
exit /b 0
