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

# 3b. Settings. The live folder keeps its own env files, so a setting the code
# started reading from the environment (SMTP, SMS, ...) is simply absent there
# and that feature fails on live only. Fill in what is missing or still a
# template placeholder from the repo's .env. A real live value is never
# replaced, and only key names are printed, never values.
Write-Host "3b   Checking live settings"
function Read-EnvFile([string]$path) {
    $map = [ordered]@{}
    if (Test-Path $path) {
        foreach ($line in Get-Content $path) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
                $map[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
            }
        }
    }
    return $map
}
function Test-Placeholder([string]$value) {
    return [string]::IsNullOrWhiteSpace($value) -or
        $value -match '^(replace-with.*|your-.*|change-?me|secret|password|no-reply@example\.com|.*@example\.com)$'
}

$repoEnv = Read-EnvFile (Join-Path $repo '.env')
# Same order Nest's ConfigModule reads them in: the first file that sets a key wins.
$liveFiles = @('.env.production', '.env.local', '.env') | ForEach-Object { Join-Path $live $_ }
$liveEnvs = @{}
foreach ($f in $liveFiles) { $liveEnvs[$f] = Read-EnvFile $f }

# Features that fail on live without these.
$needed = @('SMTP_USER', 'SMTP_PASS', 'SMS_ACCESS_KEY', 'JWT_SECRET', 'DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASS',
            'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'WHATSAPP_API_KEY')
$filled = @(); $stillMissing = @()
foreach ($key in $needed) {
    # Which live file decides this key, and with what value?
    $decidingFile = $null
    foreach ($f in $liveFiles) { if ($liveEnvs[$f].Contains($key)) { $decidingFile = $f; break } }
    $liveValue = if ($decidingFile) { $liveEnvs[$decidingFile][$key] } else { '' }
    if (-not (Test-Placeholder $liveValue)) { continue }

    $repoValue = if ($repoEnv.Contains($key)) { $repoEnv[$key] } else { '' }
    if (Test-Placeholder $repoValue) { $stillMissing += $key; continue }

    $target = if ($decidingFile) { $decidingFile } else { Join-Path $live '.env' }
    if (Test-Path $target) {
        $lines = @(Get-Content $target)
        $pattern = '^\s*' + [regex]::Escape($key) + '\s*='
        if ($lines | Where-Object { $_ -match $pattern }) {
            $lines = $lines | ForEach-Object { if ($_ -match $pattern) { "$key=$repoValue" } else { $_ } }
        } else {
            $lines += "$key=$repoValue"
        }
    } else {
        $lines = @("$key=$repoValue")
    }
    # UTF-8 without a BOM: a BOM would glue itself to the first key's name.
    [System.IO.File]::WriteAllLines($target, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
    $filled += "$key ($(Split-Path $target -Leaf))"
}
if ($filled.Count) { Write-Host ("     Filled in: " + ($filled -join ', ')) } else { Write-Host "     Nothing to fill in." }
if ($stillMissing.Count) {
    Write-Warning ("Not set on live or in $repo\.env: " + ($stillMissing -join ', ') +
        ". Add them to $live\.env by hand; the features that use them will fail until then.")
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
