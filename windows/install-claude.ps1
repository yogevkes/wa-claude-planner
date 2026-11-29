# Installs Claude Code with Anthropic's official native installer (per user, no admin rights).
# Used by install-prereqs.bat and by the settings page ("Install Claude Code").
# The installer script is saved to a temp file and run from there, instead of the usual one-liner
# that pipes the download straight into Invoke-Expression: antivirus heuristics flag that pattern
# (Defender: Trojan:Script/Wacatac.B!ml), and this does the same thing.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest very slow
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$installer = Join-Path $env:TEMP 'claude-code-install.ps1'
Write-Host 'Downloading the Claude Code installer from claude.ai ...'
Invoke-WebRequest 'https://claude.ai/install.ps1' -OutFile $installer -UseBasicParsing
try {
  & $installer
} finally {
  Remove-Item $installer -ErrorAction SilentlyContinue
}
