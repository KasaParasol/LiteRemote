// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// inputctl: injects mouse and keyboard input into the interactive desktop.
//
// stdin, one command per line; the process exits when stdin closes:
//   move <x> <y>                    pointer to these desktop coordinates (physical pixels)
//   button <0-4> <0|1>              left, middle, right, back, forward; up or down
//   wheel <vertical> <horizontal>   120 per notch; positive scrolls up / right
//   key <scancode> <extended 0|1> <0|1>   up or down
//   text <hex of UTF-8>             types the characters, whatever the keyboard layout
//   mask                            taps an unassigned key, so that letting go of Alt or Win
//                                   after a shortcut opens neither the menu bar nor Start
//   release                         lets go of every key and button still held
//   activate <hwnd>                 brings the window to the front and gives it the focus (seamless mode)
//   place <hwnd> <x> <y> <w> <h>    moves and sizes the window's visible frame (physical pixels)
//   relocate <hwnd> <x> <y> <w> <h> <maximize 0|1>
//                                   moves a window to another display (seamless mode): like place,
//                                   also for a maximized window; with maximize 1 it is then maximized
//                                   on the display that holds this rectangle
//
// stdout: "ready" once started, then "desktop secure" or "desktop default" at the
// start and whenever it changes: whether a UAC prompt or the lock screen is shown.
// Problems are reported on stderr.
//
// Windows does not let a normal process send input to elevated windows, the UAC
// prompt or the lock screen; such input is dropped. Started as SYSTEM by the
// service (see native/service), this program reaches all of them.

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "../shared/InputDesktop.h"
#include <windows.h>
#include <dwmapi.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

static bool g_warned = false;

static void Send(std::vector<INPUT>& inputs)
{
    if (inputs.empty()) return;
    const UINT sent = SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
    if (sent != inputs.size() && !g_warned)
    {
        // Typically an elevated window has the focus, or the secure desktop is shown.
        std::cerr << "SendInput was blocked (error " << GetLastError() << ")" << std::endl;
        g_warned = true;
    }
    else if (sent == inputs.size()) g_warned = false;
    inputs.clear();
}

static INPUT Mouse(DWORD flags, LONG dx = 0, LONG dy = 0, DWORD data = 0)
{
    INPUT input = {};
    input.type = INPUT_MOUSE;
    input.mi.dx = dx;
    input.mi.dy = dy;
    input.mi.mouseData = data;
    input.mi.dwFlags = flags;
    return input;
}

static INPUT Key(WORD scan, DWORD flags, WORD vk = 0)
{
    INPUT input = {};
    input.type = INPUT_KEYBOARD;
    input.ki.wVk = vk;
    input.ki.wScan = scan;
    input.ki.dwFlags = flags;
    return input;
}

