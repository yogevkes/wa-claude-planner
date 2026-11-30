@echo off
rem Adding another person is done on the settings page now:
rem card "אנשים נוספים במחשב הזה" (other people on this PC). This opens the settings page.
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "%~dp0tray.ps1" -Open
