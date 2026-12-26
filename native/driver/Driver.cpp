// Copyright (c) Microsoft Corporation
// Copyright 2026 KasaParasol
// SPDX-License-Identifier: MS-PL

// LiteRemote display: an indirect display (IddCx) driver whose monitors are plugged and
// unplugged one by one through IOCTLs. Monitors belong to the file handle that
// created them and disappear when that handle closes, so a crashed host never
// leaves phantom displays behind.
//
// The driver structure follows Microsoft's IddSampleDriver.

#define WIN32_NO_STATUS
#include <windows.h>
#undef WIN32_NO_STATUS
#include <ntstatus.h>
#include <bugcodes.h>
#include <wudfwdm.h>
#include <wdf.h>
#include <iddcx.h>
#include <dxgi1_5.h>
#include <d3d11_2.h>
#include <avrt.h>
#include <wrl.h>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

#include "../shared/protocol.h"
#include "Edid.h"

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::Event;

struct Mode
{
    UINT32 Width, Height, RefreshHz;
};

// ---------------------------------------------------------------- swap chain

// The desktop image is captured in user mode by the host application; the
// driver only has to keep the swap chain moving.
class SwapChainProcessor
{
public:
    SwapChainProcessor(IDDCX_SWAPCHAIN swapChain, ComPtr<ID3D11Device> device, HANDLE newFrame)
        : m_swapChain(swapChain), m_device(device), m_newFrame(newFrame)
    {
        m_stop.Attach(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        m_thread = std::thread([this] { Run(); });
    }

    ~SwapChainProcessor()
    {
        SetEvent(m_stop.Get());
        m_thread.join();
    }

private:
    void Run()
    {
        DWORD task = 0;
        HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Distribution", &task);
        Process();
        // Deleting the swap chain makes the OS assign a new one if the monitor is still active.
        WdfObjectDelete(m_swapChain);
        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    }

    void Process()
    {
        ComPtr<IDXGIDevice> dxgiDevice;
        if (FAILED(m_device.As(&dxgiDevice))) return;

        IDARG_IN_SWAPCHAINSETDEVICE setDevice = {};
        setDevice.pDevice = dxgiDevice.Get();
        if (FAILED(IddCxSwapChainSetDevice(m_swapChain, &setDevice))) return;

        for (;;)
        {
            IDARG_OUT_RELEASEANDACQUIREBUFFER buffer = {};
            HRESULT hr = IddCxSwapChainReleaseAndAcquireBuffer(m_swapChain, &buffer);
            if (hr == E_PENDING)
            {
                HANDLE handles[] = { m_newFrame, m_stop.Get() };
                DWORD wait = WaitForMultipleObjects(ARRAYSIZE(handles), handles, FALSE, 16);
                if (wait == WAIT_OBJECT_0 || wait == WAIT_TIMEOUT) continue;
                return;
            }
            if (FAILED(hr)) return;

            ComPtr<IDXGIResource> surface;
            surface.Attach(buffer.MetaData.pSurface);
            surface.Reset();
            if (FAILED(IddCxSwapChainFinishedProcessingFrame(m_swapChain))) return;
            if (WaitForSingleObject(m_stop.Get(), 0) == WAIT_OBJECT_0) return;
        }
    }

    IDDCX_SWAPCHAIN m_swapChain;
    ComPtr<ID3D11Device> m_device;
    HANDLE m_newFrame;
    Event m_stop;
    std::thread m_thread;
};

// ------------------------------------------------------------------ contexts

struct Monitor
{
    IDDCX_MONITOR Object = nullptr;
    WDFFILEOBJECT Owner = nullptr;
    Mode CurrentMode = {};
};

// The installer creates exactly one device node, so driver state is global.
struct AdapterState
{
    IDDCX_ADAPTER Adapter = nullptr;
    bool AdapterReady = false;

