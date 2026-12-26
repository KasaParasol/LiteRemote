// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// winwatch: reports the top-level windows of the interactive desktop, for the
// seamless mode, in which clients see windows instead of whole displays.
//
//   winwatch [--exclude-pid <pid>]    windows of that process (the host app itself) are left out
//
// stdout: one JSON line whenever something changed, front to back:
//   {"foreground":"<id>","windows":[{"id":"<hwnd>","pid":1,"kind":"app","owner":"<id>",
//     "title":"...","x":0,"y":0,"width":800,"height":600,"minimized":false,"maximized":false}, ...]}
//
// Positions are the visible frame (without the invisible resize borders) in
// physical pixels on the desktop, as tilecast --window captures it.
// "app" windows are what Alt+Tab would show, plus dialogs; "overlay" windows are
// menus, drop-down lists, tooltips and the like, which belong to an app window.
// "owner" is the window at the root of the owner chain, if there is one.
//
// The process exits when stdin closes.

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <dwmapi.h>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <iostream>
#include <string>
#include <thread>

static DWORD g_excluded = 0;
static std::string g_last;
static UINT_PTR g_timer = 0;

static const wchar_t* const ShellClasses[] = {
    L"Progman", L"WorkerW", L"Shell_TrayWnd", L"Shell_SecondaryTrayWnd", L"Windows.UI.Core.CoreWindow",
    L"XamlExplorerHostIslandWindow", L"TopLevelWindowForOverflowXamlIsland", L"NotifyIconOverflowWindow",
    L"Shell_InputSwitchTopLevelWindow", L"ForegroundStaging", L"MultitaskingViewFrame", L"EdgeUiInputTopWndClass",
};

static std::string Id(HWND window)
{
    return window ? std::to_string(reinterpret_cast<uintptr_t>(window)) : std::string();
}

static void AppendJson(std::string& out, const wchar_t* text)
{
    const int size = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    std::string utf8(size > 0 ? size - 1 : 0, '\0');
    if (size > 1) WideCharToMultiByte(CP_UTF8, 0, text, -1, utf8.data(), size, nullptr, nullptr);
    out += '"';
    for (const char c : utf8)
    {
        if (c == '"' || c == '\\') (out += '\\') += c;
        else if (static_cast<unsigned char>(c) < 0x20)
        {
            char escaped[8];
            sprintf_s(escaped, "\\u%04x", c);
            out += escaped;
        }
        else out += c;
    }
    out += '"';
}

static bool IsCloaked(HWND window)
{
    DWORD cloaked = 0;
    return SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0;
}

static RECT Frame(HWND window)
{
    RECT rect = {};
    if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &rect, sizeof(rect)))) GetWindowRect(window, &rect);
    return rect;
}

/// "app" or "overlay", or null for windows that are not shown at all.
static const char* Kind(HWND window, DWORD& pid)
{
    if (!IsWindowVisible(window) || IsCloaked(window)) return nullptr;
    GetWindowThreadProcessId(window, &pid);
    if (pid == g_excluded || pid == GetCurrentProcessId()) return nullptr;
    wchar_t name[128] = {};
    GetClassNameW(window, name, ARRAYSIZE(name));
    for (const wchar_t* shell : ShellClasses)
        if (wcscmp(name, shell) == 0) return nullptr;

    const LONG style = GetWindowLongW(window, GWL_STYLE);
    const LONG extended = GetWindowLongW(window, GWL_EXSTYLE);
    const bool caption = (style & WS_CAPTION) == WS_CAPTION;
    if (extended & WS_EX_APPWINDOW) return "app";
    if (extended & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) return "overlay";
    if (GetWindow(window, GW_OWNER)) return caption || (extended & WS_EX_DLGMODALFRAME) ? "app" : "overlay";
    // Untitled frameless pop-ups: splash screens, drag images, custom menus.
    if ((style & WS_POPUP) && !caption && GetWindowTextLengthW(window) == 0) return "overlay";
    return "app";
}

static BOOL CALLBACK AddWindow(HWND window, LPARAM context)
{
    auto& out = *reinterpret_cast<std::string*>(context);
    DWORD pid = 0;
    const char* kind = Kind(window, pid);
    if (!kind) return TRUE;
    const bool minimized = IsIconic(window) != FALSE;
    const RECT frame = Frame(window);
    if (!minimized && (frame.right - frame.left < 2 || frame.bottom - frame.top < 2)) return TRUE;
    HWND owner = GetAncestor(window, GA_ROOTOWNER);
    if (owner == window) owner = nullptr;

    wchar_t title[256] = {};
    GetWindowTextW(window, title, ARRAYSIZE(title));
    if (out.back() != '[') out += ',';
    out += "{\"id\":\"" + Id(window) + "\",\"pid\":" + std::to_string(pid) + ",\"kind\":\"" + kind + "\",\"owner\":\"" + Id(owner) + "\",\"title\":";
    AppendJson(out, title);
    out += ",\"x\":" + std::to_string(frame.left) + ",\"y\":" + std::to_string(frame.top) +
           ",\"width\":" + std::to_string(frame.right - frame.left) + ",\"height\":" + std::to_string(frame.bottom - frame.top) +
           ",\"minimized\":" + (minimized ? "true" : "false") +
           ",\"maximized\":" + (!minimized && IsZoomed(window) ? "true" : "false") + "}";
    return TRUE;
}

static void Scan()
{
    std::string out = "{\"foreground\":\"" + Id(GetForegroundWindow()) + "\",\"windows\":[";
    EnumWindows(AddWindow, reinterpret_cast<LPARAM>(&out));
    out += "]}\n";
    if (out == g_last) return;
    g_last = out;
    fwrite(out.data(), 1, out.size(), stdout);
    fflush(stdout);
}

static void CALLBACK OnTimer(HWND, UINT, UINT_PTR, DWORD)
{
    KillTimer(nullptr, g_timer);
    g_timer = 0;
    Scan();
}

/// Many events arrive in bursts (a window being dragged), so they are gathered for a moment.
static void CALLBACK OnEvent(HWINEVENTHOOK, DWORD event, HWND window, LONG object, LONG child, DWORD, DWORD)
{
    if (event != EVENT_SYSTEM_FOREGROUND && (object != OBJID_WINDOW || child != CHILDID_SELF)) return;
    if (window && event != EVENT_OBJECT_DESTROY && GetAncestor(window, GA_ROOT) != window) return;
    if (!g_timer) g_timer = SetTimer(nullptr, 0, 30, OnTimer);
}

int wmain(int argc, wchar_t** argv)
{
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (argc == 3 && wcscmp(argv[1], L"--exclude-pid") == 0) g_excluded = static_cast<DWORD>(_wtoi(argv[2]));

    std::thread([] {
        std::string line;
        while (std::getline(std::cin, line)) {}
        ExitProcess(0);
    }).detach();

    const DWORD events[] = {
        EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MOVESIZEEND,
        EVENT_OBJECT_DESTROY, EVENT_OBJECT_SHOW, EVENT_OBJECT_HIDE, EVENT_OBJECT_REORDER, EVENT_OBJECT_LOCATIONCHANGE,
        EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_CLOAKED, EVENT_OBJECT_UNCLOAKED,
    };
    for (DWORD event : events)
        SetWinEventHook(event, event, nullptr, OnEvent, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    // Some changes (a title set without an event) are only noticed by looking again.
    SetTimer(nullptr, 0, 1000, [](HWND, UINT, UINT_PTR, DWORD) { Scan(); });
    Scan();

    MSG message;
    while (GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);
    return 0;
}
