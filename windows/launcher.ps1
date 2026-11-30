# WA-Claude Planner launcher for a copy downloaded as a zip from GitHub (started by start-bot.bat).
# Everything installed: starts the tray icon and opens the settings page.
# First run: a small setup window installs Node.js if it's missing, installs the app's components
# (npm ci), adds Start-menu shortcuts and, if chosen, starts the app when you sign in to Windows.
# Then the settings wizard in the browser does the rest (Claude, Google Calendar, WhatsApp).
#   launcher.ps1 [-Setup]   -Setup shows the setup window even if everything is installed
param([switch]$Setup)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$appName = 'WA-Claude Planner'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$logDir = Join-Path $root 'data\logs'
$log = Join-Path $logDir 'setup.log'

function Show-Msg([string]$Text, [string]$Icon = 'Information', [string]$Buttons = 'OK') {
  return [System.Windows.Forms.MessageBox]::Show($Text, $appName, $Buttons, $Icon, 'Button1', 'RightAlign, RtlReading')
}

function Find-Node {
  $bundled = Join-Path $root 'node\node.exe'
  if (Test-Path $bundled) { return $bundled }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  # installed a moment ago: not on this process's PATH yet
  $pf = Join-Path $env:ProgramFiles 'nodejs\node.exe'
  if (Test-Path $pf) { return $pf }
  return $null
}

function Get-NodeMajor([string]$Node) {
  try { if ((& $Node -v) -match '^v(\d+)') { return [int]$Matches[1] } } catch {}
  return 0
}

function Test-NodeOk { $n = Find-Node; return [bool]($n -and (Get-NodeMajor $n) -ge 20) }
function Test-ModulesOk { return (Test-Path (Join-Path $root 'node_modules\baileys\package.json')) }

function Use-NodePath {
  $n = Find-Node
  if (-not $n) { return }
  $dir = Split-Path -Parent $n
  if (($env:Path -split ';') -notcontains $dir) { $env:Path = "$dir;$env:Path" }
}

function Start-Tray {
  Use-NodePath   # the tray and node inherit this PATH
  Start-Process $psExe -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -STA -File `"$(Join-Path $here 'tray.ps1')`" -Open"
}

# ---------------- already installed: just start ----------------
if ((Test-NodeOk) -and (Test-ModulesOk) -and -not $Setup) {
  Start-Tray
  exit
}

