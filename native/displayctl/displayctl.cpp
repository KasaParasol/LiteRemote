// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// displayctl: owns the driver handle and plugs/unplugs virtual monitors.
// From VirtualMonitor (https://github.com/KasaParasol/VirtualMonitor).
//
// Reads one command per line on stdin, answers one line per command on stdout:
//   <id> add <connector> <serial> <containerGuid> <widthMm> <heightMm> <width> <height> <hz>
//       -> <id> ok <gdiDeviceName> <x> <y> <width> <height>
//   <id> remove <serial>
//       -> <id> ok
//   <id> locate <serial>
//       -> <id> ok <gdiDeviceName> <x> <y> <width> <height>   where the display is now
//   any failure
//       -> <id> error <message>
// The first line printed is "ready" or "error <message>". When stdin closes the
// process exits, the driver handle closes and all its monitors are unplugged.

#include <windows.h>
#include <cfgmgr32.h>
#include <objbase.h>
#include <cstdio>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

#include "../shared/protocol.h"

static std::string ErrorText(const char* what, DWORD code)
{
    char text[128];
    sprintf_s(text, "%s failed (error %lu)", what, code);
    return text;
}

static HANDLE OpenDriver(std::string& error)
{
    GUID guid = GUID_DEVINTERFACE_LRDISPLAY;
    ULONG size = 0;
    if (CM_Get_Device_Interface_List_SizeW(&size, &guid, nullptr, CM_GET_DEVICE_INTERFACE_LIST_PRESENT) != CR_SUCCESS || size <= 1)
    {
        error = "driver-not-installed";
        return INVALID_HANDLE_VALUE;
    }
    std::vector<wchar_t> paths(size);
    if (CM_Get_Device_Interface_ListW(&guid, nullptr, paths.data(), size, CM_GET_DEVICE_INTERFACE_LIST_PRESENT) != CR_SUCCESS || !paths[0])
    {
        error = "driver-not-installed";
        return INVALID_HANDLE_VALUE;
    }
    HANDLE handle = CreateFileW(paths.data(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                nullptr, OPEN_EXISTING, 0, nullptr);
    if (handle == INVALID_HANDLE_VALUE) error = ErrorText("opening the driver", GetLastError());
    return handle;
}

struct ActivePath
{
    bool Found = false;
    bool Cloned = false;
    std::string DeviceName;
    RECT Rect = {};
};

static ActivePath FindActivePath(const LRD_ADD_RESPONSE& monitor)
{
    std::vector<DISPLAYCONFIG_PATH_INFO> paths;
    std::vector<DISPLAYCONFIG_MODE_INFO> modes;
    LONG result;
    do
    {
        UINT32 pathCount = 0, modeCount = 0;
        if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS) return {};
        paths.resize(pathCount);
        modes.resize(modeCount);
        result = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr);
        paths.resize(pathCount);
        modes.resize(modeCount);
    } while (result == ERROR_INSUFFICIENT_BUFFER);
    if (result != ERROR_SUCCESS) return {};

    auto sameLuid = [](LUID a, LUID b) { return a.LowPart == b.LowPart && a.HighPart == b.HighPart; };
    ActivePath active;
    for (const auto& path : paths)
    {
        if (!sameLuid(path.targetInfo.adapterId, monitor.AdapterLuid) || path.targetInfo.id != monitor.TargetId) continue;

        DISPLAYCONFIG_SOURCE_DEVICE_NAME name = {};
        name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        name.header.size = sizeof(name);
        name.header.adapterId = path.sourceInfo.adapterId;
        name.header.id = path.sourceInfo.id;
        if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS) return {};
        if (path.sourceInfo.modeInfoIdx >= modes.size()) return {};

        const auto& source = modes[path.sourceInfo.modeInfoIdx].sourceMode;
        active.Found = true;
        for (const wchar_t* c = name.viewGdiDeviceName; *c; c++) active.DeviceName += static_cast<char>(*c);  // ASCII
        active.Rect = { source.position.x, source.position.y,
                        static_cast<LONG>(source.position.x + source.width),
                        static_cast<LONG>(source.position.y + source.height) };
        break;
    }
    if (!active.Found) return active;

    // Two displays showing the same desktop rectangle are mirroring each other,
    // whether they share a source or sit on different adapters.
    int sharing = 0;
    for (const auto& path : paths)
    {
        if (path.sourceInfo.modeInfoIdx >= modes.size()) continue;
        const auto& position = modes[path.sourceInfo.modeInfoIdx].sourceMode.position;
        if (position.x == active.Rect.left && position.y == active.Rect.top) sharing++;
    }
    active.Cloned = sharing > 1;
    return active;
}

// Windows normally extends the desktop onto a new monitor by itself. Only if it
// stays inactive, or mirrors another display, is the extended topology requested.
static ActivePath WaitUntilExtended(const LRD_ADD_RESPONSE& monitor)
{
    ActivePath path;
    for (int attempt = 0; attempt < 80; attempt++)
    {
        path = FindActivePath(monitor);
        if (path.Found && !path.Cloned) return path;
        if (attempt == 15 || attempt == 45)
            SetDisplayConfig(0, nullptr, 0, nullptr, SDC_APPLY | SDC_TOPOLOGY_EXTEND);
        Sleep(100);
    }
    return path;
}

