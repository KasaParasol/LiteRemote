# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

#Requires -RunAsAdministrator
# Removes everything install-driver.ps1 added: device, driver package and certificate.
$ErrorActionPreference = 'Stop'
$subject = 'CN=LiteRemote local driver build'

Get-PnpDevice -Class Display -ErrorAction SilentlyContinue |
    Where-Object { $_.HardwareID -contains 'Root\LiteRemoteDisplay' } |
    ForEach-Object { pnputil /remove-device $_.InstanceId }

Get-WindowsDriver -Online |
    Where-Object { $_.ProviderName -eq 'LiteRemote' -and (Split-Path $_.OriginalFileName -Leaf) -eq 'literemotedisplay.inf' } |
    ForEach-Object { pnputil /delete-driver $_.Driver /uninstall /force }

foreach ($store in 'Root', 'TrustedPublisher') {
    Get-ChildItem "Cert:\LocalMachine\$store" | Where-Object Subject -eq $subject | Remove-Item
}
Write-Host 'LiteRemote virtual display driver removed.'
