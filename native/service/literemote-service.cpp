// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// literemote-service: the LiteRemote Windows service.
//
// A service runs in session 0, which has no access to the desktop the user sees, so
// the app itself cannot be the service. Instead this service, running as LocalSystem,
// starts the app in the session at the physical console with the signed-in user's
// administrator token (the user's ordinary token if they are not an administrator),
// restarts it when it fails, and moves it along when another user takes the console.
//
//   literemote-service.exe <program> [arguments...]
//
// The service's command line names the program to run, e.g.
//   "...\literemote-service.exe" "...\electron.exe" "...\LiteRemote" --port 65432 --hidden
// Its output goes to %ProgramData%\LiteRemote\app.log (app.log.1 before that).
// When the app quits by itself with exit code 0 (the user chose Quit in the tray menu), it stays
// stopped until the next sign-in or until the service is restarted.

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <sddl.h>
#include <shlobj.h>
#include <userenv.h>
#include <wtsapi32.h>

#include <algorithm>
#include <cstdio>
#include <string>

static const wchar_t kName[] = L"LiteRemote";

static SERVICE_STATUS_HANDLE g_status;
static SERVICE_STATUS g_state = { SERVICE_WIN32_OWN_PROCESS };
static HANDLE g_stop;            // set when the service is asked to stop
static HANDLE g_sessionChanged;  // set on sign-in, sign-out and console switches
static std::wstring g_command;   // the program and its arguments, quoted
static std::wstring g_directory; // working directory: where the program is
static std::wstring g_logPath;

// ------------------------------------------------------------------ log

static void Log(const wchar_t* format, ...)
{
    HANDLE file = CreateFileW(g_logPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    SYSTEMTIME now;
    GetLocalTime(&now);
    wchar_t text[1024];
    int length = swprintf_s(text, L"%04u-%02u-%02u %02u:%02u:%02u [service] ", now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond);
    va_list args;
    va_start(args, format);
    length += vswprintf_s(text + length, _countof(text) - length, format, args);
    va_end(args);
    length += swprintf_s(text + length, _countof(text) - length, L"\r\n");
    char utf8[3072];
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, text, length, utf8, sizeof(utf8), nullptr, nullptr);
    DWORD written;
    WriteFile(file, utf8, bytes, &written, nullptr);
    CloseHandle(file);
}

