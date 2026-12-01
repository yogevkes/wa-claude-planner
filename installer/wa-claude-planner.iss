; WA-Claude Planner installer (Inno Setup 6). Built by .github/workflows/build.yml from dist\app.
; Per-user install, no admin rights. User data lives in %LOCALAPPDATA%\WA-Claude Planner and is kept on uninstall.
#ifndef AppVersion
  #define AppVersion "0.0.0-dev"
#endif
#define AppName "WA-Claude Planner"

[Setup]
AppId={{6C1F5E0B-2B7A-4C63-9F3E-7E1A4A8D2C51}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=yogevkes
AppPublisherURL=https://github.com/yogevkes/wa-claude-planner
AppSupportURL=https://github.com/yogevkes/wa-claude-planner/issues
DefaultDirName={localappdata}\Programs\WA-Claude Planner
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=WA-Claude-Planner-Setup-{#AppVersion}
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\assets\icon.ico
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
CloseApplications=no
ShowLanguageDialog=no

[Languages]
Name: "he"; MessagesFile: "compiler:Languages\Hebrew.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
he.AutoStart=הפעל אוטומטית כשנכנסים ל-Windows
en.AutoStart=Start automatically when I sign in to Windows
he.LaunchApp=פתח את WA-Claude Planner
en.LaunchApp=Open WA-Claude Planner
he.StopApp=עצירה מלאה של WA-Claude Planner
en.StopApp=Stop WA-Claude Planner completely
he.DesktopIcon=קיצור דרך בשולחן העבודה (פותח את דף ההגדרות)
en.DesktopIcon=Desktop shortcut (opens the settings page)

[Tasks]
Name: "autostart"; Description: "{cm:AutoStart}"
Name: "desktopicon"; Description: "{cm:DesktopIcon}"

[InstallDelete]
; upgrades: replace the code folders completely so removed files don't linger
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\ui"
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\windows"

[Files]
Source: "..\dist\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; No tray program (antivirus heuristics such as Norton IDP.Generic flag new, unsigned programs): the
; shortcuts start start-bot.bat minimized, which starts the bot under the bundled node.exe (if it's off)
; and opens the settings page. The full stop shows its result in a normal window.
Name: "{userprograms}\{#AppName}"; Filename: "{app}\start-bot.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized
Name: "{userdesktop}\{#AppName}"; Filename: "{app}\start-bot.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized; Tasks: desktopicon
Name: "{userprograms}\{cm:StopApp}"; Filename: "{app}\stop-bot.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{userstartup}\{#AppName}"; Filename: "{app}\start-bot.bat"; Parameters: "--background"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized; Tasks: autostart

[Run]
Filename: "{cmd}"; Parameters: "/d /c """"{app}\start-bot.bat"""""; WorkingDir: "{app}"; Description: "{cm:LaunchApp}"; Flags: postinstall nowait skipifsilent runminimized
; silent upgrade (/SILENT): start it again quietly
Filename: "{cmd}"; Parameters: "/d /c """"{app}\start-bot.bat"" --background"""; WorkingDir: "{app}"; Flags: nowait runhidden; Check: WizardSilent

[UninstallDelete]
Type: files; Name: "{app}\stopped.flag"

[UninstallRun]
Filename: "{app}\node\node.exe"; Parameters: """{app}\src\launch.js"" --shutdown"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopApp"

[Code]
// Stop a running copy before files are replaced: ask every bot to shut down (2.3+). Older versions:
// the tray program of 2.1-2.2, or stop.ps1 before that.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  Node, Launch, TrayExe, StopScript: String;
begin
  Result := '';
  Node := ExpandConstant('{app}\node\node.exe');
  Launch := ExpandConstant('{app}\src\launch.js');
  TrayExe := ExpandConstant('{app}\windows\bin\WA-Claude-Planner.exe');
  StopScript := ExpandConstant('{app}\windows\stop.ps1');
  if FileExists(TrayExe) then
    Exec(TrayExe, '--stop --all --include-tray', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  if FileExists(Node) and FileExists(Launch) then
    Exec(Node, '"' + Launch + '" --shutdown', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode)
  else if FileExists(StopScript) then
    Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + StopScript + '" -All -IncludeTray', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
