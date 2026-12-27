// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Where tilecast gets its picture from: a real display or a test generator.
// Either way the picture lives in a GPU texture, so that the rest of the
// pipeline never has to copy whole frames to the CPU.
#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "../shared/InputDesktop.h"
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

using Microsoft::WRL::ComPtr;

/// Milliseconds on a monotonic clock.
inline double Now()
{
    static const double period = [] { LARGE_INTEGER f; QueryPerformanceFrequency(&f); return 1000.0 / f.QuadPart; }();
    LARGE_INTEGER counter;
    QueryPerformanceCounter(&counter);
    return counter.QuadPart * period;
}

inline void Check(HRESULT hr, const char* what)
{
    if (SUCCEEDED(hr)) return;
    char text[128];
    sprintf_s(text, "%s failed (0x%08lX)", what, hr);
    throw std::runtime_error(text);
}

/// The display asked for is not part of the desktop (any more).
struct DisplayGone : std::runtime_error
{
    DisplayGone() : std::runtime_error("display not found") {}
};

struct Rect
{
    int Left = 0, Top = 0, Right = 0, Bottom = 0;

    bool Empty() const { return Left >= Right || Top >= Bottom; }
    int Width() const { return Right - Left; }
    int Height() const { return Bottom - Top; }
    int Area() const { return Empty() ? 0 : Width() * Height(); }

    Rect Intersect(const Rect& o) const
    {
        return { std::max(Left, o.Left), std::max(Top, o.Top), std::min(Right, o.Right), std::min(Bottom, o.Bottom) };
    }
    bool Intersects(const Rect& o) const { return !Intersect(o).Empty(); }
    void Include(const Rect& o)
    {
        if (o.Empty()) return;
        if (Empty()) *this = o;
        else *this = { std::min(Left, o.Left), std::min(Top, o.Top), std::max(Right, o.Right), std::max(Bottom, o.Bottom) };
    }
    Rect Offset(int dx, int dy) const { return { Left + dx, Top + dy, Right + dx, Bottom + dy }; }
};

/// Pixels that were copied from one place to another, as when a window scrolls.
struct Move
{
    Rect Destination;
    int SourceX = 0, SourceY = 0;

    Rect Source() const { return Destination.Offset(SourceX - Destination.Left, SourceY - Destination.Top); }
};

/// What happened since the last update. Moves happen first, in order, then the dirty rectangles.
struct Changes
{
    std::vector<Move> Moves;
    std::vector<Rect> Dirty;  // includes the destinations of the moves
};

struct Pointer
{
    bool Visible = false;
    bool Moved = false;
    int X = 0, Y = 0;  // top left corner of the shape

    bool ShapeChanged = false;
    int Width = 0, Height = 0, HotX = 0, HotY = 0;
    std::vector<uint8_t> Rgba;
};

class Source
{
public:
    virtual ~Source() = default;
    /// Waits up to `timeout` ms for a change and updates Picture().
    virtual void Update(int timeout, Changes& changes, Pointer& pointer) = 0;
    /// The newest picture, or null before the first one. Shader resource, BGRA.
    virtual ID3D11Texture2D* Picture() = 0;
    virtual ID3D11Device* Device() = 0;
    /// Changes whenever the device or the picture texture is replaced: everything has to be sent again.
    virtual uint32_t Generation() const = 0;
};

inline ComPtr<ID3D11Texture2D> CreatePicture(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format)
{
    D3D11_TEXTURE2D_DESC description = {};
    description.Width = width;
    description.Height = height;
    description.MipLevels = 1;
    description.ArraySize = 1;
    description.Format = format;
    description.SampleDesc.Count = 1;
    description.Usage = D3D11_USAGE_DEFAULT;
    description.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    ComPtr<ID3D11Texture2D> texture;
    Check(device->CreateTexture2D(&description, nullptr, &texture), "creating the picture texture");
    return texture;
}

/// Desktop Duplication of one display, found by its position on the desktop.
class DisplaySource : public Source
{
public:
    explicit DisplaySource(const RECT& place) : m_place(place)
    {
        try
        {
            Open();
        }
        catch (const DisplayGone&)
        {
            throw;
        }
        catch (const std::exception& error)
        {
            // Started while the screen is locked: Update keeps trying.
            std::cerr << error.what() << "; waiting" << std::endl;
            m_failures = 1;
        }
    }

