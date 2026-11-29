# Removes the autostart task of one instance (asks for admin approval) and stops that instance.
#   uninstall-autostart.ps1 [-Instance roni] [-KeepRunning]
#   -KeepRunning   only remove the task, leave the running bot alone (used by the settings page)
param([string]$Instance = 'default', [switch]$KeepRunning)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
function Show-Msg([string]$Text, [string]$Icon = 'Information') {
  Write-Output $Text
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
$taskName = if ($Instance -ieq 'default') { 'WA-Claude-Planner' } else { "WA-Claude-Planner-$Instance" }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  if (-not (Confirm-Admin "כדי לבטל את ההפעלה בעליית המחשב, Windows יבקש עכשיו אישור מנהל.`nלוחצים אישור, ואז ""כן"" בחלון של Windows.")) { exit }
  $keep = if ($KeepRunning) { ' -KeepRunning' } else { '' }
  try {
    Start-Process powershell -Verb RunAs -WindowStyle Hidden -ErrorAction Stop `
      -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Instance $Instance$keep"
  } catch {
    Show-Msg 'ההפעלה האוטומטית לא בוטלה, כי לא אושרו הרשאות מנהל.' 'Warning'
  }
  exit
}

try {
  if (-not $KeepRunning) { & (Join-Path $here 'stop.ps1') -Instance $Instance | Out-Null }
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
} catch {
  Show-Msg "ביטול ההפעלה האוטומטית נכשל:`n$($_.Exception.Message)" 'Error'
  exit 1
}
Show-Msg 'ההפעלה האוטומטית בוטלה. הבוט לא יעלה יותר לבד בעליית המחשב.'
