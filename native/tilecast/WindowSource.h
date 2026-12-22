// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// One window instead of a display, for the seamless mode: Windows.Graphics.Capture
// sees the window even where others cover it. The picture is the window's visible
// frame, without the invisible resize borders, which is what winwatch reports as
// its position. The mouse pointer is read from the system, since the capture
// leaves it out.
#pragma once
#include "Sources.h"
#include <dwmapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <atomic>

class WindowSource : public Source
{
public:
    explicit WindowSource(HWND window) : m_window(window)
    {
        namespace capture = winrt::Windows::Graphics::Capture;
        if (!IsWindow(window)) throw DisplayGone();
        Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0,
                                D3D11_SDK_VERSION, &m_d3d, nullptr, &m_context), "D3D11CreateDevice");
        ComPtr<IDXGIDevice> dxgi;
        Check(m_d3d.As(&dxgi), "IDXGIDevice");
        winrt::com_ptr<::IInspectable> device;
        Check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), device.put()), "CreateDirect3D11DeviceFromDXGIDevice");
        m_device = device.as<winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice>();

        auto interop = winrt::get_activation_factory<capture::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        Check(interop->CreateForWindow(window, winrt::guid_of<capture::IGraphicsCaptureItem>(), winrt::put_abi(m_item)), "CreateForWindow");
        m_size = m_item.Size();
        m_pool = capture::Direct3D11CaptureFramePool::CreateFreeThreaded(m_device, Format, 2, m_size);
        m_session = m_pool.CreateCaptureSession(m_item);
        // Newer versions of Windows only; without them the pointer is drawn in and a border is shown.
        try { m_session.IsCursorCaptureEnabled(false); } catch (...) {}
        try { m_session.IsBorderRequired(false); } catch (...) {}

        m_arrived = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        m_pool.FrameArrived([this](auto&&, auto&&) { SetEvent(m_arrived); });
        m_item.Closed([this](auto&&, auto&&) {
            m_closed = true;
            SetEvent(m_arrived);
        });
        m_session.StartCapture();
    }

    ~WindowSource() override
    {
        try
        {
            m_session.Close();
            m_pool.Close();
        }
        catch (...) {}
        if (m_arrived) CloseHandle(m_arrived);
    }

    ID3D11Texture2D* Picture() override { return m_picture.Get(); }
    ID3D11Device* Device() override { return m_d3d.Get(); }
    uint32_t Generation() const override { return m_generation; }

    void Update(int timeout, Changes& changes, Pointer& pointer) override
    {
        ReadPointer(pointer);
        const bool arrived = WaitForSingleObject(m_arrived, static_cast<DWORD>(timeout)) == WAIT_OBJECT_0;
        if (m_closed || !IsWindow(m_window)) throw DisplayGone();
        if (!arrived) return;

        // Only the newest frame matters.
        winrt::Windows::Graphics::Capture::Direct3D11CaptureFrame frame{ nullptr };
        for (auto next = m_pool.TryGetNextFrame(); next; next = m_pool.TryGetNextFrame())
        {
            if (frame) frame.Close();
            frame = next;
        }
        if (!frame) return;
        const auto size = frame.ContentSize();
        if (size.Width != m_size.Width || size.Height != m_size.Height)
        {
            // The window has been resized; this frame still has the old size, the next ones the new.
            m_size = size;
            m_pool.Recreate(m_device, Format, 2, size);
        }
        ComPtr<ID3D11Texture2D> texture;
        auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        Check(access->GetInterface(IID_PPV_ARGS(&texture)), "IDirect3DDxgiInterfaceAccess");
        D3D11_TEXTURE2D_DESC description;
        texture->GetDesc(&description);
        Copy(texture.Get(), Crop(size, description), changes);
        frame.Close();
    }

