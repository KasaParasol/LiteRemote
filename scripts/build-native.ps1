# Copyright 2026 KasaParasol
# SPDX-License-Identifier: Apache-2.0

# Builds tilecast.exe, inputctl.exe, winwatch.exe, displayctl.exe and literemote-service.exe into .\build,
# and, if the WDK is installed, the virtual display driver package into .\build\driver. Does not install anything.
# Needs Visual Studio 2022 (C++) and the Windows SDK; the driver also needs the WDK 10.0.26100.
$ErrorActionPreference = 'Stop'
$root  = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root 'build'
$obj   = Join-Path $build 'obj'
$pkg   = Join-Path $build 'driver'
$kit   = "${env:ProgramFiles(x86)}\Windows Kits\10"
$sdk   = '10.0.26100.0'
$umdf  = '2.25'
$iddcx = '1.4'
$withDriver = Test-Path "$kit\Include\$sdk\um\iddcx\$iddcx\IddCx.h"

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio with the C++ tools was not found' }

function Invoke-Checked([string]$what, [scriptblock]$command) {
    & $command
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}

New-Item -ItemType Directory -Force "$obj\tilecast", "$obj\inputctl", "$obj\winwatch", "$obj\service", "$obj\displayctl", "$obj\driver" | Out-Null

# Import the compiler environment.
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && set" | ForEach-Object {
    if ($_ -match '^(INCLUDE|LIB|LIBPATH|PATH)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
}

$common = '/nologo', '/std:c++17', '/EHsc', '/O2', '/MT', '/W4', '/Zi', '/DUNICODE', '/D_UNICODE', '/DWIN32_LEAN_AND_MEAN'

Invoke-Checked 'Compiling tilecast' {
    cl @common /permissive- /bigobj "/Fo$obj\tilecast\" "/Fd$obj\tilecast\" "$root\native\tilecast\tilecast.cpp" "/Fe$build\tilecast.exe" `
        /link /INCREMENTAL:NO "/PDB:$obj\tilecast.pdb" d3d11.lib dxgi.lib d3dcompiler.lib ole32.lib oleaut32.lib windowscodecs.lib user32.lib gdi32.lib winmm.lib dwmapi.lib windowsapp.lib
}
Invoke-Checked 'Compiling inputctl' {
    cl @common "/Fo$obj\inputctl\" "/Fd$obj\inputctl\" "$root\native\inputctl\inputctl.cpp" "/Fe$build\inputctl.exe" `
        /link /INCREMENTAL:NO "/PDB:$obj\inputctl.pdb" user32.lib dwmapi.lib
}
Invoke-Checked 'Compiling winwatch' {
    cl @common "/Fo$obj\winwatch\" "/Fd$obj\winwatch\" "$root\native\winwatch\winwatch.cpp" "/Fe$build\winwatch.exe" `
        /link /INCREMENTAL:NO "/PDB:$obj\winwatch.pdb" user32.lib dwmapi.lib
}
Invoke-Checked 'Compiling literemote-service' {
    cl @common "/Fo$obj\service\" "/Fd$obj\service\" "$root\native\service\literemote-service.cpp" "/Fe$build\literemote-service.exe" `
        /link /INCREMENTAL:NO "/PDB:$obj\service.pdb" advapi32.lib wtsapi32.lib userenv.lib shell32.lib ole32.lib
}
Invoke-Checked 'Compiling displayctl' {
    cl @common "/Fo$obj\displayctl\" "/Fd$obj\displayctl\" "$root\native\displayctl\displayctl.cpp" "/Fe$build\displayctl.exe" `
        /link /INCREMENTAL:NO "/PDB:$obj\displayctl.pdb" cfgmgr32.lib ole32.lib user32.lib
}
Write-Host "Built tilecast.exe, inputctl.exe, winwatch.exe, displayctl.exe and literemote-service.exe in $build"

if (-not $withDriver) {
    Write-Warning "WDK $sdk was not found under $kit; the virtual display driver is not built (the rest works without it)"
    return
}

# The virtual display driver (from VirtualMonitor), signed with a throwaway certificate.
if (Test-Path $pkg) { Remove-Item $pkg -Recurse -Force }
New-Item -ItemType Directory -Force $pkg | Out-Null
Invoke-Checked 'Compiling the driver' {
    cl @common /LD /DUMDF_VERSION_MAJOR=2 /DUMDF_VERSION_MINOR=25 /DUMDF_MINIMUM_VERSION_REQUIRED=25 `
        /DIDDCX_VERSION_MAJOR=1 /DIDDCX_VERSION_MINOR=4 /DIDDCX_MINIMUM_VERSION_REQUIRED=4 `
        /wd4324 "/Fo$obj\driver\" "/Fd$obj\driver\" `
        "/I$kit\Include\wdf\umdf\$umdf" "/I$kit\Include\$sdk\um\iddcx\$iddcx" `
        "$root\native\driver\Driver.cpp" "/Fe$pkg\LiteRemoteDisplay.dll" `
        /link /INCREMENTAL:NO "/PDB:$obj\LiteRemoteDisplay.pdb" "/IMPLIB:$obj\LiteRemoteDisplay.lib" /SUBSYSTEM:WINDOWS `
        "$kit\Lib\wdf\umdf\x64\$umdf\WdfDriverStubUm.lib" "$kit\Lib\$sdk\um\x64\iddcx\$iddcx\iddcxstub.lib" `
        ntdll.lib d3d11.lib dxgi.lib avrt.lib OneCoreUAP.lib
}
Copy-Item "$root\native\driver\LiteRemoteDisplay.inf" $pkg
Copy-Item "$kit\Tools\$sdk\x64\devcon.exe" $build  # creates the device node at install time
Invoke-Checked 'Creating the catalog' { & "$kit\bin\$sdk\x86\Inf2Cat.exe" /driver:$pkg /os:10_X64 /uselocaltime }

# Sign with a throwaway certificate. Its private key is destroyed right after
# signing, so trusting the certificate at install time can never be used to
# vouch for anything but this exact build.
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=LiteRemote local driver build' `
    -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddYears(10)
try {
    # The catalog holds the hashes of the DLL and the INF, so signing it covers all files.
    Invoke-Checked 'Signing' { & "$kit\bin\$sdk\x64\signtool.exe" sign /q /fd SHA256 /sha1 $cert.Thumbprint "$pkg\LiteRemoteDisplay.cat" }
    Export-Certificate -Cert $cert -FilePath "$pkg\LiteRemoteDisplay.cer" | Out-Null
} finally {
    Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey
    Remove-Item "Cert:\CurrentUser\CA\$($cert.Thumbprint)" -ErrorAction SilentlyContinue
}
Write-Host "Built the virtual display driver in $pkg (install it with npm run driver:install)"
