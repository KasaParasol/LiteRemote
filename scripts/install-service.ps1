# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

#Requires -Version 7
#Requires -RunAsAdministrator

# Installs LiteRemote as a Windows service that starts with Windows:
#   - copies the app to <InstallDir> (default: C:\Program Files\LiteRemote), where only
#     administrators can change it, since it will run with administrator rights;
#   - creates a self-signed certificate there for https (unless -Http);
#   - reserves the port so that Windows does not hand it out to other programs, and
#     opens it in Windows Defender Firewall for private and domain networks;
#   - registers and starts the "LiteRemote" service. It starts the app, in the
#     notification area, for whoever signs in at this PC, with their administrator
#     rights, so that elevated windows can be operated too. For administrators it also
#     shows and operates UAC prompts and the lock screen (see native/service).
# Run it again to update an installation, e.g. after git pull and a new build.
#
#   pwsh -File scripts/install-service.ps1 [-Port 65432] [-InstallDir <folder>] [-Http] [-NewCertificate]
#
# Needs a build first: npm install, then npm run build:native.
param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 65432,
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'LiteRemote'),
    [switch]$Http,            # serve plain http, without a certificate
    [switch]$NewCertificate   # replace the certificate, e.g. after the PC's address changed
)
$ErrorActionPreference = 'Stop'
$ServiceName = 'LiteRemote'
$root = Split-Path $PSScriptRoot -Parent
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

# ---------------------------------------------------------------- what is needed

$required = @(
    'build\tilecast.exe', 'build\inputctl.exe', 'build\literemote-service.exe',
    'node_modules\electron\dist\electron.exe', 'package.json', 'src\main\index.js'
)
$missing = $required | Where-Object { -not (Test-Path (Join-Path $root $_)) }
if ($missing) {
    throw "Missing: $($missing -join ', '). Run 'npm install' and 'npm run build:native' first."
}

$recordPath = Join-Path $InstallDir 'install.json'
$previous = if (Test-Path $recordPath) { Get-Content $recordPath -Raw | ConvertFrom-Json } else { $null }

# ---------------------------------------------------------------- stop the old one

$service = Get-Service $ServiceName -ErrorAction SilentlyContinue
if ($service) {
    Write-Host "Stopping the installed service to update it..."
    if ($service.Status -ne 'Stopped') { Stop-Service $ServiceName -Force }
    (Get-Service $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
}
# The app and its helpers may still be closing.
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$InstallDir\", [StringComparison]::OrdinalIgnoreCase) } |
    Stop-Process -Force -ErrorAction SilentlyContinue

# ---------------------------------------------------------------- the port

function Get-ExcludedRanges {
    netsh int ipv4 show excludedportrange protocol=tcp |
        Select-String '^\s*(\d+)\s+(\d+)' |
        ForEach-Object { [pscustomobject]@{ Start = [int]$_.Matches[0].Groups[1].Value; End = [int]$_.Matches[0].Groups[2].Value } }
}
$ours = $previous -and $previous.reservedPort -eq $Port
$excluded = Get-ExcludedRanges | Where-Object { $_.Start -le $Port -and $Port -le $_.End }
if ($excluded -and -not ($ours -and $excluded.Start -eq $Port -and $excluded.End -eq $Port)) {
    throw "Port $Port is reserved by another program ($($excluded.Start)-$($excluded.End)). Choose another with -Port."
}
$listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
    $owner = (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    throw "Port $Port is in use by $owner (process $($listener.OwningProcess)). Choose another with -Port."
}

# ---------------------------------------------------------------- copy the app

Write-Host "Copying the app to $InstallDir ..."
New-Item -ItemType Directory -Force $InstallDir | Out-Null
foreach ($folder in 'src', 'node_modules', 'scripts') {
    robocopy (Join-Path $root $folder) (Join-Path $InstallDir $folder) /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying $folder failed (robocopy exit code $LASTEXITCODE)" }
}
New-Item -ItemType Directory -Force (Join-Path $InstallDir 'build') | Out-Null
Copy-Item (Join-Path $root 'build\*.exe') (Join-Path $InstallDir 'build') -Force
foreach ($file in 'package.json', 'LICENSE', 'README.md') {
    if (Test-Path (Join-Path $root $file)) { Copy-Item (Join-Path $root $file) $InstallDir -Force }
}

# ---------------------------------------------------------------- certificate

$certDir = Join-Path $InstallDir 'certs'
if (-not $Http) {
    if ($NewCertificate -or -not (Test-Path (Join-Path $certDir 'server.crt'))) {
        & (Join-Path $root 'scripts\generate-cert.ps1') -OutDir $certDir -Force
    } else {
        Write-Host "Keeping the certificate in $certDir (use -NewCertificate to replace it)."
    }
}

# ---------------------------------------------------------------- port reservation and firewall

if (-not $ours) {
    if ($previous -and $previous.reservedPort) {
        netsh int ipv4 delete excludedportrange protocol=tcp startport=$($previous.reservedPort) numberofports=1 store=persistent | Out-Null
    }
    netsh int ipv4 add excludedportrange protocol=tcp startport=$Port numberofports=1 store=persistent | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not reserve port $Port (netsh exit code $LASTEXITCODE)" }
}

$electron = Join-Path $InstallDir 'node_modules\electron\dist\electron.exe'
Get-NetFirewallRule -Group $ServiceName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$rule = @{ Group = $ServiceName; Direction = 'Inbound'; Action = 'Allow'; Profile = 'Private', 'Domain'; Program = $electron }
New-NetFirewallRule @rule -DisplayName "LiteRemote (TCP $Port)" -Protocol TCP -LocalPort $Port | Out-Null
# WebRTC connects over UDP on ports it picks itself.
New-NetFirewallRule @rule -DisplayName 'LiteRemote (WebRTC UDP)' -Protocol UDP | Out-Null

# ---------------------------------------------------------------- service

$serviceExe = Join-Path $InstallDir 'build\literemote-service.exe'
$arguments = @($electron, $InstallDir, '--port', "$Port", '--hidden') + $(if ($Http) { '--http' } else { @() })
$binaryPath = (@($serviceExe) + $arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
if (Get-Service $ServiceName -ErrorAction SilentlyContinue) {
    sc.exe config $ServiceName binPath= $binaryPath start= auto | Out-Null
    if ($LASTEXITCODE) { throw "Configuring the service failed (sc.exe exit code $LASTEXITCODE)" }
} else {
    New-Service -Name $ServiceName -BinaryPathName $binaryPath -DisplayName 'LiteRemote' -StartupType Automatic `
        -Description 'Starts LiteRemote (remote desktop in the browser) for the user signed in at this PC.' | Out-Null
}
# Restart the service itself if it ever fails.
sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/60000 | Out-Null

[ordered]@{ port = $Port; reservedPort = $Port; http = [bool]$Http; installedFrom = $root; installedAt = (Get-Date).ToString('o') } |
    ConvertTo-Json | Set-Content $recordPath

Start-Service $ServiceName
$scheme = if ($Http) { 'http' } else { 'https' }
Write-Host ''
Write-Host "Installed and started the LiteRemote service."
Write-Host "  Open ${scheme}://<this PC's address>:$Port/ on the other device."
Write-Host "  The app runs in the notification area of whoever is signed in; its log is in $env:ProgramData\LiteRemote\app.log."
Write-Host "  To remove it: pwsh -File scripts/uninstall-service.ps1"
