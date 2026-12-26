# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

#Requires -RunAsAdministrator
# Installs the virtual display driver built by build-native.ps1.
#
# This adds the build's self-signed certificate to the machine's trusted root and
# trusted publisher stores. The matching private key was destroyed at build time.
$ErrorActionPreference = 'Stop'
$build = Join-Path (Split-Path $PSScriptRoot -Parent) 'build'
$cer = "$build\driver\LiteRemoteDisplay.cer"
if (-not (Test-Path $cer)) { throw 'Run "npm run build:native" first (with the WDK installed).' }

& "$PSScriptRoot\uninstall-driver.ps1"  # replaces an earlier build, if any

foreach ($store in 'Root', 'TrustedPublisher') {
    Import-Certificate -FilePath $cer -CertStoreLocation "Cert:\LocalMachine\$store" | Out-Null
}
& "$build\devcon.exe" install "$build\driver\LiteRemoteDisplay.inf" 'Root\LiteRemoteDisplay'
if ($LASTEXITCODE -gt 1) {
    & "$PSScriptRoot\uninstall-driver.ps1"
    throw "Installing the driver failed. Details: $env:windir\INF\setupapi.dev.log"
}
if ($LASTEXITCODE -eq 1) { Write-Warning 'Windows asks for a restart to finish the installation.' }
Write-Host 'LiteRemote virtual display driver installed. Restart LiteRemote to use it.'
