# Puts the backend build (dist) live on this server and restarts it.
#
#   powershell -ExecutionPolicy Bypass -File ".\deploy\deploy-live.ps1"
#
# Run it from PowerShell opened with "Run as administrator".
# Build first with `npm run build`. The live folder keeps its own .env and
# web.config; package.json and package-lock.json are copied and installed. A backup of what was live is taken first, and
# the last line printed says how to put it back.

$ErrorActionPreference = 'Stop'

# PM2 on this server runs as Administrator; without it `pm2 restart` fails with EPERM.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    throw "Open PowerShell with 'Run as administrator' and run this again. Nothing was changed."
}

$repo       = Split-Path -Parent $PSScriptRoot
$dist       = Join-Path $repo 'dist'
$live       = 'C:\inetpub\wwwroot\Node_VideoCallNew\Backend'
$pm2Name    = 'Backend-InfyMeet-5083'
$backupRoot = Join-Path $env:USERPROFILE 'InfyMeet_backups'

if (-not (Test-Path (Join-Path $dist 'main.js'))) {
    throw "No build in $dist. Run 'npm run build' in $repo first."
}
if (-not (Select-String -Path (Join-Path $dist 'signaling\signaling.gateway.js') -Pattern 'isHostKey' -Quiet)) {
    throw "The build in $dist is an old one (no host keys). Run 'npm run build' in $repo first."
}

# 1. Back up what is live now (everything except node_modules).
$backup = Join-Path $backupRoot ("Backend_" + (Get-Date -Format 'yyyyMMdd_HHmmss'))
Write-Host "1/4 Backing up the live backend to $backup"
robocopy $live $backup /E /XD node_modules /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Backup failed (robocopy exit code $LASTEXITCODE). Nothing was changed." }

# 2. Copy the new build over it. Files only in the live folder are left alone.
Write-Host "2/4 Copying the new build into $live"
robocopy $dist $live /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copy failed (robocopy exit code $LASTEXITCODE). Restore from $backup." }

# 3. The same packages the build was made with.
Write-Host "3/4 Installing packages"
Copy-Item (Join-Path $repo 'package.json'), (Join-Path $repo 'package-lock.json') $live -Force
Push-Location $live
try {
    npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed. Restore from $backup." }
} finally {
    Pop-Location
}

# 4. Restart and check that the new code is what is running.
Write-Host "4/4 Restarting $pm2Name"
pm2 restart $pm2Name
if ($LASTEXITCODE -ne 0) { throw "pm2 restart failed." }
Start-Sleep -Seconds 6

$hostKeys = Select-String -Path (Join-Path $live 'signaling\signaling.gateway.js') -Pattern 'isHostKey' -Quiet
$googleOk = Select-String -Path (Join-Path $live 'auth\auth.controller.js') -Pattern 'google-success/#' -Quiet
$listening = [bool](Get-NetTCPConnection -LocalPort 5083 -State Listen -ErrorAction SilentlyContinue)

Write-Host ""
Write-Host ("New code in place : " + ($(if ($hostKeys -and $googleOk) { 'yes' } else { 'NO' })))
Write-Host ("API listening 5083: " + ($(if ($listening) { 'yes' } else { 'NO - check: pm2 logs ' + $pm2Name + ' --lines 50' })))
Write-Host ""
Write-Host "To undo: robocopy `"$backup`" `"$live`" /E ; pm2 restart $pm2Name"
