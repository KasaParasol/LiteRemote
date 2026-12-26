// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Contract between the LiteRemote indirect display driver and displayctl.exe.
// Modeled on VirtualMonitor (https://github.com/KasaParasol/VirtualMonitor), with
// its own interface GUID and hardware id so that both can be installed at once.
#pragma once
#include <windows.h>
#include <winioctl.h>

// {06A30F34-813A-4D8C-9C20-C574E319D23B}
static const GUID GUID_DEVINTERFACE_LRDISPLAY =
    { 0x06a30f34, 0x813a, 0x4d8c, { 0x9c, 0x20, 0xc5, 0x74, 0xe3, 0x19, 0xd2, 0x3b } };

#define LRD_MAX_MONITORS 16  // MAX_CLIENTS in src/main/clients.js

#define IOCTL_LRD_ADD    CTL_CODE(FILE_DEVICE_UNKNOWN, 0x900, METHOD_BUFFERED, FILE_READ_ACCESS | FILE_WRITE_ACCESS)
#define IOCTL_LRD_REMOVE CTL_CODE(FILE_DEVICE_UNKNOWN, 0x901, METHOD_BUFFERED, FILE_READ_ACCESS | FILE_WRITE_ACCESS)

// ConnectorIndex, Serial, ContainerId and the physical size identify a monitor
// to Windows. Keep them constant per client so that the desktop position and
// scaling Windows remembers are restored on reconnect. The mode may change.
// The connector also names the monitor ("LiteRemote 03"), which is how the host
// application finds it among the displays.
struct LRD_ADD_REQUEST
{
    UINT32 ConnectorIndex;  // < LRD_MAX_MONITORS
    UINT32 Serial;          // non-zero, unique
    GUID   ContainerId;
    UINT32 WidthMm;
    UINT32 HeightMm;
    UINT32 Width;
    UINT32 Height;
    UINT32 RefreshHz;
};

struct LRD_ADD_RESPONSE
{
    LUID   AdapterLuid;
    UINT32 TargetId;
};

struct LRD_REMOVE_REQUEST
{
    UINT32 Serial;
};