class Injector
{
public:
    void Move(int x, int y)
    {
        // Absolute coordinates span the whole virtual desktop as 0..65535.
        const int left = GetSystemMetrics(SM_XVIRTUALSCREEN), top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int width = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN)), height = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        const LONG dx = static_cast<LONG>(((x - left) + 0.5) * 65536.0 / width);
        const LONG dy = static_cast<LONG>(((y - top) + 0.5) * 65536.0 / height);
        m_inputs.push_back(Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy));
        Send(m_inputs);
    }

    void Button(int button, bool down)
    {
        static const DWORD flags[5][2] = {
            { MOUSEEVENTF_LEFTUP, MOUSEEVENTF_LEFTDOWN },
            { MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MIDDLEDOWN },
            { MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_RIGHTDOWN },
            { MOUSEEVENTF_XUP, MOUSEEVENTF_XDOWN },
            { MOUSEEVENTF_XUP, MOUSEEVENTF_XDOWN },
        };
        if (button < 0 || button > 4) return;
        if (down) m_buttons.insert(button);
        else if (!m_buttons.erase(button)) return;  // never pressed here
        const DWORD data = button == 3 ? XBUTTON1 : button == 4 ? XBUTTON2 : 0;
        m_inputs.push_back(Mouse(flags[button][down ? 1 : 0], 0, 0, data));
        Send(m_inputs);
    }

    void Wheel(int vertical, int horizontal)
    {
        if (vertical) m_inputs.push_back(Mouse(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(vertical)));
        if (horizontal) m_inputs.push_back(Mouse(MOUSEEVENTF_HWHEEL, 0, 0, static_cast<DWORD>(horizontal)));
        Send(m_inputs);
    }

    void KeyStroke(int scan, bool extended, bool down)
    {
        if (scan <= 0 || scan > 0xFF) return;
        const int id = scan | (extended ? 0x100 : 0);
        if (down) m_keys.insert(id);
        else if (!m_keys.erase(id)) return;
        m_inputs.push_back(Key(static_cast<WORD>(scan), KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP)));
        Send(m_inputs);
    }

    void Text(const std::string& utf8)
    {
        const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
        if (length <= 0) return;
        std::wstring text(length, L'\0');
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), static_cast<int>(utf8.size()), text.data(), length);
        for (size_t i = 0; i < text.size(); i++)
        {
            const wchar_t c = text[i];
            if (c == L'\r' && i + 1 < text.size() && text[i + 1] == L'\n') continue;
            if (c == L'\n' || c == L'\r')
            {
                // Applications expect a real Enter key, not a character.
                m_inputs.push_back(Key(0x1C, KEYEVENTF_SCANCODE));
                m_inputs.push_back(Key(0x1C, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP));
                continue;
            }
            m_inputs.push_back(Key(c, KEYEVENTF_UNICODE));
            m_inputs.push_back(Key(c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        }
        Send(m_inputs);
    }

    void Mask()
    {
        // VK 0xE8 is unassigned; Windows itself uses it for this.
        m_inputs.push_back(Key(0, 0, 0xE8));
        m_inputs.push_back(Key(0, KEYEVENTF_KEYUP, 0xE8));
        Send(m_inputs);
    }

    /// Windows only lets the process that received the last input change the
    /// foreground window, so this process first gives itself an input event.
    void Activate(HWND window)
    {
        if (!IsWindow(window)) return;
        if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
        const HWND foreground = GetForegroundWindow();
        if (foreground == window) return;
        Mask();
        const DWORD self = GetCurrentThreadId();
        const DWORD other = foreground ? GetWindowThreadProcessId(foreground, nullptr) : 0;
        const bool attached = other && other != self && AttachThreadInput(self, other, TRUE);
        SetForegroundWindow(window);
        BringWindowToTop(window);
        if (attached) AttachThreadInput(self, other, FALSE);
    }

    /// The visible frame to this place and size; the invisible borders around it are added.
    void Place(HWND window, int x, int y, int width, int height)
    {
        if (!IsWindow(window) || IsIconic(window) || IsZoomed(window) || width < 1 || height < 1) return;
        RECT outer, frame;
        if (!GetWindowRect(window, &outer)) return;
        if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame)))) frame = outer;
        SetWindowPos(window, nullptr, x + (outer.left - frame.left), y + (outer.top - frame.top),
                     width + (outer.right - outer.left) - (frame.right - frame.left),
                     height + (outer.bottom - outer.top) - (frame.bottom - frame.top),
                     SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE);
    }

    /// Like Place, but also for a maximized window, which is restored first. With
    /// maximize, the window ends up maximized on the display containing the rectangle.
    void Relocate(HWND window, int x, int y, int width, int height, bool maximize)
    {
        if (!IsWindow(window) || IsIconic(window) || width < 1 || height < 1) return;
        if (IsZoomed(window)) ShowWindow(window, SW_SHOWNOACTIVATE);  // restores without activating
        if (maximize)
        {
            // Keep the restored size where it fits, so that un-maximizing later looks normal.
            RECT frame;
            if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame)))) GetWindowRect(window, &frame);
            const int w = std::min(width, static_cast<int>(frame.right - frame.left));
            const int h = std::min(height, static_cast<int>(frame.bottom - frame.top));
            Place(window, x + (width - w) / 2, y + (height - h) / 2, std::max(1, w), std::max(1, h));
            ShowWindow(window, SW_MAXIMIZE);
        }
        else
        {
            Place(window, x, y, width, height);
        }
    }

    void Release()
    {
        for (int id : std::set<int>(m_keys)) KeyStroke(id & 0xFF, (id & 0x100) != 0, false);
        for (int button : std::set<int>(m_buttons)) Button(button, false);
    }

