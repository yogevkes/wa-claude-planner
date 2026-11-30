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

[Tasks]
Name: "autostart"; Description: "{cm:AutoStart}"

[InstallDelete]
; upgrades: replace the code folders completely so removed files don't linger
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\ui"
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\windows"

[Files]
Source: "..\dist\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Everything starts windows\bin\WA-Claude-Planner.exe, a normal Windows program (tray icon). No hidden
; PowerShell and no VBS launchers, which antivirus heuristics (e.g. Norton IDP.Generic) flag.
Name: "{userprograms}\{#AppName}"; Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; Parameters: "--open"; WorkingDir: "{app}"
; full stop that also survives a restart (start again with the entry above)
Name: "{userprograms}\{cm:StopApp}"; Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; Parameters: "--stop-all"; WorkingDir: "{app}"
Name: "{userstartup}\{#AppName}"; Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; WorkingDir: "{app}"; Tasks: autostart

[Run]
Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; Parameters: "--open"; Description: "{cm:LaunchApp}"; Flags: postinstall nowait skipifsilent
; silent upgrade (/SILENT): start it again quietly
Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; Flags: nowait; Check: WizardSilent

[UninstallDelete]
Type: files; Name: "{app}\stopped.flag"

[UninstallRun]
Filename: "{app}\windows\bin\WA-Claude-Planner.exe"; Parameters: "--stop --all --include-tray"; RunOnceId: "StopApp"

[Code]
// Stop a running copy (tray + background app) before files are replaced. Versions before 2.1 have
// no tray program yet: their stop.ps1 does it.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  TrayExe, StopScript: String;
begin
  Result := '';
  TrayExe := ExpandConstant('{app}\windows\bin\WA-Claude-Planner.exe');
  StopScript := ExpandConstant('{app}\windows\stop.ps1');
  if FileExists(TrayExe) then
    Exec(TrayExe, '--stop --all --include-tray', '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
  else if FileExists(StopScript) then
    Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + StopScript + '" -All -IncludeTray', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