# ---------------- first run: where are we? ----------------
$tempDir = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
if (($root + '\').StartsWith($tempDir, [StringComparison]::OrdinalIgnoreCase)) {
  [void](Show-Msg "נראה שהתוכנה הופעלה מתוך קובץ ה-zip, בלי לחלץ אותו.`n`nקודם מחלצים: קליק ימני על קובץ ה-zip ← חלץ הכל (Extract All).`nאחר כך מפעילים את start-bot.bat מהתיקייה שחולצה." 'Warning')
  exit
}
$downloads = Join-Path $env:USERPROFILE 'Downloads'
if (($root + '\').StartsWith($downloads + '\', [StringComparison]::OrdinalIgnoreCase)) {
  $ans = Show-Msg "התיקייה של התוכנה נמצאת בתיקיית ההורדות:`n$root`n`nקיצורי הדרך וההפעלה האוטומטית יצביעו על המיקום הזה, אז עדיף להעביר אותה קודם למקום קבוע (למשל C:\wa-claude) ולהפעיל שוב את start-bot.bat משם.`n`nלהמשיך בכל זאת מהמיקום הנוכחי?" 'Question' 'YesNo'
  if ($ans -ne 'Yes') { Start-Process explorer.exe "/select,`"$root`""; exit }
}

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
function Add-Log([string]$Text) { Add-Content -LiteralPath $log -Value "[$(Get-Date -Format s)] $Text" -Encoding UTF8 }
Add-Log "setup started in $root"

# Files extracted from a downloaded zip are marked "from the internet"; unmark them so Windows
# doesn't warn every time the shortcuts start a script
Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.Name -notin @('node_modules', 'data', 'instances', '.git') } |
  ForEach-Object { if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force } else { $_ } } |
  Unblock-File -ErrorAction SilentlyContinue

# ---------------- setup window ----------------
$font = New-Object System.Drawing.Font('Segoe UI', 10)
$form = New-Object System.Windows.Forms.Form
$form.Text = "$appName - התקנה"
$form.ClientSize = New-Object System.Drawing.Size(500, 380)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.StartPosition = 'CenterScreen'
$form.RightToLeft = 'Yes'
$form.RightToLeftLayout = $true
$form.Font = $font
$ico = Join-Path $root 'assets\icon.ico'
if (Test-Path $ico) { $form.Icon = New-Object System.Drawing.Icon($ico) }

function New-Label([string]$Text, [int]$Y, [int]$H = 24, [bool]$Bold = $false) {
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $Text
  $l.Location = New-Object System.Drawing.Point(20, $Y)
  $l.Size = New-Object System.Drawing.Size(460, $H)
  if ($Bold) { $l.Font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold) }
  $form.Controls.Add($l)
  return $l
}

[void](New-Label 'התקנה ראשונה של WA-Claude Planner' 16 28 $true)
[void](New-Label 'שלושה שלבים קצרים במחשב הזה. בסוף ייפתח בדפדפן אשף ההגדרה, שבו מחברים את Claude, את Google Calendar ואת WhatsApp.' 50 44)

$steps = @(
  @{ Text = 'Node.js (סביבת ההרצה של התוכנה)'; Label = $null },
  @{ Text = 'רכיבי התוכנה'; Label = $null },
  @{ Text = 'קיצורי דרך בתפריט התחל'; Label = $null }
)
$y = 108
foreach ($s in $steps) { $s.Label = New-Label "○  $($s.Text)" $y; $y += 30 }
$script:current = 0
function Set-Step([int]$I, [string]$Mark) {
  if ($Mark -eq '…') { $script:current = $I }
  $steps[$I].Label.Text = "$Mark  $($steps[$I].Text)"
  [System.Windows.Forms.Application]::DoEvents()
}
if (Test-NodeOk) { Set-Step 0 '✓' }
if (Test-ModulesOk) { Set-Step 1 '✓' }

$chkAuto = New-Object System.Windows.Forms.CheckBox
$chkAuto.Text = 'להפעיל את הבוט אוטומטית כשנכנסים ל-Windows'
$chkAuto.Location = New-Object System.Drawing.Point(20, 206)
$chkAuto.Size = New-Object System.Drawing.Size(460, 26)
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) "$appName.lnk"
$menuLnk = Join-Path ([Environment]::GetFolderPath('Programs')) "$appName.lnk"
# first run: on by default; later (tray menu > shortcuts and autostart): the current choice
$chkAuto.Checked = (-not (Test-Path -LiteralPath $menuLnk)) -or (Test-Path -LiteralPath $startupLnk)
$form.Controls.Add($chkAuto)

$progress = New-Object System.Windows.Forms.ProgressBar
$progress.Location = New-Object System.Drawing.Point(20, 246)
$progress.Size = New-Object System.Drawing.Size(460, 16)
$progress.Style = 'Marquee'
$progress.MarqueeAnimationSpeed = 30
$progress.Visible = $false
$form.Controls.Add($progress)

$status = New-Label '' 270 48
function Set-Status([string]$Text) { $status.Text = $Text; Add-Log $Text; [System.Windows.Forms.Application]::DoEvents() }

$btnGo = New-Object System.Windows.Forms.Button
$btnGo.Text = 'התקנה'
$btnGo.Location = New-Object System.Drawing.Point(20, 330)
$btnGo.Size = New-Object System.Drawing.Size(120, 34)
if ((Test-NodeOk) -and (Test-ModulesOk)) { $btnGo.Text = 'שמירה' }
$form.Controls.Add($btnGo)
$form.AcceptButton = $btnGo

$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = 'ביטול'
$btnCancel.Location = New-Object System.Drawing.Point(150, 330)
$btnCancel.Size = New-Object System.Drawing.Size(100, 34)
$btnCancel.Add_Click({ $form.Close() })
$form.Controls.Add($btnCancel)

$btnLog = New-Object System.Windows.Forms.Button
$btnLog.Text = 'פתיחת הלוג'
$btnLog.Location = New-Object System.Drawing.Point(360, 330)
$btnLog.Size = New-Object System.Drawing.Size(120, 34)
$btnLog.Visible = $false
$btnLog.Add_Click({ Start-Process notepad.exe "`"$log`"" })
$form.Controls.Add($btnLog)

# Runs a command with no window, output appended to setup.log, while the window stays responsive
function Invoke-Hidden([string]$Command) {
  Add-Log "> $Command"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
  $psi.Arguments = "/d /s /c `"$Command >> `"$log`" 2>&1`""
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = $root
  $p = [System.Diagnostics.Process]::Start($psi)
  while (-not $p.HasExited) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
  Add-Log "exit code $($p.ExitCode)"
  return $p.ExitCode
}

function Install-Node {
  if (Test-NodeOk) { return $true }
  if (-not (Find-Node) -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
    Set-Status 'מתקין את Node.js. אם Windows מבקש אישור, לוחצים "כן".'
    [void](Invoke-Hidden 'winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements')
    if (Test-NodeOk) { return $true }
  }
  # no winget, winget failed, or an old Node.js: the official installer from nodejs.org (SHA256-checked)
  Set-Status 'מוריד ומתקין את Node.js מהאתר הרשמי (nodejs.org). אם Windows מבקש אישור, לוחצים "כן".'
  [void](Invoke-Hidden "`"$psExe`" -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $here 'install-node.ps1')`"")
  return (Test-NodeOk)
}

function Install-Modules {
  if (Test-ModulesOk) { return $true }
  Set-Status 'מתקין את רכיבי התוכנה. זה לוקח דקה או שתיים...'
  Use-NodePath
  $npm = Join-Path (Split-Path -Parent (Find-Node)) 'npm.cmd'
  [void](Invoke-Hidden "`"$npm`" ci --omit=dev --no-fund --no-audit")
  return (Test-ModulesOk)
}

function New-Shortcut([string]$Path, [string]$Script, [string]$Extra) {
  $sh = New-Object -ComObject WScript.Shell
  $lnk = $sh.CreateShortcut($Path)
  $lnk.TargetPath = $psExe
  $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File `"$(Join-Path $here $Script)`"$Extra"
  $lnk.WorkingDirectory = $root
  $lnk.IconLocation = "$ico,0"
  $lnk.WindowStyle = 7   # minimized, so no window flashes before PowerShell hides itself
  $lnk.Description = $appName
  $lnk.Save()
}

function Install-Shortcuts {
  Set-Status 'מוסיף קיצורי דרך...'
  New-Shortcut $menuLnk 'tray.ps1' ' -Open'
  New-Shortcut (Join-Path ([Environment]::GetFolderPath('Programs')) "עצירה מלאה של $appName.lnk") 'stop-all.ps1' ''
  if ($chkAuto.Checked) { New-Shortcut $startupLnk 'tray.ps1' '' } else { Remove-Item -LiteralPath $startupLnk -ErrorAction SilentlyContinue }
  return $true
}

function Fail([int]$Step, [string]$Text) {
  $script:busy = $false
  Set-Step $Step '✗'
  $progress.Visible = $false
  Set-Status $Text
  $btnLog.Visible = $true
  $btnGo.Text = 'לנסות שוב'
  $btnGo.Enabled = $true
  $btnCancel.Enabled = $true
  $chkAuto.Enabled = $true
}

$script:busy = $false
$form.Add_FormClosing({ param($s, $e) if ($script:busy) { $e.Cancel = $true } })

$btnGo.Add_Click({
  $script:busy = $true
  $btnGo.Enabled = $false
  $btnCancel.Enabled = $false
  $chkAuto.Enabled = $false
  $btnLog.Visible = $false
  $progress.Visible = $true
  try {
    Set-Step 0 '…'
    if (-not (Install-Node)) { Fail 0 'לא הצלחתי להתקין את Node.js. אפשר להתקין אותו ידנית מ-nodejs.org (גרסת LTS) וללחוץ "לנסות שוב". הפרטים בלוג.'; return }
    Set-Step 0 '✓'
    Set-Step 1 '…'
    if (-not (Install-Modules)) { Fail 1 'התקנת רכיבי התוכנה נכשלה. בודקים את החיבור לאינטרנט ולוחצים "לנסות שוב". הפרטים בלוג.'; return }
    Set-Step 1 '✓'
    Set-Step 2 '…'
    [void](Install-Shortcuts)
    Set-Step 2 '✓'
    Set-Status 'מוכן! פותח את אשף ההגדרה בדפדפן...'
    Start-Tray
    $script:busy = $false
    $script:closer = New-Object System.Windows.Forms.Timer
    $script:closer.Interval = 2500
    $script:closer.Add_Tick({ $script:closer.Stop(); $form.Close() })
    $script:closer.Start()
  } catch {
    Add-Log "error: $($_.Exception.Message)"
    Fail $script:current "משהו השתבש: $($_.Exception.Message)"
  }
})

[void]$form.ShowDialog()