private:
    static constexpr auto Format = winrt::Windows::Graphics::DirectX::DirectXPixelFormat::B8G8R8A8UIntNormalized;

    /// The part of the frame that shows the visible frame of the window. Depending on
    /// the version of Windows the capture includes the invisible borders or not.
    Rect Crop(const winrt::Windows::Graphics::SizeInt32& size, const D3D11_TEXTURE2D_DESC& texture)
    {
        Rect content = Rect{ 0, 0, size.Width, size.Height }.Intersect({ 0, 0, static_cast<int>(texture.Width), static_cast<int>(texture.Height) });
        RECT outer = {}, frame = {};
        GetWindowRect(m_window, &outer);
        if (FAILED(DwmGetWindowAttribute(m_window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame)))) frame = outer;
        m_origin = { frame.left, frame.top };
        const bool withBorders = std::abs(size.Width - (outer.right - outer.left)) <= 1 && std::abs(size.Height - (outer.bottom - outer.top)) <= 1 &&
                                 (frame.right - frame.left) < (outer.right - outer.left);
        if (!withBorders) return content;
        const Rect inner = { frame.left - outer.left, frame.top - outer.top, frame.right - outer.left, frame.bottom - outer.top };
        return inner.Intersect(content).Empty() ? content : inner.Intersect(content);
    }

    void Copy(ID3D11Texture2D* texture, const Rect& crop, Changes& changes)
    {
        if (crop.Empty()) return;
        if (m_picture)
        {
            D3D11_TEXTURE2D_DESC current;
            m_picture->GetDesc(&current);
            if (static_cast<int>(current.Width) != crop.Width() || static_cast<int>(current.Height) != crop.Height()) m_picture.Reset();
        }
        if (!m_picture)
        {
            m_picture = CreatePicture(m_d3d.Get(), crop.Width(), crop.Height(), DXGI_FORMAT_B8G8R8A8_UNORM);
            m_generation++;
        }
        const D3D11_BOX box = { static_cast<UINT>(crop.Left), static_cast<UINT>(crop.Top), 0, static_cast<UINT>(crop.Right), static_cast<UINT>(crop.Bottom), 1 };
        m_context->CopySubresourceRegion(m_picture.Get(), 0, 0, 0, 0, texture, 0, &box);
        // The capture does not say what changed; the GPU comparison finds out.
        changes.Dirty.push_back({ 0, 0, crop.Width(), crop.Height() });
    }

    void ReadPointer(Pointer& pointer)
    {
        CURSORINFO info = { sizeof(info) };
        if (!GetCursorInfo(&info)) return;
        if (info.hCursor != m_cursor && info.hCursor)
        {
            m_cursor = info.hCursor;
            ReadShape(info.hCursor, pointer);
        }
        const bool visible = (info.flags & CURSOR_SHOWING) != 0 && m_picture;
        const int x = info.ptScreenPos.x - m_origin.x - pointer.HotX;
        const int y = info.ptScreenPos.y - m_origin.y - pointer.HotY;
        if (visible == pointer.Visible && x == pointer.X && y == pointer.Y) return;
        pointer.Visible = visible;
        pointer.X = x;
        pointer.Y = y;
        pointer.Moved = true;
    }

    static void ReadShape(HCURSOR cursor, Pointer& pointer)
    {
        ICONINFO icon = {};
        if (!GetIconInfo(cursor, &icon)) return;
        BITMAP mask = {};
        GetObjectW(icon.hbmMask, sizeof(mask), &mask);
        const bool monochrome = !icon.hbmColor;
        const int width = mask.bmWidth;
        const int height = monochrome ? mask.bmHeight / 2 : mask.bmHeight;
        std::vector<uint32_t> masks = Pixels(icon.hbmMask, width, mask.bmHeight);
        std::vector<uint32_t> colors = monochrome ? std::vector<uint32_t>() : Pixels(icon.hbmColor, width, height);
        if (icon.hbmColor) DeleteObject(icon.hbmColor);
        DeleteObject(icon.hbmMask);
        if (width <= 0 || height <= 0 || masks.empty() || (!monochrome && colors.empty())) return;

        const bool alpha = std::any_of(colors.begin(), colors.end(), [](uint32_t pixel) { return (pixel >> 24) != 0; });
        pointer.ShapeChanged = true;
        pointer.Width = width;
        pointer.Height = height;
        pointer.HotX = static_cast<int>(icon.xHotspot);
        pointer.HotY = static_cast<int>(icon.yHotspot);
        pointer.Rgba.assign(static_cast<size_t>(width) * height * 4, 0);
        for (size_t i = 0; i < static_cast<size_t>(width) * height; i++)
        {
            uint8_t* out = &pointer.Rgba[i * 4];
            const bool keep = (masks[i] & 0xFFFFFF) != 0;  // AND mask: the screen shows through
            if (monochrome)
            {
                const bool flip = (masks[i + static_cast<size_t>(width) * height] & 0xFFFFFF) != 0;  // XOR mask
                // "Invert the screen" cannot be expressed; it is drawn black.
                out[0] = out[1] = out[2] = !keep && flip ? 255 : 0;
                out[3] = !keep || flip ? 255 : 0;
                continue;
            }
            const uint32_t pixel = colors[i];
            out[0] = static_cast<uint8_t>(pixel >> 16);
            out[1] = static_cast<uint8_t>(pixel >> 8);
            out[2] = static_cast<uint8_t>(pixel);
            out[3] = alpha ? static_cast<uint8_t>(pixel >> 24) : keep ? 0 : 255;
        }
    }

    /// A bitmap as 32-bit BGRA pixels, top row first.
    static std::vector<uint32_t> Pixels(HBITMAP bitmap, int width, int height)
    {
        if (width <= 0 || height <= 0) return {};
        BITMAPINFO info = {};
        info.bmiHeader = { sizeof(BITMAPINFOHEADER), width, -height, 1, 32, BI_RGB };
        std::vector<uint32_t> pixels(static_cast<size_t>(width) * height);
        HDC screen = GetDC(nullptr);
        const int rows = GetDIBits(screen, bitmap, 0, static_cast<UINT>(height), pixels.data(), &info, DIB_RGB_COLORS);
        ReleaseDC(nullptr, screen);
        return rows == height ? pixels : std::vector<uint32_t>();
    }

    HWND m_window;
    ComPtr<ID3D11Device> m_d3d;
    ComPtr<ID3D11DeviceContext> m_context;
    ComPtr<ID3D11Texture2D> m_picture;
    winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice m_device{ nullptr };
    winrt::Windows::Graphics::Capture::GraphicsCaptureItem m_item{ nullptr };
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool m_pool{ nullptr };
    winrt::Windows::Graphics::Capture::GraphicsCaptureSession m_session{ nullptr };
    winrt::Windows::Graphics::SizeInt32 m_size{};
    HANDLE m_arrived = nullptr;
    std::atomic<bool> m_closed = false;
    POINT m_origin = {};
    HCURSOR m_cursor = nullptr;
    uint32_t m_generation = 0;
};