    ID3D11Texture2D* Picture() override { return m_picture.Get(); }
    ID3D11Device* Device() override { return m_d3d.Get(); }
    uint32_t Generation() const override { return m_generation; }

    void Update(int timeout, Changes& changes, Pointer& pointer) override
    {
        if (!m_duplication && !Reopen()) return;

        DXGI_OUTDUPL_FRAME_INFO info = {};
        ComPtr<IDXGIResource> resource;
        HRESULT hr = m_duplication->AcquireNextFrame(timeout, &info, &resource);
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) return;
        if (FAILED(hr))
        {
            // Mode change, UAC prompt or lock screen: the duplication has to be set up again.
            m_duplication.Reset();
            return;
        }
        try
        {
            if (info.LastPresentTime.QuadPart != 0 || !m_picture) Copy(resource.Get(), info, changes);
            if (info.LastMouseUpdateTime.QuadPart != 0) ReadPointer(info, pointer);
            m_duplication->ReleaseFrame();
        }
        catch (const std::exception& error)
        {
            std::cerr << error.what() << std::endl;
            m_duplication.Reset();
        }
    }

private:
    bool Reopen()
    {
        Sleep(m_failures > 20 ? 250 : 50);
        try
        {
            Open();
            if (m_failures > 0) std::cerr << "capturing again" << std::endl;
            m_failures = 0;
            return true;
        }
        catch (const DisplayGone&)
        {
            // A display that has been removed does not come back; one switching modes does.
            if (m_goneSince == 0) m_goneSince = Now();
            else if (Now() - m_goneSince > 3000) throw;
            return false;
        }
        catch (const std::exception& error)
        {
            // The lock screen and UAC prompts are on the secure desktop, which only SYSTEM
            // may capture. The service starts this program as SYSTEM; otherwise wait until it is gone.
            m_goneSince = 0;
            if (m_failures++ == 0) std::cerr << error.what() << "; waiting" << std::endl;
            return false;
        }
    }

    /// Picks the output whose desktop rectangle is closest to the one asked for,
    /// since the host's idea of it may be off by rounding.
    void Open()
    {
        m_desktop.Follow();  // a UAC prompt or the lock screen may have come or gone
        ComPtr<IDXGIFactory1> factory;
        Check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");
        ComPtr<IDXGIAdapter1> bestAdapter;
        ComPtr<IDXGIOutput> bestOutput;
        long long bestDistance = LLONG_MAX;
        ComPtr<IDXGIAdapter1> adapter;
        for (UINT a = 0; factory->EnumAdapters1(a, adapter.ReleaseAndGetAddressOf()) == S_OK; a++)
        {
            ComPtr<IDXGIOutput> output;
            for (UINT o = 0; adapter->EnumOutputs(o, output.ReleaseAndGetAddressOf()) == S_OK; o++)
            {
                DXGI_OUTPUT_DESC description;
                Check(output->GetDesc(&description), "IDXGIOutput::GetDesc");
                if (!description.AttachedToDesktop) continue;
                const RECT& r = description.DesktopCoordinates;
                const long long dx = (r.left + r.right) - (m_place.left + m_place.right);
                const long long dy = (r.top + r.bottom) - (m_place.top + m_place.bottom);
                const long long distance = dx * dx + dy * dy;
                const bool inside = (r.left + r.right) / 2 >= m_place.left && (r.left + r.right) / 2 < m_place.right &&
                                    (r.top + r.bottom) / 2 >= m_place.top && (r.top + r.bottom) / 2 < m_place.bottom;
                if (inside && distance < bestDistance)
                {
                    bestDistance = distance;
                    bestAdapter = adapter;
                    bestOutput = output;
                }
            }
        }
        if (!bestOutput) throw DisplayGone();

        // The device is kept while the adapter stays the same, so that the
        // textures built on it survive a lock screen or a UAC prompt.
        DXGI_ADAPTER_DESC1 adapterDescription;
        Check(bestAdapter->GetDesc1(&adapterDescription), "IDXGIAdapter1::GetDesc1");
        const bool sameAdapter = m_d3d && memcmp(&adapterDescription.AdapterLuid, &m_luid, sizeof(m_luid)) == 0;
        if (!sameAdapter)
        {
            Check(D3D11CreateDevice(bestAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION,
                                    m_d3d.ReleaseAndGetAddressOf(), nullptr, m_context.ReleaseAndGetAddressOf()), "D3D11CreateDevice");
            m_luid = adapterDescription.AdapterLuid;
            m_picture.Reset();
        }
        ComPtr<IDXGIOutput1> output1;
        Check(bestOutput.As(&output1), "IDXGIOutput1");
        Check(output1->DuplicateOutput(m_d3d.Get(), m_duplication.ReleaseAndGetAddressOf()), "DuplicateOutput");
        m_fresh = true;
        m_goneSince = 0;
    }

    int m_failures = 0;

    void Copy(IDXGIResource* resource, const DXGI_OUTDUPL_FRAME_INFO& info, Changes& changes)
    {
        ComPtr<ID3D11Texture2D> texture;
        Check(resource->QueryInterface(IID_PPV_ARGS(&texture)), "ID3D11Texture2D");
        D3D11_TEXTURE2D_DESC description;
        texture->GetDesc(&description);
        const Rect bounds = { 0, 0, static_cast<int>(description.Width), static_cast<int>(description.Height) };

        bool whole = m_fresh;
        if (m_picture)
        {
            D3D11_TEXTURE2D_DESC current;
            m_picture->GetDesc(&current);
            if (current.Width != description.Width || current.Height != description.Height || current.Format != description.Format)
                m_picture.Reset();
        }
        if (!m_picture)
        {
            m_picture = CreatePicture(m_d3d.Get(), description.Width, description.Height, description.Format);
            m_generation++;
            whole = true;
        }
        m_fresh = false;

        if (whole)
        {
            m_context->CopyResource(m_picture.Get(), texture.Get());
            changes.Moves.clear();
            changes.Dirty.push_back(bounds);
            return;
        }
        if (info.TotalMetadataBufferSize == 0) return;

        m_metadata.resize(info.TotalMetadataBufferSize);
        UINT size = 0;
        std::vector<Rect> copied;
        auto moves = reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(m_metadata.data());
        Check(m_duplication->GetFrameMoveRects(static_cast<UINT>(m_metadata.size()), moves, &size), "GetFrameMoveRects");
        for (UINT i = 0; i < size / sizeof(*moves); i++)
        {
            Move move = { ToRect(moves[i].DestinationRect), moves[i].SourcePoint.x, moves[i].SourcePoint.y };
            if (move.Destination.Intersect(bounds).Area() != move.Destination.Area() || move.Source().Intersect(bounds).Area() != move.Destination.Area())
            {
                copied.push_back(move.Destination.Intersect(bounds));  // never seen, but then it is just a change
                continue;
            }
            changes.Moves.push_back(move);
            copied.push_back(move.Destination);
        }
        auto rects = reinterpret_cast<RECT*>(m_metadata.data());
        Check(m_duplication->GetFrameDirtyRects(static_cast<UINT>(m_metadata.size()), rects, &size), "GetFrameDirtyRects");
        for (UINT i = 0; i < size / sizeof(*rects); i++) copied.push_back(ToRect(rects[i]).Intersect(bounds));

        // The frame already shows the result of the moves, so their destinations are copied like any change.
        for (const Rect& rect : copied)
        {
            if (rect.Empty()) continue;
            const D3D11_BOX box = { static_cast<UINT>(rect.Left), static_cast<UINT>(rect.Top), 0,
                                    static_cast<UINT>(rect.Right), static_cast<UINT>(rect.Bottom), 1 };
            m_context->CopySubresourceRegion(m_picture.Get(), 0, box.left, box.top, 0, texture.Get(), 0, &box);
            changes.Dirty.push_back(rect);
        }
    }

    // The pointer only arrives separately when Windows has not drawn it into the picture already.
    void ReadPointer(const DXGI_OUTDUPL_FRAME_INFO& info, Pointer& pointer)
    {
        pointer.Moved = true;
        pointer.Visible = info.PointerPosition.Visible != FALSE;
        pointer.X = info.PointerPosition.Position.x;
        pointer.Y = info.PointerPosition.Position.y;
        if (info.PointerShapeBufferSize == 0) return;

        std::vector<uint8_t> data(info.PointerShapeBufferSize);
        DXGI_OUTDUPL_POINTER_SHAPE_INFO shape = {};
        UINT size = 0;
        Check(m_duplication->GetFramePointerShape(static_cast<UINT>(data.size()), data.data(), &size, &shape), "GetFramePointerShape");

        const bool monochrome = shape.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME;
        pointer.ShapeChanged = true;
        pointer.Width = static_cast<int>(shape.Width);
        pointer.Height = static_cast<int>(monochrome ? shape.Height / 2 : shape.Height);
        pointer.HotX = static_cast<int>(shape.HotSpot.x);
        pointer.HotY = static_cast<int>(shape.HotSpot.y);
        pointer.Rgba.assign(static_cast<size_t>(pointer.Width) * pointer.Height * 4, 0);
        uint8_t* out = pointer.Rgba.data();
        for (int y = 0; y < pointer.Height; y++)
        {
            for (int x = 0; x < pointer.Width; x++, out += 4)
            {
                if (monochrome)
                {
                    const uint8_t bit = static_cast<uint8_t>(0x80 >> (x % 8));
                    const bool keep = data[static_cast<size_t>(y) * shape.Pitch + x / 8] & bit;                      // AND mask
                    const bool flip = data[static_cast<size_t>(y + pointer.Height) * shape.Pitch + x / 8] & bit;     // XOR mask
                    // "Invert the screen" (keep and flip) cannot be expressed; it is drawn black.
                    out[0] = out[1] = out[2] = !keep && flip ? 255 : 0;
                    out[3] = !keep || flip ? 255 : 0;
                }
                else
                {
                    const uint8_t* in = &data[static_cast<size_t>(y) * shape.Pitch + static_cast<size_t>(x) * 4];
                    out[0] = in[2];
                    out[1] = in[1];
                    out[2] = in[0];
                    if (shape.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) out[3] = in[3];
                    else out[3] = in[3] == 0 || in[0] || in[1] || in[2] ? 255 : 0;  // masked color
                }
            }
        }
    }

    static Rect ToRect(const RECT& r) { return { r.left, r.top, r.right, r.bottom }; }

    InputDesktop m_desktop;
    RECT m_place;
    LUID m_luid = {};
    ComPtr<ID3D11Device> m_d3d;
    ComPtr<ID3D11DeviceContext> m_context;
    ComPtr<IDXGIOutputDuplication> m_duplication;
    ComPtr<ID3D11Texture2D> m_picture;
    std::vector<uint8_t> m_metadata;
    uint32_t m_generation = 0;
    bool m_fresh = true;
    double m_goneSince = 0;
};

