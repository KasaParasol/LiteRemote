// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// The desktop that currently receives input: normally "Default", but UAC prompts,
// the lock screen and the sign-in screen are on the secure desktop "Winlogon".
// Screen capture and SendInput only work from a thread attached to that desktop,
// and only SYSTEM may open the secure one (see native/service).
#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <string>

inline std::wstring DesktopName(HDESK desktop)
{
    wchar_t name[256] = L"";
    DWORD size;
    if (!desktop || !GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &size)) return {};
    return name;
}

/// Keeps the calling thread attached to the input desktop. Use from one thread
/// only, which must not own windows or hooks.
class InputDesktop
{
public:
    InputDesktop() : m_name(DesktopName(GetThreadDesktop(GetCurrentThreadId()))) {}
    InputDesktop(const InputDesktop&) = delete;
    InputDesktop& operator=(const InputDesktop&) = delete;

    /// Attaches the thread if another desktop receives input now. Without the right
    /// to open that desktop, the thread stays where it is.
    void Follow()
    {
        const HDESK desktop = OpenInputDesktop(0, FALSE, GENERIC_ALL);
        if (!desktop) return;
        const std::wstring name = DesktopName(desktop);
        if (name == m_name || !SetThreadDesktop(desktop))
        {
            CloseDesktop(desktop);
            return;
        }
        if (m_desktop) CloseDesktop(m_desktop);
        m_desktop = desktop;
        m_name = name;
    }

private:
    HDESK m_desktop = nullptr;  // stays open while the thread uses it, so also at the end
    std::wstring m_name;
};