// Windows restores the rotation it saved for a monitor, although the mode has the
// shape of the client's screen as it is held now: a client that had an upright
// display before would get its wide one turned on its side. The driver offers
// only the requested mode, so any other size on the desktop is a rotated one.
static ActivePath WithoutRotation(const LRD_ADD_RESPONSE& monitor, const ActivePath& path, LONG width, LONG height)
{
    const RECT& rect = path.Rect;
    if (rect.right - rect.left == width && rect.bottom - rect.top == height) return path;

    DEVMODEA mode = {};
    mode.dmSize = sizeof(mode);
    mode.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYORIENTATION;
    mode.dmDisplayOrientation = DMDO_DEFAULT;
    mode.dmPelsWidth = width;
    mode.dmPelsHeight = height;
    // Left of or above the primary display, the edge towards that one stays in place.
    mode.dmPosition.x = rect.right <= 0 ? rect.right - width : rect.left;
    mode.dmPosition.y = rect.bottom <= 0 ? rect.bottom - height : rect.top;
    LONG result = ChangeDisplaySettingsExA(path.DeviceName.c_str(), &mode, nullptr, CDS_UPDATEREGISTRY, nullptr);
    if (result != DISP_CHANGE_SUCCESSFUL)
    {
        std::cerr << "[displayctl] could not undo the rotation of " << path.DeviceName << " (" << result << ")" << std::endl;
        return path;
    }
    ActivePath changed = FindActivePath(monitor);
    return changed.Found ? changed : path;
}

// The displays added through this process, by serial, to find them again.
static std::map<UINT32, LRD_ADD_RESPONSE> g_added;

static std::string Describe(const ActivePath& path)
{
    std::ostringstream reply;
    reply << "ok " << path.DeviceName << ' '
          << path.Rect.left << ' ' << path.Rect.top << ' '
          << path.Rect.right - path.Rect.left << ' ' << path.Rect.bottom - path.Rect.top;
    return reply.str();
}

static std::string Remove(HANDLE driver, UINT32 serial)
{
    g_added.erase(serial);
    LRD_REMOVE_REQUEST request = { serial };
    DWORD returned;
    if (!DeviceIoControl(driver, IOCTL_LRD_REMOVE, &request, sizeof(request), nullptr, 0, &returned, nullptr))
        return "error " + ErrorText("removing the monitor", GetLastError());
    return "ok";
}

static std::string Locate(UINT32 serial)
{
    auto it = g_added.find(serial);
    if (it == g_added.end()) return "error unknown serial";
    ActivePath path = FindActivePath(it->second);
    return path.Found ? Describe(path) : "error not active";
}

static std::string Add(HANDLE driver, std::istringstream& arguments)
{
    LRD_ADD_REQUEST request = {};
    std::string guid;
    arguments >> request.ConnectorIndex >> request.Serial >> guid >> request.WidthMm >> request.HeightMm
              >> request.Width >> request.Height >> request.RefreshHz;
    std::wstring wideGuid(guid.begin(), guid.end());
    if (!arguments || FAILED(CLSIDFromString(wideGuid.c_str(), &request.ContainerId))) return "error bad arguments";

    LRD_ADD_RESPONSE response = {};
    DWORD returned = 0;
    if (!DeviceIoControl(driver, IOCTL_LRD_ADD, &request, sizeof(request), &response, sizeof(response), &returned, nullptr))
        return "error " + ErrorText("adding the monitor", GetLastError());

    ActivePath path = WaitUntilExtended(response);
    if (!path.Found || path.Cloned)
    {
        Remove(driver, request.Serial);
        return path.Found ? "error Windows keeps mirroring the virtual monitor"
                          : "error Windows did not activate the virtual monitor";
    }
    g_added[request.Serial] = response;
    path = WithoutRotation(response, path, static_cast<LONG>(request.Width), static_cast<LONG>(request.Height));
    return Describe(path);
}

int main()
{
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    std::string error;
    DWORD session = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &session);
    if (session == 0) error = "no-interactive-session";  // SSH or a service: there is no desktop to extend
    HANDLE driver = error.empty() ? OpenDriver(error) : INVALID_HANDLE_VALUE;
    if (driver == INVALID_HANDLE_VALUE)
    {
        std::cout << "error " << error << std::endl;
        return 1;
    }
    std::cout << "ready" << std::endl;

    std::string line;
    while (std::getline(std::cin, line))
    {
        std::istringstream input(line);
        std::string id, command, reply = "error unknown command";
        if (!(input >> id >> command)) continue;
        if (command == "add") reply = Add(driver, input);
        else if (command == "remove")
        {
            UINT32 serial = 0;
            input >> serial;
            reply = Remove(driver, serial);
        }
        else if (command == "locate")
        {
            UINT32 serial = 0;
            input >> serial;
            reply = Locate(serial);
        }
        std::cout << id << ' ' << reply << std::endl;
    }
    CloseHandle(driver);
    return 0;
}
