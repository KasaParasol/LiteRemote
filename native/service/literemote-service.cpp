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
//
// UAC prompts and the lock screen are on the secure desktop, which only SYSTEM can
// capture and operate. The app does not run as SYSTEM; instead it asks this service,
// over a named pipe, to start just its two helpers that need it:
//
//   literemote-service.exe --run <pipe> tilecast --rect <left> <top> <right> <bottom>
//   literemote-service.exe --run <pipe> inputctl
//
// The app starts this command like the helper itself. The command passes its own stdin, stdout
// and stderr on to the helper that the service starts, and ends when the helper does. The
// service only accepts requests from processes of the app it started, and only starts the app
// with the pipe's name (--helper-pipe) if the user is an administrator: a standard user
// must not get to operate UAC prompts and SYSTEM's windows.
//
// The app's output goes to %ProgramData%\LiteRemote\app.log (app.log.1 before that).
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
#include <cstdint>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>

static const wchar_t kName[] = L"LiteRemote";

static SERVICE_STATUS_HANDLE g_status;
static SERVICE_STATUS g_state = { SERVICE_WIN32_OWN_PROCESS };
static HANDLE g_stop;            // set when the service is asked to stop
static HANDLE g_sessionChanged;  // set on sign-in, sign-out and console switches
static std::wstring g_command;   // the program and its arguments, quoted
static std::wstring g_directory; // working directory: where the program is
static std::wstring g_logPath;
static std::wstring g_pipeName;  // where the app asks for helpers; empty if that is not possible

// The running app, for the thread that starts helpers. Also held while handles that
// a new process shall inherit are open, so that no other new process gets them.
static SRWLOCK g_appLock = SRWLOCK_INIT;
static HANDLE g_appJob;          // null unless the app may have helpers
static DWORD g_appSession;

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
        AcquireSRWLockExclusive(&g_appLock);
        g_appJob = nullptr; // no more helpers
        ReleaseSRWLockExclusive(&g_appLock);
        TerminateJobObject(job, 1); // the app and everything it started
        WaitForSingleObject(process, 10000);
        CloseHandle(process);
        CloseHandle(job);
        process = job = nullptr;
    }
};

static bool IsElevated(HANDLE token)
{
    TOKEN_ELEVATION elevation = {};
    DWORD size;
    return GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size) && elevation.TokenIsElevated;
}

static App Launch(DWORD session)
{
    App app;
    HANDLE token = UserToken(session);
    if (!token) return app;
    const bool helpers = !g_pipeName.empty() && IsElevated(token);
    AcquireSRWLockExclusive(&g_appLock);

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
    if (helpers) command += L" --helper-pipe=" + g_pipeName;
    const BOOL started = CreateProcessAsUserW(token, nullptr, command.data(), nullptr, nullptr, TRUE,
                                              CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
                                              environment, g_directory.c_str(), &startup, &process);
    const DWORD error = GetLastError();
    if (environment) DestroyEnvironmentBlock(environment);
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    CloseHandle(token);
    if (!started)
    {
        ReleaseSRWLockExclusive(&g_appLock);
        Log(L"could not start the app in session %lu (error %lu)", session, error);
        return app;
    }

    // Closing the job ends the app's own child processes too.
    app.job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(app.job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
    if (AssignProcessToJobObject(app.job, process.hProcess) && helpers)
    {
        g_appJob = app.job;
        g_appSession = session;
    }
    ReleaseSRWLockExclusive(&g_appLock);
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

// ------------------------------------------------------------------ helpers as SYSTEM

static const wchar_t kPipePrefix[] = L"\\\\.\\pipe\\";

struct HelperRequest
{
    uint64_t Handles[3];  // stdin, stdout, stderr in the asking process
    int32_t Capture;      // 1: tilecast --rect with this rectangle; 0: inputctl
    int32_t Rect[4];
};

struct HelperReply
{
    uint32_t Error;
    uint32_t Reserved;
    uint64_t Process;     // handle in the asking process
};

static std::wstring OwnFolder()
{
    wchar_t path[MAX_PATH] = L"";
    GetModuleFileNameW(nullptr, path, _countof(path));
    std::wstring folder = path;
    return folder.substr(0, folder.find_last_of(L'\\') + 1);
}

/// The helpers are always those next to this program, whatever is asked for.
static std::wstring HelperCommand(const HelperRequest& request)
{
    std::wstring command = L"\"" + OwnFolder() + (request.Capture ? L"tilecast.exe\" --rect" : L"inputctl.exe\"");
    if (request.Capture) for (int32_t value : request.Rect) command += L" " + std::to_wstring(value);
    return command;
}

/// This service's own token, for a process in the user's session.
static HANDLE SystemToken(DWORD session)
{
    HANDLE own = nullptr, token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY, &own)) return nullptr;
    if (!DuplicateTokenEx(own, MAXIMUM_ALLOWED, nullptr, SecurityImpersonation, TokenPrimary, &token)) token = nullptr;
    if (token && !SetTokenInformation(token, TokenSessionId, &session, sizeof(session)))
    {
        const DWORD error = GetLastError();
        CloseHandle(token);
        token = nullptr;
        SetLastError(error);
    }
    const DWORD error = GetLastError();
    CloseHandle(own);
    SetLastError(error);
    return token;
}

