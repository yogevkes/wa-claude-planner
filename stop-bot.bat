@echo off
rem Double-click: stops WA-Claude Planner completely. It stays stopped after a restart of the computer.
rem To start it again: start-bot.bat (or the Start menu).
set "EXE=%~dp0windows\bin\WA-Claude-Planner.exe"
if exist "%EXE%" (
  start "" "%EXE%" --stop-all && exit /b 0
)
if exist "%~dp0node\node.exe" set "PATH=%~dp0node;%PATH%"
where node >nul 2>&1 || set "PATH=%ProgramFiles%\nodejs;%PATH%"
node "%~dp0src\launch.js" --stop-all
timeout /t 8 >nul
