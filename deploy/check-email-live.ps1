# Finds out why the live backend cannot send email. Changes nothing.
#
#   powershell -ExecutionPolicy Bypass -File ".\deploy\check-email-live.ps1"
#
# Run it ON THE LIVE SERVER. Passwords are never printed, only whether they
# are set. To check another backend folder: -Live "D:\path\to\Backend"

param(
    [string]$Live = 'C:\inetpub\wwwroot\Node_VideoCallNew\Backend'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Live)) { throw "Backend folder not found: $Live  (are you on the live server?)" }
Write-Host "Checking email for the backend in $Live`n"

# 1. Which .env file decides each mail setting (same order as the app:
#    .env.production, then .env.local, then .env; the first one wins).
$files = '.env.production', '.env.local', '.env' | ForEach-Object { Join-Path $Live $_ } | Where-Object { Test-Path $_ }
if (-not $files) { Write-Host "[X] No .env file at all in $Live" -ForegroundColor Red }
$keys = 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'SMTP_SERVICE', 'SMTP_HOST', 'SMTP_PORT'
Write-Host "1) Mail settings"
foreach ($k in $keys) {
    $found = $null
    foreach ($f in $files) {
        $line = Get-Content $f | Where-Object { $_ -match "^\s*$k\s*=" } | Select-Object -First 1
        if ($line) { $found = @{ File = Split-Path $f -Leaf; Value = ($line -replace "^\s*$k\s*=\s*", '').Trim() }; break }
    }
    if (-not $found) {
        $need = $k -in 'SMTP_USER', 'SMTP_PASS'
        Write-Host ("   {0,-12} not set{1}" -f $k, $(if ($need) { '   <-- REQUIRED' } else { '' })) -ForegroundColor $(if ($need) { 'Red' } else { 'Gray' })
        continue
    }
    $v = $found.Value
    $show = if ($k -eq 'SMTP_PASS') { "set, $($v.Length) characters" } else { $v }
    $warn = @()
    if ($v -eq '' -or $v -match '^(replace-with.*|your-.*|change-?me|secret|password)$') { $warn += 'EMPTY OR PLACEHOLDER' }
    Write-Host ("   {0,-12} {1}  (from {2}){3}" -f $k, $show, $found.File, $(if ($warn) { '   <-- ' + ($warn -join ', ') } else { '' })) `
        -ForegroundColor $(if ($warn) { 'Yellow' } else { 'Green' })
}

# 2. Can this server reach Gmail at all?
Write-Host "`n2) Network to smtp.gmail.com"
foreach ($p in 465, 587) {
    $ok = (Test-NetConnection smtp.gmail.com -Port $p -WarningAction SilentlyContinue).TcpTestSucceeded
    Write-Host ("   port {0}: {1}" -f $p, $(if ($ok) { 'open' } else { 'BLOCKED' })) -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
}

# 3. Log in to Gmail with exactly the settings the app uses.
Write-Host "`n3) Gmail login test (same code and settings as the app)"
$js = @'
const path = require('path');
const dotenv = require('dotenv');
for (const f of ['.env.production', '.env.local', '.env']) dotenv.config({ path: path.join(process.cwd(), f), quiet: true });
const { createTransport } = require('nodemailer');
const user = (process.env.SMTP_USER || '').trim(), pass = (process.env.SMTP_PASS || '').trim();
const host = (process.env.SMTP_HOST || '').trim(), port = Number((process.env.SMTP_PORT || '').trim() || 0);
const auth = { user, pass };
const t = host || port
  ? createTransport({ host: host || 'smtp.gmail.com', port: port || 465, secure: (port || 465) === 465, requireTLS: (port || 465) !== 465, auth })
  : createTransport({ service: (process.env.SMTP_SERVICE || '').trim() || 'Gmail', auth });
t.verify()
  .then(() => { console.log('   OK - Gmail accepted the login for ' + user); process.exit(0); })
  .catch(e => { console.log('   FAILED - ' + [e.code, e.responseCode, e.message].filter(Boolean).join(' ')); process.exit(1); });
'@
Push-Location $Live
try { $js | node - } finally { Pop-Location }
$loginOk = $LASTEXITCODE -eq 0

# 4. What the running app said at its last start.
Write-Host "`n4) Last startup message from pm2"
try {
    $log = pm2 logs Backend-InfyMeet-5083 --lines 300 --nostream 2>$null | Select-String 'Email: ' | Select-Object -Last 1
    if ($log) { Write-Host "   $($log.Line.Trim())" } else { Write-Host '   (no "Email:" line yet: deploy the latest build and restart)' -ForegroundColor Yellow }
} catch { Write-Host '   (could not read pm2 logs: run PowerShell as administrator)' -ForegroundColor Yellow }

Write-Host "`nWhat to do"
if ($loginOk) {
    Write-Host "   Gmail login works here. If the app still fails, restart it so it reloads .env:"
    Write-Host "   pm2 restart Backend-InfyMeet-5083 --update-env"
} else {
    Write-Host "   EAUTH / 535 / missing credentials: copy SMTP_USER and SMTP_PASS from your PC's .env into the"
    Write-Host "     file shown in step 1 (the one that wins), save, then: pm2 restart Backend-InfyMeet-5083 --update-env"
    Write-Host "   ETIMEDOUT / ECONNREFUSED / ESOCKET with port 465 BLOCKED but 587 open: add to that file"
    Write-Host "     SMTP_HOST=smtp.gmail.com and SMTP_PORT=587, then restart as above."
    Write-Host "   Both ports BLOCKED: ask the hosting provider to allow outgoing traffic to smtp.gmail.com:465/587."
}
