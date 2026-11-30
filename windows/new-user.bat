@echo off
rem Adding another person is done on the settings page now:
rem card "אנשים נוספים במחשב הזה" (other people on this PC). This opens the settings page.
set "EXE=%~dp0bin\WA-Claude-Planner.exe"
if not exist "%EXE%" call "%~dp0build-tray.cmd" || (pause & exit /b 1)
start "" "%EXE%" --open
