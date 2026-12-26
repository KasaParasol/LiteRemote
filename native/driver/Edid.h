// Copyright 2026 KasaParasol
// Based on VirtualMonitor (https://github.com/KasaParasol/VirtualMonitor)
// SPDX-License-Identifier: Apache-2.0

#pragma once
#include <windows.h>
#include <array>
#include <cstdio>
#include <cstring>

using Edid = std::array<BYTE, 128>;

// The EDID deliberately does not depend on the requested resolution: Windows
// keys its saved display configuration on the EDID, so it must stay identical
// for a client across reconnects. Real modes are reported by the driver.
inline Edid BuildEdid(UINT32 serial, UINT32 connector, UINT32 widthMm, UINT32 heightMm)
{
    Edid e{};
    const BYTE header[] = { 0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00 };
    memcpy(&e[0], header, sizeof(header));

    const UINT16 vendor = (('L' - '@') << 10) | (('R' - '@') << 5) | ('D' - '@');
    e[8] = vendor >> 8;
    e[9] = vendor & 0xFF;
    e[10] = 0x01;                      // product code 0x0001
    memcpy(&e[12], &serial, sizeof(serial));
    e[16] = 1;                         // week
    e[17] = 2026 - 1990;               // year
    e[18] = 1;                         // EDID 1.4
    e[19] = 4;
    e[20] = 0xA0;                      // digital, 8 bpc
    e[21] = static_cast<BYTE>(min(255u, (widthMm + 5) / 10));
    e[22] = static_cast<BYTE>(min(255u, (heightMm + 5) / 10));
    e[23] = 120;                       // gamma 2.2
    e[24] = 0x06;                      // sRGB, preferred timing present
    const BYTE srgb[] = { 0xEE, 0x91, 0xA3, 0x54, 0x4C, 0x99, 0x26, 0x0F, 0x50, 0x54 };
    memcpy(&e[25], srgb, sizeof(srgb));
    memset(&e[38], 0x01, 16);          // no standard timings

    // Placeholder 1080p60 timing; also carries the physical size in mm.
    const BYTE timing[] = { 0x02, 0x3A, 0x80, 0x18, 0x71, 0x38, 0x2D, 0x40, 0x58,
                            0x2C, 0x45, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1E };
    memcpy(&e[54], timing, sizeof(timing));
    e[66] = widthMm & 0xFF;
    e[67] = heightMm & 0xFF;
    e[68] = static_cast<BYTE>(((widthMm >> 8) << 4) | ((heightMm >> 8) & 0x0F));

    char text[14];
    // Monitor name, exactly 13 chars. src/main/monitors.js recognizes the
    // virtual displays by it (Electron reports it as the display's label).
    e[75] = 0xFC;
    sprintf_s(text, "LiteRemote %02u", connector % 100);
    memcpy(&e[77], text, 13);
    e[93] = 0xFF;                      // serial number string
    sprintf_s(text, "%08X\n    ", serial);
    memcpy(&e[95], text, 13);
    e[111] = 0x10;                     // unused descriptor

    BYTE sum = 0;
    for (size_t i = 0; i < 127; i++) sum = static_cast<BYTE>(sum + e[i]);
    e[127] = static_cast<BYTE>(0 - sum);
    return e;
}

inline UINT32 EdidSerial(const void* data)
{
    UINT32 serial;
    memcpy(&serial, static_cast<const BYTE*>(data) + 12, sizeof(serial));
    return serial;
}