    // Serializes plug/unplug. Never taken by callbacks that IddCx may invoke
    // while a plug/unplug call is in progress.
    std::mutex OperationLock;
};
static AdapterState g_state;

// EvtIddCxParseMonitorDescription receives nothing but the EDID, so the
// monitors have to be reachable by serial number.
static std::mutex g_monitorsLock;
static std::map<UINT32, Monitor> g_monitors;

struct MonitorContext { Mode CurrentMode; SwapChainProcessor* Processor; };
WDF_DECLARE_CONTEXT_TYPE(MonitorContext);

// --------------------------------------------------------------------- modes

static void FillSignalInfo(DISPLAYCONFIG_VIDEO_SIGNAL_INFO& info, const Mode& mode, bool monitorMode)
{
    info.totalSize.cx = info.activeSize.cx = mode.Width;
    info.totalSize.cy = info.activeSize.cy = mode.Height;
    info.AdditionalSignalInfo.vSyncFreqDivider = monitorMode ? 0 : 1;
    info.AdditionalSignalInfo.videoStandard = 255;
    info.vSyncFreq = { mode.RefreshHz, 1 };
    info.hSyncFreq = { mode.RefreshHz * mode.Height, 1 };
    info.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;
    info.pixelRate = static_cast<UINT64>(mode.RefreshHz) * mode.Width * mode.Height;
}

static NTSTATUS EvtParseMonitorDescription(const IDARG_IN_PARSEMONITORDESCRIPTION* in,
                                           IDARG_OUT_PARSEMONITORDESCRIPTION* out)
{
    if (in->MonitorDescription.Type != IDDCX_MONITOR_DESCRIPTION_TYPE_EDID ||
        in->MonitorDescription.DataSize < sizeof(Edid))
        return STATUS_INVALID_PARAMETER;

    Mode mode;
    {
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        auto it = g_monitors.find(EdidSerial(in->MonitorDescription.pData));
        if (it == g_monitors.end()) return STATUS_INVALID_PARAMETER;
        mode = it->second.CurrentMode;
    }

    out->MonitorModeBufferOutputCount = 1;
    out->PreferredMonitorModeIdx = 0;
    if (in->MonitorModeBufferInputCount == 0) return STATUS_SUCCESS;

    IDDCX_MONITOR_MODE& result = in->pMonitorModes[0];
    result = {};
    result.Size = sizeof(result);
    result.Origin = IDDCX_MONITOR_MODE_ORIGIN_MONITORDESCRIPTOR;
    FillSignalInfo(result.MonitorVideoSignalInfo, mode, true);
    return STATUS_SUCCESS;
}

static NTSTATUS EvtGetDefaultModes(IDDCX_MONITOR, const IDARG_IN_GETDEFAULTDESCRIPTIONMODES*,
                                   IDARG_OUT_GETDEFAULTDESCRIPTIONMODES*)
{
    return STATUS_NOT_IMPLEMENTED;  // every monitor has an EDID
}

static NTSTATUS EvtQueryTargetModes(IDDCX_MONITOR monitor, const IDARG_IN_QUERYTARGETMODES* in,
                                    IDARG_OUT_QUERYTARGETMODES* out)
{
    out->TargetModeBufferOutputCount = 1;
    if (in->TargetModeBufferInputCount == 0) return STATUS_SUCCESS;

    IDDCX_TARGET_MODE& result = in->pTargetModes[0];
    result = {};
    result.Size = sizeof(result);
    FillSignalInfo(result.TargetVideoSignalInfo.targetVideoSignalInfo,
                   WdfObjectGet_MonitorContext(monitor)->CurrentMode, false);
    return STATUS_SUCCESS;
}

static NTSTATUS EvtCommitModes(IDDCX_ADAPTER, const IDARG_IN_COMMITMODES*)
{
    return STATUS_SUCCESS;
}

// --------------------------------------------------- swap chain assignment

static HRESULT CreateRenderDevice(LUID luid, ComPtr<ID3D11Device>& device)
{
    ComPtr<IDXGIFactory5> factory;
    HRESULT hr = CreateDXGIFactory2(0, IID_PPV_ARGS(&factory));
    if (FAILED(hr)) return hr;
    ComPtr<IDXGIAdapter1> adapter;
    hr = factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter));
    if (FAILED(hr)) return hr;
    return D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                             D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                             &device, nullptr, nullptr);
}

