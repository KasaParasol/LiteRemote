# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

#Requires -RunAsAdministrator

# Removes what scripts/install-service.ps1 set up: the LiteRemote service, its
# firewall rules, its port reservation and the installed copy of the app.
# With -RemoveData also the log (%ProgramData%\LiteRemote) and this user's
# registered devices and settings (%APPDATA%\LiteRemote).
#
#   powershell -File scripts/uninstall-service.ps1 [-InstallDir <folder>] [-RemoveData]
param(
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'LiteRemote'),
    [switch]$RemoveData
)
$ErrorActionPreference = 'Stop'
$ServiceName = 'LiteRemote'
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$recordPath = Join-Path $InstallDir 'install.json'
$record = if (Test-Path $recordPath) { Get-Content $recordPath -Raw | ConvertFrom-Json } else { $null }

$service = Get-Service $ServiceName -ErrorAction SilentlyContinue
if ($service) {
    if ($service.Status -ne 'Stopped') {
        Write-Host 'Stopping the service...'
        Stop-Service $ServiceName -Force
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    }
    sc.exe delete $ServiceName | Out-Null
    if ($LASTEXITCODE) { throw "Deleting the service failed (sc.exe exit code $LASTEXITCODE)" }
    Write-Host 'Removed the service.'
} else {
    Write-Host 'The service is not installed.'
}

# The app and its helpers may still be closing.
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$InstallDir\", [StringComparison]::OrdinalIgnoreCase) } |
    Stop-Process -Force -ErrorAction SilentlyContinue

$rules = Get-NetFirewallRule -Group $ServiceName -ErrorAction SilentlyContinue
if ($rules) {
    $rules | Remove-NetFirewallRule
    Write-Host 'Removed the firewall rules.'
}

if ($record -and $record.reservedPort) {
    netsh int ipv4 delete excludedportrange protocol=tcp startport=$($record.reservedPort) numberofports=1 store=persistent | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Host "Released port $($record.reservedPort)." }
    else { Write-Warning "Could not release port $($record.reservedPort); see 'netsh int ipv4 show excludedportrange protocol=tcp'." }
}

if (Test-Path $InstallDir) {
    Start-Sleep -Milliseconds 500 # let the processes let go of their files
    Remove-Item $InstallDir -Recurse -Force
    Write-Host "Removed $InstallDir."
}

if ($RemoveData) {
    foreach ($folder in (Join-Path $env:ProgramData 'LiteRemote'), (Join-Path $env:APPDATA 'LiteRemote')) {
        if (Test-Path $folder) {
            Remove-Item $folder -Recurse -Force
            Write-Host "Removed $folder."
        }
    }
} else {
    Write-Host "Kept the log ($env:ProgramData\LiteRemote) and registered devices ($env:APPDATA\LiteRemote); use -RemoveData to remove them too."
}
