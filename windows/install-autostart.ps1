# Registers the Task Scheduler task that keeps one instance running.
#   Startup (default): starts when the PC boots, even if nobody logs in (survives Windows Update restarts).
#   Logon:             starts when you log in (use this if Startup mode has trouble).
# Easiest: the settings page (Advanced > start even without signing in to Windows),
# or double-click install-autostart.bat (or: install-autostart.bat roni).
# Only after setup is finished (WhatsApp linked, Google connected, group chosen): the task runs with
# no window, so first-time setup has to happen in the settings page first. Reports in message boxes.
param([ValidateSet('Startup', 'Logon')][string]$Mode = 'Startup', [string]$Instance = 'default')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

function Show-Msg([string]$Text, [string]$Icon = 'Information') {
  [void][System.Windows.Forms.MessageBox]::Show($Text, 'WA-Claude Planner', 'OK', $Icon, 'Button1', 'RightAlign, RtlReading')
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here

# ---- is setup finished? (same data locations as src\config.js) ----
$homeDir = $root
if (Test-Path (Join-Path $root 'install.json')) { $homeDir = Join-Path $env:LOCALAPPDATA 'WA-Claude Planner' }
if ($env:WA_CLAUDE_HOME) { $homeDir = $env:WA_CLAUDE_HOME }
$instDir = if ($Instance -ieq 'default') { $homeDir } else { Join-Path $homeDir "instances\$Instance" }
$dataDir = if ($env:WA_CLAUDE_DATA) { $env:WA_CLAUDE_DATA } else { Join-Path $instDir 'data' }

$missing = @()
if (-not (Test-Path (Join-Path $dataDir 'wa-auth\creds.json'))) { $missing += '• חיבור WhatsApp (סריקת קוד QR)' }
if (-not (Test-Path (Join-Path $dataDir 'google-token.json'))) { $missing += '• חיבור Google Calendar' }
$hasGroup = $false
foreach ($f in @((Join-Path $instDir 'config.json'), (Join-Path $dataDir 'state.json'))) {
  try {
    $j = Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($j.groupJid -or $j.groupName) { $hasGroup = $true }
  } catch {}
}
if (-not $hasGroup) { $missing += '• בחירת הקבוצה שלך ב-WhatsApp' }
if ($missing.Count -gt 0) {
  Show-Msg ("ההפעלה האוטומטית לא הותקנה, כי ההגדרה עוד לא הושלמה. חסר:`n" + ($missing -join "`n") +
    "`n`nפותחים את WA-Claude Planner (start-bot.bat או תפריט התחל), משלימים את אשף ההגדרה בדפדפן, ואז מנסים שוב.") 'Warning'
  exit 1
}

# ---- needs administrator rights ----
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  try {
    Start-Process powershell -Verb RunAs -WindowStyle Hidden -ErrorAction Stop `
      -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Mode $Mode -Instance $Instance"
  } catch {
    Show-Msg 'ההפעלה האוטומטית לא הותקנה, כי לא אושרו הרשאות מנהל.' 'Warning'
  }
  exit
}

try {
  $user = "$env:USERDOMAIN\$env:USERNAME"
  $taskName = if ($Instance -ieq 'default') { 'WA-Claude-Planner' } else { "WA-Claude-Planner-$Instance" }
  if ($Mode -eq 'Startup') {
    $runner = Join-Path $here 'run-forever.cmd'
    $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$runner`" $Instance`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
  } else {
    # a hidden PowerShell console runs the loop; run-forever.cmd and node inherit it, so no window
    $runner = (Join-Path $here 'run-forever.cmd') -replace "'", "''"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -Command `"& '$runner' $Instance`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  }
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

  # Stop a copy of this instance that is already running (e.g. start.bat) - two copies can't share one WhatsApp link
  & (Join-Path $here 'stop.ps1') -Instance $Instance | Out-Null
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings -Description "WA-Claude Planner ($Instance)" -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName
} catch {
  Show-Msg "התקנת ההפעלה האוטומטית נכשלה:`n$($_.Exception.Message)" 'Error'
  exit 1
}

$when = if ($Mode -eq 'Startup') { 'בכל הפעלה של המחשב, גם בלי שמישהו נכנס ל-Windows' } else { 'בכל כניסה ל-Windows' }
Show-Msg "ההפעלה האוטומטית הותקנה, והבוט פועל עכשיו ברקע.`nמעכשיו הוא יעלה לבד $when.`n`nחשוב: להגדיר שינה ל-""אף פעם"" (הגדרות ← מערכת ← צריכת חשמל). נעילת מסך וכיבוי מסך זה בסדר.`n`nהסטטוס בדף ההגדרות: תפריט התחל ← WA-Claude Planner."