/// Opens the log for the app's output, starting a new one past 5 MB.
static HANDLE OpenAppLog()
{
    WIN32_FILE_ATTRIBUTE_DATA attributes;
    if (GetFileAttributesExW(g_logPath.c_str(), GetFileExInfoStandard, &attributes) && attributes.nFileSizeLow > 5 * 1024 * 1024)
        MoveFileExW(g_logPath.c_str(), (g_logPath + L".1").c_str(), MOVEFILE_REPLACE_EXISTING);
    SECURITY_ATTRIBUTES inherit = { sizeof(inherit), nullptr, TRUE };
    return CreateFileW(g_logPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
}

// ------------------------------------------------------------------ status

static void Report(DWORD state, DWORD exitCode = NO_ERROR)
{
    g_state.dwCurrentState = state;
    g_state.dwWin32ExitCode = exitCode;
    g_state.dwControlsAccepted = state == SERVICE_RUNNING ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE : 0;
    g_state.dwWaitHint = state == SERVICE_RUNNING || state == SERVICE_STOPPED ? 0 : 10000;
    if (state != SERVICE_RUNNING && state != SERVICE_STOPPED) g_state.dwCheckPoint++;
    else g_state.dwCheckPoint = 0;
    SetServiceStatus(g_status, &g_state);
}

static DWORD WINAPI Control(DWORD control, DWORD type, void*, void*)
{
    switch (control)
    {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
        Report(SERVICE_STOP_PENDING);
        SetEvent(g_stop);
        return NO_ERROR;
    case SERVICE_CONTROL_SESSIONCHANGE:
        if (type == WTS_CONSOLE_CONNECT || type == WTS_CONSOLE_DISCONNECT || type == WTS_SESSION_LOGON || type == WTS_SESSION_LOGOFF)
            SetEvent(g_sessionChanged);
        return NO_ERROR;
    case SERVICE_CONTROL_INTERROGATE:
        return NO_ERROR;
    default:
        return ERROR_CALL_NOT_IMPLEMENTED;
    }
}

// ------------------------------------------------------------------ the app

/// The token of the user at the console: elevated if they are an administrator.
static HANDLE UserToken(DWORD session)
{
    HANDLE token = nullptr;
    if (!WTSQueryUserToken(session, &token)) return nullptr; // nobody signed in
    TOKEN_ELEVATION_TYPE type;
    DWORD size;
    if (GetTokenInformation(token, TokenElevationType, &type, sizeof(type), &size) && type == TokenElevationTypeLimited)
    {
        TOKEN_LINKED_TOKEN linked = {};
        if (GetTokenInformation(token, TokenLinkedToken, &linked, sizeof(linked), &size))
        {
            CloseHandle(token);
            token = linked.LinkedToken;
        }
    }
    HANDLE primary = nullptr;
    if (!DuplicateTokenEx(token, MAXIMUM_ALLOWED, nullptr, SecurityImpersonation, TokenPrimary, &primary)) primary = nullptr;
    CloseHandle(token);
    return primary;
}

struct App
{
    HANDLE process = nullptr;
    HANDLE job = nullptr;
    DWORD session = 0;

    explicit operator bool() const { return process != nullptr; }

    void Stop()
    {
        if (!process) return;
        TerminateJobObject(job, 1); // the app and everything it started
        WaitForSingleObject(process, 10000);
        CloseHandle(process);
        CloseHandle(job);
        process = job = nullptr;
    }
};

static App Launch(DWORD session)
{
    App app;
    HANDLE token = UserToken(session);
    if (!token) return app;

    void* environment = nullptr;
    if (!CreateEnvironmentBlock(&environment, token, FALSE)) environment = nullptr;
    HANDLE log = OpenAppLog();

    STARTUPINFOW startup = { sizeof(startup) };
    startup.lpDesktop = const_cast<wchar_t*>(L"winsta0\\default");
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = nullptr;
    startup.hStdOutput = log;
    startup.hStdError = log;
    PROCESS_INFORMATION process = {};
    std::wstring command = g_command; // CreateProcess may write to it
    const BOOL started = CreateProcessAsUserW(token, nullptr, command.data(), nullptr, nullptr, TRUE,
                                              CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
                                              environment, g_directory.c_str(), &startup, &process);
    const DWORD error = GetLastError();
    if (environment) DestroyEnvironmentBlock(environment);
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    CloseHandle(token);
    if (!started)
    {
        Log(L"could not start the app in session %lu (error %lu)", session, error);
        return app;
    }

    // Closing the job ends the app's own child processes too.
    app.job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(app.job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
    AssignProcessToJobObject(app.job, process.hProcess);
    ResumeThread(process.hThread);
    CloseHandle(process.hThread);
    app.process = process.hProcess;
    app.session = session;
    Log(L"started the app in session %lu (process %lu)", session, process.dwProcessId);
    return app;
}

static void Supervise()
{
    App app;
    DWORD backoff = 2000;
    bool quitByUser = false;
    for (;;)
    {
        const DWORD console = WTSGetActiveConsoleSessionId();
        if (app && app.session != console)
        {
            Log(L"the console moved to session %lu", console);
            app.Stop();
        }
        if (!app && !quitByUser && console != 0xFFFFFFFF) app = Launch(console);

        // Wait for the app to end, the console to change or the service to stop.
        HANDLE handles[3] = { g_stop, g_sessionChanged, app.process };
        const DWORD count = app ? 3 : 2;
        const DWORD timeout = app ? INFINITE : quitByUser ? INFINITE : backoff; // retry: nobody may be signed in yet
        const DWORD which = WaitForMultipleObjects(count, handles, FALSE, timeout);
        if (which == WAIT_OBJECT_0) break;
        if (which == WAIT_OBJECT_0 + 1)
        {
            quitByUser = false;
            backoff = 2000;
            continue;
        }
        if (which == WAIT_OBJECT_0 + 2)
        {
            DWORD code = 1;
            GetExitCodeProcess(app.process, &code);
            Log(L"the app ended with exit code %lu", code);
            app.Stop();
            quitByUser = code == 0;
            // Failing again and again: wait longer each time, up to a minute.
            if (!quitByUser && WaitForSingleObject(g_stop, backoff) == WAIT_OBJECT_0) break;
            backoff = std::min<DWORD>(backoff * 2, 60000);
        }
        else if (which == WAIT_TIMEOUT && !app) backoff = std::min<DWORD>(backoff + 1000, 10000);
    }
    app.Stop();
}

// ------------------------------------------------------------------ entry

static void WINAPI ServiceMain(DWORD, wchar_t**)
{
    g_status = RegisterServiceCtrlHandlerExW(kName, Control, nullptr);
    if (!g_status) return;
    Report(SERVICE_START_PENDING);
    g_stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_sessionChanged = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    Report(SERVICE_RUNNING);
    Log(L"service started: %s", g_command.c_str());
    Supervise();
    Log(L"service stopped");
    Report(SERVICE_STOPPED);
}

/// Quotes an argument the way CommandLineToArgvW and the C runtime read it back.
static std::wstring Quote(const std::wstring& argument)
{
    if (!argument.empty() && argument.find_first_of(L" \t\"") == std::wstring::npos) return argument;
    std::wstring quoted = L"\"";
    size_t backslashes = 0;
    for (wchar_t c : argument)
    {
        if (c == L'\\') { backslashes++; continue; }
        quoted.append(c == L'"' ? backslashes * 2 + 1 : backslashes, L'\\');
        backslashes = 0;
        quoted += c;
    }
    quoted.append(backslashes * 2, L'\\');
    return quoted + L"\"";
}

int wmain(int argc, wchar_t** argv)
{
    if (argc < 2)
    {
        fwprintf(stderr, L"usage: literemote-service.exe <program> [arguments...]\n"
                         L"Runs as the LiteRemote service; install it with scripts\\install-service.ps1.\n");
        return 2;
    }
    for (int i = 1; i < argc; i++) g_command += (i > 1 ? L" " : L"") + Quote(argv[i]);
    g_directory = argv[1];
    g_directory.resize(g_directory.find_last_of(L"\\/") == std::wstring::npos ? 0 : g_directory.find_last_of(L"\\/"));

    wchar_t* data = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramData, 0, nullptr, &data)))
    {
        // Only SYSTEM and administrators: the log names the devices that connect.
        std::wstring folder = std::wstring(data) + L"\\LiteRemote";
        SECURITY_ATTRIBUTES restricted = { sizeof(restricted) };
        ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", SDDL_REVISION_1, &restricted.lpSecurityDescriptor, nullptr);
        CreateDirectoryW(folder.c_str(), &restricted);
        LocalFree(restricted.lpSecurityDescriptor);
        g_logPath = folder + L"\\app.log";
        CoTaskMemFree(data);
    }

    SERVICE_TABLE_ENTRYW table[] = { { const_cast<wchar_t*>(kName), ServiceMain }, { nullptr, nullptr } };
    if (!StartServiceCtrlDispatcherW(table))
    {
        fwprintf(stderr, L"This program runs only as a service (error %lu).\n", GetLastError());
        return 1;
    }
    return 0;
}
