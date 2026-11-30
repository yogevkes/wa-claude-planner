@echo off
rem Double-click: starts WA-Claude Planner (tray icon) and opens the settings page.
rem First run of a copy from the GitHub zip: a setup window installs Node.js and the components first.
rem Also turns automatic start back on after stop-bot.bat.
if not exist "%~dp0windows\launcher.ps1" (
  powershell.exe -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show('Extract the zip first (right-click > Extract All), then run start-bot.bat from the extracted folder.', 'WA-Claude Planner')"
  exit /b 1
)
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "%~dp0windows\launcher.ps1"