/// Left third: red/blue columns one pixel wide, which only 4:4:4 can carry.
/// Top right: a gradient with a white 64x64 box running along y = 300. The
/// gradient changes completely during one second out of every six.
/// Bottom right (from y = 400): horizontal bands, 8 rows each, that scroll up
/// by 4 rows per frame and are reported as moves, like a scrolling window.
class TestSource : public Source
{
public:
    static constexpr int ScrollTop = 400, ScrollStep = 4, Band = 8;

    TestSource(int width, int height) : m_width(width), m_height(height)
    {
        // WARP works without a GPU, e.g. in CI or over remote sessions.
        const D3D_DRIVER_TYPE types[] = { D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP };
        HRESULT hr = E_FAIL;
        for (D3D_DRIVER_TYPE type : types)
            if (SUCCEEDED(hr = D3D11CreateDevice(nullptr, type, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &m_d3d, nullptr, &m_context))) break;
        Check(hr, "D3D11CreateDevice");
        m_pixels.assign(static_cast<size_t>(width) * height, 0);
        m_scroll = { width / 3, ScrollTop, width, height };
    }

    ID3D11Texture2D* Picture() override { return m_picture.Get(); }
    ID3D11Device* Device() override { return m_d3d.Get(); }
    uint32_t Generation() const override { return 1; }