private:
    std::vector<INPUT> m_inputs;
    std::set<int> m_keys;     // scancode | 0x100 if extended
    std::set<int> m_buttons;
};

static std::string FromHex(const std::string& hex)
{
    std::string out;
    for (size_t i = 0; i + 1 < hex.size(); i += 2)
    {
        const int value = std::stoi(hex.substr(i, 2), nullptr, 16);
        out.push_back(static_cast<char>(value));
    }
    return out;
}

/// Reports whether the secure desktop is shown. Only SYSTEM can tell; others report nothing for it.
static void WatchDesktop()
{
    std::wstring last;
    for (;; Sleep(200))
    {
        const HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
        if (!desktop) continue;
        const std::wstring name = DesktopName(desktop);
        CloseDesktop(desktop);
        if (name.empty() || name == last) continue;
        last = name;
        const std::string line = _wcsicmp(name.c_str(), L"Default") == 0 ? "desktop default\n" : "desktop secure\n";
        DWORD written;
        WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
    }
}

int main()
{
    // Physical pixels everywhere, whatever the scaling of each display.
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Injector injector;
    InputDesktop desktop;
    std::cout << "ready" << std::endl;
    std::thread(WatchDesktop).detach();
    std::string line;
    while (std::getline(std::cin, line))
    {
        try
        {
            std::istringstream input(line);
            std::string command;
            input >> command;
            desktop.Follow();
            if (command == "move")
            {
                int x, y;
                if (input >> x >> y) injector.Move(x, y);
            }
            else if (command == "button")
            {
                int button, down;
                if (input >> button >> down) injector.Button(button, down != 0);
            }
            else if (command == "wheel")
            {
                int vertical, horizontal;
                if (input >> vertical >> horizontal) injector.Wheel(vertical, horizontal);
            }
            else if (command == "key")
            {
                int scan, extended, down;
                if (input >> std::hex >> scan >> std::dec >> extended >> down) injector.KeyStroke(scan, extended != 0, down != 0);
            }
            else if (command == "text")
            {
                std::string hex;
                if (input >> hex) injector.Text(FromHex(hex));
            }
            else if (command == "mask") injector.Mask();
            else if (command == "release") injector.Release();
            else if (command == "activate")
            {
                unsigned long long window;
                if (input >> window) injector.Activate(reinterpret_cast<HWND>(static_cast<uintptr_t>(window)));
            }
            else if (command == "place")
            {
                unsigned long long window;
                int x, y, width, height;
                if (input >> window >> x >> y >> width >> height)
                    injector.Place(reinterpret_cast<HWND>(static_cast<uintptr_t>(window)), x, y, width, height);
            }
            else if (command == "relocate")
            {
                unsigned long long window;
                int x, y, width, height, maximize;
                if (input >> window >> x >> y >> width >> height >> maximize)
                    injector.Relocate(reinterpret_cast<HWND>(static_cast<uintptr_t>(window)), x, y, width, height, maximize != 0);
            }
        }
        catch (const std::exception& error)
        {
            std::cerr << error.what() << std::endl;
        }
    }
    desktop.Follow();
    injector.Release();
    return 0;
}
