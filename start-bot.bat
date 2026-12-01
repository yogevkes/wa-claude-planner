@echo off
rem Double-click: starts WA-Claude Planner and opens the settings page. There is no tray icon: the bot
rem runs in the background under Node.js, and the settings page controls it.
rem First run of a zip copy: installs Node.js (winget) and the components in this window, then adds
rem "WA-Claude Planner" shortcuts to the Desktop, the Start menu and the Windows Startup folder.
rem Also turns automatic start back on after stop-bot.bat.
rem   start-bot.bat --background   start without opening the settings page (Windows Startup folder)
if not exist "%~dp0src\index.js" (
  echo.
  echo  Extract the zip first: right-click the zip file ^> Extract All,
  echo  then run start-bot.bat from the extracted folder.
  echo.
  pause
  exit /b 1
)
call "%~dp0windows\setup-console.cmd" || (pause & exit /b 1)
if /i "%~1"=="--background" (
  node "%~dp0src\launch.js"
  exit /b 0
)
node "%~dp0src\launch.js" --open || pause