    void Update(int timeout, Changes& changes, Pointer& pointer) override
    {
        const double now = Now();
        if (!m_picture)
        {
            m_picture = CreatePicture(m_d3d.Get(), m_width, m_height, DXGI_FORMAT_B8G8R8A8_UNORM);
            const Rect all = { 0, 0, m_width, m_height };
            Paint(all);
            Upload(all, changes);
            pointer.ShapeChanged = pointer.Moved = pointer.Visible = true;
            pointer.Width = pointer.Height = 16;
            pointer.HotX = pointer.HotY = 0;
            pointer.Rgba.assign(16 * 16 * 4, 255);
            m_start = now;
            return;
        }
        if (now < m_next)
        {
            Sleep(static_cast<DWORD>(std::min<double>(timeout, m_next - now + 1)));
            return;
        }
        m_next = now + 1000.0 / 60;
        m_tick++;

        const Rect old = m_box;
        const int left = m_width / 3 + (m_tick * 8) % (m_width * 2 / 3 - 64);
        m_box = { left, 300, left + 64, 364 };
        if (std::fmod(now - m_start, 6000) > 5000)
        {
            m_shift += 7;
            const Rect gradient = { m_width / 3, 0, m_width, ScrollTop };
            Paint(gradient);
            Upload(gradient, changes);
        }
        else if (!old.Empty())
        {
            Paint(old);
            Upload(old, changes);
        }
        for (int y = m_box.Top; y < m_box.Bottom; y++) std::fill_n(Row(y) + m_box.Left, m_box.Width(), 0xFFFFFFu);
        Upload(m_box, changes);

        if (!m_scroll.Empty())
        {
            m_offset += ScrollStep;
            const Move move = { { m_scroll.Left, m_scroll.Top, m_scroll.Right, m_scroll.Bottom - ScrollStep }, m_scroll.Left, m_scroll.Top + ScrollStep };
            for (int y = move.Destination.Top; y < move.Destination.Bottom; y++)
                memcpy(Row(y) + m_scroll.Left, Row(y + ScrollStep) + m_scroll.Left, static_cast<size_t>(m_scroll.Width()) * 4);
            changes.Moves.push_back(move);
            Upload(move.Destination, changes);
            const Rect exposed = { m_scroll.Left, m_scroll.Bottom - ScrollStep, m_scroll.Right, m_scroll.Bottom };
            Paint(exposed);
            Upload(exposed, changes);
        }

        pointer.Moved = true;
        pointer.X = m_tick % m_width;
        pointer.Y = 200;
    }

private:
    uint32_t* Row(int y) { return &m_pixels[static_cast<size_t>(y) * m_width]; }