static NTSTATUS EvtAssignSwapChain(IDDCX_MONITOR monitor, const IDARG_IN_SETSWAPCHAIN* in)
{
    MonitorContext* context = WdfObjectGet_MonitorContext(monitor);
    delete context->Processor;
    context->Processor = nullptr;

    ComPtr<ID3D11Device> device;
    if (FAILED(CreateRenderDevice(in->RenderAdapterLuid, device)))
    {
        // Deleting the swap chain tells the OS to retry with a fresh one.
        WdfObjectDelete(in->hSwapChain);
        return STATUS_SUCCESS;
    }
    context->Processor = new SwapChainProcessor(in->hSwapChain, device, in->hNextSurfaceAvailable);
    return STATUS_SUCCESS;
}

static NTSTATUS EvtUnassignSwapChain(IDDCX_MONITOR monitor)
{
    MonitorContext* context = WdfObjectGet_MonitorContext(monitor);
    delete context->Processor;
    context->Processor = nullptr;
    return STATUS_SUCCESS;
}

static void EvtMonitorCleanup(WDFOBJECT object)
{
    MonitorContext* context = WdfObjectGet_MonitorContext(object);
    delete context->Processor;
    context->Processor = nullptr;
}

// -------------------------------------------------------------- plug/unplug

static NTSTATUS AddMonitor(WDFFILEOBJECT owner,
                           const LRD_ADD_REQUEST& request, LRD_ADD_RESPONSE& response)
{
    if (request.Serial == 0 || request.ConnectorIndex >= LRD_MAX_MONITORS ||
        request.Width < 320 || request.Width > 7680 || request.Height < 200 || request.Height > 7680 ||
        request.RefreshHz < 24 || request.RefreshHz > 240 ||
        request.WidthMm == 0 || request.WidthMm > 4095 || request.HeightMm == 0 || request.HeightMm > 4095)
        return STATUS_INVALID_PARAMETER;

    std::lock_guard<std::mutex> operation(g_state.OperationLock);
    if (!g_state.AdapterReady) return STATUS_DEVICE_NOT_READY;

    const Mode mode = { request.Width, request.Height, request.RefreshHz };
    {
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        if (g_monitors.count(request.Serial)) return STATUS_OBJECTID_EXISTS;
        Monitor entry;
        entry.Owner = owner;
        entry.CurrentMode = mode;
        g_monitors[request.Serial] = entry;
    }
    auto forget = [&] {
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        g_monitors.erase(request.Serial);
    };

    Edid edid = BuildEdid(request.Serial, request.ConnectorIndex, request.WidthMm, request.HeightMm);

    IDDCX_MONITOR_INFO info = {};
    info.Size = sizeof(info);
    info.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_HDMI;
    info.ConnectorIndex = request.ConnectorIndex;
    info.MonitorContainerId = request.ContainerId;
    info.MonitorDescription.Size = sizeof(info.MonitorDescription);
    info.MonitorDescription.Type = IDDCX_MONITOR_DESCRIPTION_TYPE_EDID;
    info.MonitorDescription.DataSize = static_cast<UINT>(edid.size());
    info.MonitorDescription.pData = edid.data();

    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, MonitorContext);
    attributes.EvtCleanupCallback = EvtMonitorCleanup;

    IDARG_IN_MONITORCREATE create = {};
    create.ObjectAttributes = &attributes;
    create.pMonitorInfo = &info;
    IDARG_OUT_MONITORCREATE created = {};
    NTSTATUS status = IddCxMonitorCreate(g_state.Adapter, &create, &created);
    if (!NT_SUCCESS(status)) { forget(); return status; }

    MonitorContext* context = WdfObjectGet_MonitorContext(created.MonitorObject);
    context->CurrentMode = mode;
    context->Processor = nullptr;

    IDARG_OUT_MONITORARRIVAL arrival = {};
    status = IddCxMonitorArrival(created.MonitorObject, &arrival);
    if (!NT_SUCCESS(status))
    {
        WdfObjectDelete(created.MonitorObject);
        forget();
        return status;
    }

    {
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        g_monitors[request.Serial].Object = created.MonitorObject;
    }
    response.AdapterLuid = arrival.OsAdapterLuid;
    response.TargetId = arrival.OsTargetId;
    return STATUS_SUCCESS;
}