/// Starts a helper as SYSTEM with the client's standard handles. Called with g_appLock held.
static DWORD StartHelper(HANDLE client, const HelperRequest& request, HelperReply& reply)
{
    BOOL ours = FALSE;
    if (!g_appJob || !IsProcessInJob(client, g_appJob, &ours) || !ours) return ERROR_ACCESS_DENIED;

    HANDLE handles[3] = {};
    HANDLE token = nullptr;
    PROCESS_INFORMATION process = {};
    DWORD error = NO_ERROR;
    for (int i = 0; i < 3 && !error; i++)
    {
        if (!DuplicateHandle(client, reinterpret_cast<HANDLE>(static_cast<uintptr_t>(request.Handles[i])), GetCurrentProcess(),
                             &handles[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) error = GetLastError();
    }
    if (!error && !(token = SystemToken(g_appSession))) error = GetLastError();
    if (!error)
    {
        STARTUPINFOW startup = { sizeof(startup) };
        startup.lpDesktop = const_cast<wchar_t*>(L"winsta0\\default");
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = handles[0];
        startup.hStdOutput = handles[1];
        startup.hStdError = handles[2];
        std::wstring command = HelperCommand(request);
        if (!CreateProcessAsUserW(token, nullptr, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED,
                                  nullptr, OwnFolder().c_str(), &startup, &process)) error = GetLastError();
    }
    if (!error)
    {
        // It ends with the app, and the client can wait for it but not control it.
        HANDLE remote = nullptr;
        if (!AssignProcessToJobObject(g_appJob, process.hProcess) ||
            !DuplicateHandle(GetCurrentProcess(), process.hProcess, client, &remote, SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, 0))
        {
            error = GetLastError();
            TerminateProcess(process.hProcess, 1);
        }
        else
        {
            reply.Process = reinterpret_cast<uintptr_t>(remote);
            ResumeThread(process.hThread);
        }
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
    if (token) CloseHandle(token);
    for (HANDLE handle : handles) if (handle) CloseHandle(handle);
    return error;
}

/// Creates the pipe that ServeHelpers answers on. Its name is random, so that nothing else can have taken it.
static HANDLE CreateHelperPipe()
{
    GUID id;
    wchar_t text[40];
    if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, text, _countof(text))) return INVALID_HANDLE_VALUE;
    const std::wstring name = L"LiteRemote-" + std::wstring(text + 1, 36);
    // Only SYSTEM and elevated administrators.
    SECURITY_ATTRIBUTES restricted = { sizeof(restricted) };
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;;GA;;;SY)(A;;GRGW;;;BA)", SDDL_REVISION_1, &restricted.lpSecurityDescriptor, nullptr))
        return INVALID_HANDLE_VALUE;
    const HANDLE pipe = CreateNamedPipeW((kPipePrefix + name).c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                                         PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                                         1, 1024, 1024, 0, &restricted);
    LocalFree(restricted.lpSecurityDescriptor);
    if (pipe != INVALID_HANDLE_VALUE) g_pipeName = name;
    return pipe;
}