    void Paint(const Rect& rect)
    {
        for (int y = rect.Top; y < rect.Bottom; y++)
        {
            for (int x = rect.Left; x < rect.Right; x++)
            {
                uint32_t& pixel = Row(y)[x];
                if (x < m_width / 3) pixel = x % 2 ? 0x0000FFu : 0xFF0000u;
                else if (y >= ScrollTop) pixel = ((y - ScrollTop + m_offset) / Band) % 2 ? 0xE0E0E0u : 0x202020u;
                else pixel = ((x + m_shift) & 0xFFu) << 16 | ((y + m_shift) & 0xFFu) << 8 | 0x40u;
            }
        }
    }

    void Upload(const Rect& rect, Changes& changes)
    {
        const D3D11_BOX box = { static_cast<UINT>(rect.Left), static_cast<UINT>(rect.Top), 0,
                                static_cast<UINT>(rect.Right), static_cast<UINT>(rect.Bottom), 1 };
        m_context->UpdateSubresource(m_picture.Get(), 0, &box, Row(rect.Top) + rect.Left, static_cast<UINT>(m_width) * 4, 0);
        changes.Dirty.push_back(rect);
    }

    int m_width, m_height;
    int m_tick = 0, m_shift = 0, m_offset = 0;
    double m_start = 0, m_next = 0;
    Rect m_box, m_scroll;
    std::vector<uint32_t> m_pixels;  // BGRX
    ComPtr<ID3D11Device> m_d3d;
    ComPtr<ID3D11DeviceContext> m_context;
    ComPtr<ID3D11Texture2D> m_picture;
};