static NTSTATUS RemoveMonitor(WDFFILEOBJECT owner, UINT32 serial)
{
    std::lock_guard<std::mutex> operation(g_state.OperationLock);
    IDDCX_MONITOR object;
    {
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        auto it = g_monitors.find(serial);
        if (it == g_monitors.end()) return STATUS_NOT_FOUND;
        if (it->second.Owner != owner) return STATUS_ACCESS_DENIED;
        object = it->second.Object;
    }
    NTSTATUS status = IddCxMonitorDeparture(object);
    std::lock_guard<std::mutex> lock(g_monitorsLock);
    g_monitors.erase(serial);
    return status;
}

static void EvtFileCleanup(WDFFILEOBJECT file)
{
    std::vector<UINT32> serials;
    {
        std::lock_guard<std::mutex> operation(g_state.OperationLock);  // let a pending add finish
        std::lock_guard<std::mutex> lock(g_monitorsLock);
        for (auto& [serial, monitor] : g_monitors)
            if (monitor.Owner == file) serials.push_back(serial);
    }
    for (UINT32 serial : serials) RemoveMonitor(file, serial);
}

static void EvtIoControl(WDFDEVICE, WDFREQUEST request, size_t, size_t, ULONG code)
{
    WDFFILEOBJECT file = WdfRequestGetFileObject(request);
    NTSTATUS status = STATUS_INVALID_DEVICE_REQUEST;
    size_t written = 0;

    if (code == IOCTL_LRD_ADD)
    {
        LRD_ADD_REQUEST* in = nullptr;
        LRD_ADD_RESPONSE* out = nullptr;
        status = WdfRequestRetrieveInputBuffer(request, sizeof(*in), reinterpret_cast<void**>(&in), nullptr);
        if (NT_SUCCESS(status))
            status = WdfRequestRetrieveOutputBuffer(request, sizeof(*out), reinterpret_cast<void**>(&out), nullptr);
        if (NT_SUCCESS(status))
        {
            // Buffered I/O shares one buffer for input and output.
            const LRD_ADD_REQUEST copy = *in;
            LRD_ADD_RESPONSE response = {};
            status = AddMonitor(file, copy, response);
            if (NT_SUCCESS(status)) { *out = response; written = sizeof(*out); }
        }
    }
    else if (code == IOCTL_LRD_REMOVE)
    {
        LRD_REMOVE_REQUEST* in = nullptr;
        status = WdfRequestRetrieveInputBuffer(request, sizeof(*in), reinterpret_cast<void**>(&in), nullptr);
        if (NT_SUCCESS(status)) status = RemoveMonitor(file, in->Serial);
    }
    WdfRequestCompleteWithInformation(request, status, written);
}

// ------------------------------------------------------------ device/driver

static NTSTATUS EvtAdapterInitFinished(IDDCX_ADAPTER, const IDARG_IN_ADAPTER_INIT_FINISHED* in)
{
    std::lock_guard<std::mutex> operation(g_state.OperationLock);
    g_state.AdapterReady = NT_SUCCESS(in->AdapterInitStatus);
    return STATUS_SUCCESS;
}

