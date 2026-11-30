@echo off
rem Double-click: starts WA-Claude Planner (tray icon) and opens the settings page.
rem First run of a copy from the GitHub release zip: the setup window installs Node.js and the components.
rem Also turns automatic start back on after stop-bot.bat.
rem Without the tray program (a "Code > Download ZIP" copy, or an antivirus removed it), the bot runs
rem with Node.js alone: no tray icon, but everything else works from the settings page, and the first
rem run adds a "WA-Claude Planner" Desktop + Start-menu shortcut that opens it.
if not exist "%~dp0src\index.js" (
  echo.
  echo  Extract the zip first: right-click the zip file ^> Extract All,
  echo  then run start-bot.bat from the extracted folder.
  echo.
  pause
  exit /b 1
)
set "EXE=%~dp0windows\bin\WA-Claude-Planner.exe"
if exist "%EXE%" (
  start "" "%EXE%" --open && exit /b 0
  echo The tray program could not start - an antivirus may be blocking it. Starting without it...
)
call "%~dp0windows\setup-console.cmd" || (pause & exit /b 1)
node "%~dp0src\launch.js" --open || pause
