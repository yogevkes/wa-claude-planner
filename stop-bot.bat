@echo off
rem Double-click: stops WA-Claude Planner completely. It stays stopped after a restart of the computer.
rem To start it again: start-bot.bat (or the Start menu).
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "%~dp0windows\stop-all.ps1"