static NTSTATUS EvtD0Entry(WDFDEVICE device, WDF_POWER_DEVICE_STATE)
{
    if (g_state.Adapter) return STATUS_SUCCESS;  // resuming from a low-power state

    IDDCX_ENDPOINT_VERSION version = {};
    version.Size = sizeof(version);
    version.MajorVer = 1;

    IDDCX_ADAPTER_CAPS caps = {};
    caps.Size = sizeof(caps);
    caps.MaxMonitorsSupported = LRD_MAX_MONITORS;
    caps.EndPointDiagnostics.Size = sizeof(caps.EndPointDiagnostics);
    caps.EndPointDiagnostics.GammaSupport = IDDCX_FEATURE_IMPLEMENTATION_NONE;
    caps.EndPointDiagnostics.TransmissionType = IDDCX_TRANSMISSION_TYPE_WIRED_OTHER;
    caps.EndPointDiagnostics.pEndPointFriendlyName = L"LiteRemote";
    caps.EndPointDiagnostics.pEndPointManufacturerName = L"LiteRemote";
    caps.EndPointDiagnostics.pEndPointModelName = L"LiteRemote Display";
    caps.EndPointDiagnostics.pFirmwareVersion = &version;
    caps.EndPointDiagnostics.pHardwareVersion = &version;

    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);

    IDARG_IN_ADAPTER_INIT init = {};
    init.WdfDevice = device;
    init.pCaps = &caps;
    init.ObjectAttributes = &attributes;
    IDARG_OUT_ADAPTER_INIT result = {};

    std::lock_guard<std::mutex> operation(g_state.OperationLock);
    NTSTATUS status = IddCxAdapterInitAsync(&init, &result);
    if (NT_SUCCESS(status)) g_state.Adapter = result.AdapterObject;
    return status;
}

static void EvtDeviceCleanup(WDFOBJECT)
{
    std::lock_guard<std::mutex> operation(g_state.OperationLock);
    std::lock_guard<std::mutex> lock(g_monitorsLock);
    g_monitors.clear();
    g_state.Adapter = nullptr;
    g_state.AdapterReady = false;
}

static NTSTATUS EvtDeviceAdd(WDFDRIVER, PWDFDEVICE_INIT init)
{
    WDF_PNPPOWER_EVENT_CALLBACKS power;
    WDF_PNPPOWER_EVENT_CALLBACKS_INIT(&power);
    power.EvtDeviceD0Entry = EvtD0Entry;
    WdfDeviceInitSetPnpPowerEventCallbacks(init, &power);

    WDF_FILEOBJECT_CONFIG file;
    WDF_FILEOBJECT_CONFIG_INIT(&file, WDF_NO_EVENT_CALLBACK, WDF_NO_EVENT_CALLBACK, EvtFileCleanup);
    WdfDeviceInitSetFileObjectConfig(init, &file, WDF_NO_OBJECT_ATTRIBUTES);

    IDD_CX_CLIENT_CONFIG config;
    IDD_CX_CLIENT_CONFIG_INIT(&config);
    config.EvtIddCxDeviceIoControl = EvtIoControl;
    config.EvtIddCxAdapterInitFinished = EvtAdapterInitFinished;
    config.EvtIddCxParseMonitorDescription = EvtParseMonitorDescription;
    config.EvtIddCxMonitorGetDefaultDescriptionModes = EvtGetDefaultModes;
    config.EvtIddCxMonitorQueryTargetModes = EvtQueryTargetModes;
    config.EvtIddCxAdapterCommitModes = EvtCommitModes;
    config.EvtIddCxMonitorAssignSwapChain = EvtAssignSwapChain;
    config.EvtIddCxMonitorUnassignSwapChain = EvtUnassignSwapChain;
    NTSTATUS status = IddCxDeviceInitConfig(init, &config);
    if (!NT_SUCCESS(status)) return status;

    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);
    attributes.EvtCleanupCallback = EvtDeviceCleanup;

    WDFDEVICE device;
    status = WdfDeviceCreate(&init, &attributes, &device);
    if (!NT_SUCCESS(status)) return status;

    status = WdfDeviceCreateDeviceInterface(device, &GUID_DEVINTERFACE_LRDISPLAY, nullptr);
    if (!NT_SUCCESS(status)) return status;
    return IddCxDeviceInitialize(device);
}

extern "C" DRIVER_INITIALIZE DriverEntry;

extern "C" NTSTATUS DriverEntry(PDRIVER_OBJECT driver, PUNICODE_STRING registryPath)
{
    WDF_DRIVER_CONFIG config;
    WDF_DRIVER_CONFIG_INIT(&config, EvtDeviceAdd);
    return WdfDriverCreate(driver, registryPath, WDF_NO_OBJECT_ATTRIBUTES, &config, WDF_NO_HANDLE);
}
