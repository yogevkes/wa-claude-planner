@echo off
rem Double-click: stops WA-Claude Planner completely. It stays stopped after a restart of the computer.
rem To start it again: start-bot.bat (or the Start menu).
set "EXE=%~dp0windows\bin\WA-Claude-Planner.exe"
if not exist "%EXE%" call "%~dp0windows\build-tray.cmd" || (pause & exit /b 1)
start "" "%EXE%" --stop-all