/// Runs on its own thread until the service's process ends.
static void ServeHelpers(HANDLE pipe)
{
    for (;;)
    {
        if (!ConnectNamedPipe(pipe, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED)
        {
            DisconnectNamedPipe(pipe);
            Sleep(100);
            continue;
        }
        HelperRequest request = {};
        HelperReply reply = {};
        DWORD size = 0;
        ULONG id = 0;
        if (ReadFile(pipe, &request, sizeof(request), &size, nullptr) && size == sizeof(request) && GetNamedPipeClientProcessId(pipe, &id))
        {
            HANDLE client = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id);
            if (!client) reply.Error = GetLastError();
            else
            {
                AcquireSRWLockExclusive(&g_appLock);
                reply.Error = StartHelper(client, request, reply);
                ReleaseSRWLockExclusive(&g_appLock);
                CloseHandle(client);
            }
            if (reply.Error) Log(L"could not start %s for process %lu (error %u)", request.Capture ? L"tilecast" : L"inputctl", id, reply.Error);
            if (WriteFile(pipe, &reply, sizeof(reply), &size, nullptr)) FlushFileBuffers(pipe);
        }
        DisconnectNamedPipe(pipe);
    }
}

/// "--run <pipe> <helper> [arguments...]", started by the app: see the top of this file.
static int RunHelper(int argc, wchar_t** argv)
{
    HelperRequest request = {};
    if (argc == 5 + 4 && wcscmp(argv[3], L"tilecast") == 0 && wcscmp(argv[4], L"--rect") == 0)
    {
        request.Capture = 1;
        for (int i = 0; i < 4; i++) request.Rect[i] = _wtoi(argv[5 + i]);
    }
    else if (argc != 4 || wcscmp(argv[3], L"inputctl") != 0)
    {
        fwprintf(stderr, L"usage: literemote-service.exe --run <pipe> inputctl | tilecast --rect <left> <top> <right> <bottom>\n");
        return 2;
    }
    const DWORD ids[3] = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
    for (int i = 0; i < 3; i++) request.Handles[i] = reinterpret_cast<uintptr_t>(GetStdHandle(ids[i]));

    HelperReply reply = {};
    DWORD size = 0;
    if (!CallNamedPipeW((std::wstring(kPipePrefix) + argv[2]).c_str(), &request, sizeof(request), &reply, sizeof(reply), &size, 10000))
        reply.Error = GetLastError();
    else if (size != sizeof(reply)) reply.Error = ERROR_INVALID_DATA;
    HANDLE helper = reinterpret_cast<HANDLE>(static_cast<uintptr_t>(reply.Process));
    if (reply.Error)
    {
        // Everything but the secure desktop works without the service's help, too.
        fwprintf(stderr, L"the service did not start the helper (error %u); UAC prompts and the lock screen are out of reach\n", reply.Error);
        STARTUPINFOW startup = { sizeof(startup) };
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        for (DWORD id : ids) SetHandleInformation(GetStdHandle(id), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        PROCESS_INFORMATION process = {};
        std::wstring command = HelperCommand(request);
        if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process))
        {
            fwprintf(stderr, L"could not start the helper (error %lu)\n", GetLastError());
            return 1;
        }
        helper = process.hProcess;
    }
    // Only the helper uses the pipes from here on.
    for (DWORD id : ids) CloseHandle(GetStdHandle(id));
    WaitForSingleObject(helper, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(helper, &code);
    ExitProcess(code); // not through the C runtime, which would use the closed handles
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
    const HANDLE pipe = CreateHelperPipe();
    if (pipe != INVALID_HANDLE_VALUE) std::thread(ServeHelpers, pipe).detach();
    else Log(L"no pipe for helpers (error %lu): UAC prompts and the lock screen are out of reach", GetLastError());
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
    if (argc >= 4 && wcscmp(argv[1], L"--run") == 0) return RunHelper(argc, argv);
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
