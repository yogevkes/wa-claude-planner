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

$script:logFile = $null
function Write-Log([string]$Text) {
  Write-Output $Text
  if ($script:logFile) { try { Add-Content -LiteralPath $script:logFile -Value "[$(Get-Date -Format s)] $Text" -Encoding UTF8 } catch {} }
}
# Started in the background (settings page, elevated copy): an owner that stays on top keeps the
# message from opening behind the browser
function Show-Msg([string]$Text, [string]$Icon = 'Information') {
  Write-Log "message: $($Text -replace "`n", ' | ')"
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  [void][System.Windows.Forms.MessageBox]::Show($owner, $Text, 'WA-Claude Planner', 'OK', $Icon, 'Button1', 'RightAlign, RtlReading')
  $owner.Dispose()
}
# Clicking this on-top box gives the script the foreground, so the Windows permission prompt that
# follows opens in front instead of as a blinking icon in the taskbar
function Confirm-Admin([string]$Text) {
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $r = [System.Windows.Forms.MessageBox]::Show($owner, $Text, 'WA-Claude Planner', 'OKCancel', 'Question', 'Button1', 'RightAlign, RtlReading')
  $owner.Dispose()
  return ($r -eq 'OK')
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here

# ---- is setup finished? (same data locations as src\config.js) ----
$homeDir = $root
if (Test-Path (Join-Path $root 'install.json')) { $homeDir = Join-Path $env:LOCALAPPDATA 'WA-Claude Planner' }
if ($env:WA_CLAUDE_HOME) { $homeDir = $env:WA_CLAUDE_HOME }
$instDir = if ($Instance -ieq 'default') { $homeDir } else { Join-Path $homeDir "instances\$Instance" }
$dataDir = if ($env:WA_CLAUDE_DATA) { $env:WA_CLAUDE_DATA } else { Join-Path $instDir 'data' }
$logDir = Join-Path $dataDir 'logs'
if (Test-Path $logDir) { $script:logFile = Join-Path $logDir 'autostart.log' }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Log "install-autostart: mode $Mode, instance $Instance, admin $isAdmin"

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
if (-not $isAdmin) {
  if (-not (Confirm-Admin "כדי שהבוט יעלה בעליית המחשב, Windows יבקש עכשיו אישור מנהל.`nלוחצים אישור, ואז ""כן"" בחלון של Windows.")) { Write-Log 'cancelled by the user'; exit }
  Write-Log 'asking for administrator approval'
  try {
    Start-Process powershell -Verb RunAs -ErrorAction Stop `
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
    # the tray program (no window, restarts the bot if it falls); no hidden PowerShell, which antivirus heuristics flag
    $exe = Join-Path $here 'bin\WA-Claude-Planner.exe'
    if (-not (Test-Path -LiteralPath $exe)) { throw "$exe is missing - start WA-Claude Planner once (start-bot.bat) and try again" }
    $action = New-ScheduledTaskAction -Execute $exe -Argument "--instance $Instance" -WorkingDirectory $root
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
  Write-Log "registered and started task '$taskName'"
} catch {
  Show-Msg "התקנת ההפעלה האוטומטית נכשלה:`n$($_.Exception.Message)" 'Error'
  exit 1
}

$when = if ($Mode -eq 'Startup') { 'בכל הפעלה של המחשב, גם בלי שמישהו נכנס ל-Windows' } else { 'בכל כניסה ל-Windows' }
Show-Msg "ההפעלה האוטומטית הותקנה, והבוט פועל עכשיו ברקע.`nמעכשיו הוא יעלה לבד $when.`n`nחשוב: להגדיר שינה ל-""אף פעם"" (הגדרות ← מערכת ← צריכת חשמל). נעילת מסך וכיבוי מסך זה בסדר.`n`nהסטטוס בדף ההגדרות: תפריט התחל ← WA-Claude Planner."
