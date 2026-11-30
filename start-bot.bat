@echo off
rem Double-click: starts WA-Claude Planner (tray icon) and opens the settings page.
rem First run of a copy from the GitHub zip: builds the small WA-Claude Planner program on this PC
rem (windows\build-tray.cmd, with the C# compiler that comes with Windows), then its setup window
rem installs Node.js and the components. Also turns automatic start back on after stop-bot.bat.
if not exist "%~dp0windows\tray\App.cs" (
  echo.
  echo  Extract the zip first: right-click the zip file ^> Extract All,
  echo  then run start-bot.bat from the extracted folder.
  echo.
  pause
  exit /b 1
)
set "EXE=%~dp0windows\bin\WA-Claude-Planner.exe"
if not exist "%EXE%" (
  echo Preparing WA-Claude Planner for the first time...
  call "%~dp0windows\build-tray.cmd" || (pause & exit /b 1)
)
start "" "%EXE%" --open
