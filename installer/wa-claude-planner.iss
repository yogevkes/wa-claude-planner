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

[Files]
Source: "..\dist\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; PowerShell runs hidden (the shortcut starts minimized so no window flashes) - no VBS launchers,
; which antivirus heuristics flag
Name: "{userprograms}\{#AppName}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\windows\tray.ps1"" -Open"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized
; full stop that also survives a restart (start again with the entry above)
Name: "{userprograms}\{cm:StopApp}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\windows\stop-all.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized
Name: "{userstartup}\{#AppName}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\windows\tray.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Flags: runminimized; Tasks: autostart

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\windows\tray.ps1"" -Open"; Description: "{cm:LaunchApp}"; Flags: postinstall nowait skipifsilent runhidden
; silent upgrade (/SILENT): start it again quietly
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\windows\tray.ps1"""; Flags: nowait runhidden; Check: WizardSilent

[UninstallDelete]
Type: files; Name: "{app}\stopped.flag"

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\windows\stop.ps1"" -All -IncludeTray"; Flags: runhidden; RunOnceId: "StopApp"

[Code]
// Stop a running copy (tray + background app) before files are replaced
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  StopScript: String;
begin
  Result := '';
  StopScript := ExpandConstant('{app}\windows\stop.ps1');
  if FileExists(StopScript) then
    Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + StopScript + '" -All -IncludeTray', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
