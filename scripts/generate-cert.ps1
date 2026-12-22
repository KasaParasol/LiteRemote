# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

# Creates a self-signed certificate for serving LiteRemote over https:
#   <OutDir>\server.crt   certificate (PEM); also what a client can install to trust it
#   <OutDir>\server.cer   the same certificate (DER), which phones install more easily
#   <OutDir>\server.key   private key (PEM, unencrypted): keep it to this PC
# It is valid for localhost, this PC's name and its current IPv4 addresses. After the
# address changes (e.g. a new DHCP lease), run it again with -Force.
#
#   pwsh -File scripts/generate-cert.ps1 [-OutDir certs] [-Force] [-Names extra.example,10.0.0.5]
param(
    [string]$OutDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'certs'),
    [string[]]$Names = @(),
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required (pwsh)' }

$crt = Join-Path $OutDir 'server.crt'
$key = Join-Path $OutDir 'server.key'
if ((Test-Path $crt) -and -not $Force) {
    Write-Host "$crt already exists. Use -Force to replace it."
    return
}
New-Item -ItemType Directory -Force $OutDir | Out-Null

$addresses = @('127.0.0.1') + @(Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne '127.0.0.1' } |
    ForEach-Object IPAddress)
$dnsNames = @('localhost', [Environment]::MachineName)
foreach ($name in $Names) {
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($name, [ref]$ip)) { $addresses += $name } else { $dnsNames += $name }
}

Add-Type -AssemblyName System.Security.Cryptography
$X509 = [System.Security.Cryptography.X509Certificates.X509Certificate2]
$ecdsa = [System.Security.Cryptography.ECDsa]::Create([System.Security.Cryptography.ECCurve+NamedCurves]::nistP256)
$request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=LiteRemote ($([Environment]::MachineName))", $ecdsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256)

$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
foreach ($name in $dnsNames | Select-Object -Unique) { $san.AddDnsName($name) }
foreach ($address in $addresses | Select-Object -Unique) { $san.AddIpAddress([System.Net.IPAddress]::Parse($address)) }
$request.CertificateExtensions.Add($san.Build())
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
$serverAuth = [System.Security.Cryptography.OidCollection]::new()
[void]$serverAuth.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($serverAuth, $false))
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension]::new($request.PublicKey, $false))

# Apple devices refuse server certificates valid for more than 825 days.
$now = [DateTimeOffset]::UtcNow.AddMinutes(-5)
$certificate = $request.CreateSelfSigned($now, $now.AddDays(820))

Set-Content -Path $crt -Value $certificate.ExportCertificatePem() -NoNewline
[System.IO.File]::WriteAllBytes((Join-Path $OutDir 'server.cer'), $certificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
Set-Content -Path $key -Value $ecdsa.ExportPkcs8PrivateKeyPem() -NoNewline

# Only administrators, SYSTEM and the current user may read the key.
$acl = Get-Acl $key
$acl.SetAccessRuleProtection($true, $false)
foreach ($identity in @('BUILTIN\Administrators', 'NT AUTHORITY\SYSTEM', [System.Security.Principal.WindowsIdentity]::GetCurrent().Name)) {
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'Allow'))
}
Set-Acl $key $acl

Write-Host "Created $crt and $key"
Write-Host "  names:     $($dnsNames -join ', ')"
Write-Host "  addresses: $($addresses -join ', ')"
Write-Host "  SHA-256:   $($certificate.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256))"
