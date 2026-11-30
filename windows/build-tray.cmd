@echo off
rem Builds windows\bin\WA-Claude-Planner.exe (tray icon, setup window, full stop) from windows\tray\*.cs
rem with the C# compiler that ships with Windows (.NET Framework 4). Nothing is downloaded.
rem GitHub Actions runs this once per version and ships the same .exe to everyone (installer + release zip):
rem one known file can be cleared with antivirus vendors, a copy built on each PC can't. For developers.
setlocal
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo The C# compiler of .NET Framework 4 was not found in %WINDIR%\Microsoft.NET.
  echo Turn on ".NET Framework 4.8" in "Turn Windows features on or off" and try again.
  exit /b 1
)
set "SRC=%~dp0tray"
set "OUT=%~dp0bin"
if not exist "%OUT%" mkdir "%OUT%"
"%CSC%" /nologo /target:winexe /optimize+ /platform:anycpu /codepage:65001 /utf8output ^
  /win32icon:"%~dp0..\assets\icon.ico" /win32manifest:"%SRC%\app.manifest" ^
  /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll ^
  /reference:System.Management.dll /reference:System.Web.Extensions.dll ^
  /out:"%OUT%\WA-Claude-Planner.exe" "%SRC%\*.cs"
if errorlevel 1 (
  echo Building WA-Claude-Planner.exe failed.
  exit /b 1
)
exit /b 0
