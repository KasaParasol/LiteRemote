// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// The GPU half of tilecast. It keeps a copy of what the client has been sent,
// finds out on the GPU which 16x16 blocks differ from the newest picture, and
// converts the rectangles to be sent into the Y, Cb and Cr planes of a JPEG,
// subsampled as asked. Only those planes travel back to the CPU, which then just
// has to compress them.
#pragma once
#include "Sources.h"
#include <d3dcompiler.h>

namespace gpu
{
constexpr int TileSize = 256;
constexpr int BlockSize = 16;
constexpr int BlocksPerTile = (TileSize / BlockSize) * (TileSize / BlockSize);

constexpr char Shaders[] = R"(
#ifdef DIFF
Texture2D<float4> Now : register(t0);
Texture2D<float4> Shown : register(t1);
StructuredBuffer<int4> Rects : register(t2);
RWBuffer<uint> Flags : register(u0);

groupshared uint changed;

// One group per block of a tile; Rects[z] is the part of the tile to look at.
[numthreads(16, 16, 1)]
void Diff(uint3 group : SV_GroupID, uint3 thread : SV_GroupThreadID, uint index : SV_GroupIndex)
{
    if (index == 0) changed = 0;
    GroupMemoryBarrierWithGroupSync();
    int4 r = Rects[group.z];
    int2 p = (r.xy / 256) * 256 + int2(group.xy) * 16 + int2(thread.xy);
    if (all(p >= r.xy) && all(p < r.zw) && any(Now.Load(int3(p, 0)).rgb != Shown.Load(int3(p, 0)).rgb))
        changed = 1;
    GroupMemoryBarrierWithGroupSync();
    if (index == 0) Flags[group.z * 256 + group.y * 16 + group.x] = changed;
}
#else

cbuffer Parameters : register(b0) { int2 Sub; int2 Unused; };  // pixels per chroma sample
Texture2D<float4> Picture : register(t0);
StructuredBuffer<int4> Jobs : register(t1);
RWTexture2D<unorm float> Y : register(u0);
RWTexture2D<unorm float> Cb : register(u1);
RWTexture2D<unorm float> Cr : register(u2);

// One thread per chroma sample of Jobs[z]; JFIF (full range BT.601) like every JPEG decoder expects.
[numthreads(16, 16, 1)]
void Convert(uint3 id : SV_DispatchThreadID)
{
    int4 r = Jobs[id.z];
    int2 c = r.xy / Sub + int2(id.xy);
    int2 p0 = c * Sub;
    if (p0.x >= r.z || p0.y >= r.w) return;
    float3 sum = 0;
    float count = 0;
    for (int dy = 0; dy < Sub.y; dy++)
    {
        for (int dx = 0; dx < Sub.x; dx++)
        {
            int2 p = p0 + int2(dx, dy);
            if (p.x >= r.z || p.y >= r.w) continue;
            float3 rgb = Picture.Load(int3(p, 0)).rgb;
            Y[p] = dot(rgb, float3(0.299, 0.587, 0.114));
            sum += rgb;
            count += 1;
        }
    }
    float3 rgb = sum / count;
    Cb[c] = dot(rgb, float3(-0.168736, -0.331264, 0.5)) + 128.0 / 255.0;
    Cr[c] = dot(rgb, float3(0.5, -0.418688, -0.081312)) + 128.0 / 255.0;
}
#endif
)";

/// A rectangle converted for JPEG: planes of 8-bit samples, tightly packed.
struct Planes
{
    int Width = 0, Height = 0, ChromaWidth = 0, ChromaHeight = 0;
    std::vector<uint8_t> Y, Cb, Cr;
};

inline int Ceil(int value, int divisor) { return (value + divisor - 1) / divisor; }

class Pipeline
{
public:
    /// Sets everything up for pictures like `picture`; the copy of what was sent starts out black.
    Pipeline(ID3D11Device* device, ID3D11Texture2D* picture) : m_device(device)
    {
        m_device->GetImmediateContext(&m_context);
        D3D11_TEXTURE2D_DESC description;
        picture->GetDesc(&description);
        m_width = static_cast<int>(description.Width);
        m_height = static_cast<int>(description.Height);
        const int tiles = Ceil(m_width, TileSize) * Ceil(m_height, TileSize);

        m_diff = Compile<ID3D11ComputeShader>("Diff");
        m_convert = Compile<ID3D11ComputeShader>("Convert");

        // What the client has. Starts black, like the client's canvas.
        description.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        description.Usage = D3D11_USAGE_DEFAULT;
        description.CPUAccessFlags = 0;
        description.MiscFlags = 0;
        std::vector<uint32_t> black(static_cast<size_t>(m_width) * m_height, 0);
        D3D11_SUBRESOURCE_DATA initial = { black.data(), static_cast<UINT>(m_width) * 4, 0 };
        Check(m_device->CreateTexture2D(&description, &initial, &m_shown), "creating the sent picture");
        Check(m_device->CreateShaderResourceView(m_shown.Get(), nullptr, &m_shownView), "SRV of the sent picture");
        Check(m_device->CreateTexture2D(&description, nullptr, &m_scratch), "creating the scratch texture");

        m_rects = CreateStructured(tiles, m_rectsView);
        m_flags = CreateBuffer(tiles * BlocksPerTile * 4, D3D11_USAGE_DEFAULT, D3D11_BIND_UNORDERED_ACCESS, 0);
        D3D11_UNORDERED_ACCESS_VIEW_DESC flagsView = {};
        flagsView.Format = DXGI_FORMAT_R32_UINT;
        flagsView.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        flagsView.Buffer.NumElements = tiles * BlocksPerTile;
        Check(m_device->CreateUnorderedAccessView(m_flags.Get(), &flagsView, &m_flagsView), "UAV of the flags");
        m_flagsReadback = CreateBuffer(tiles * BlocksPerTile * 4, D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ);

        for (int i = 0; i < 3; i++)
        {
            m_planes[i] = CreatePlane(D3D11_USAGE_DEFAULT, D3D11_BIND_UNORDERED_ACCESS, 0);
            Check(m_device->CreateUnorderedAccessView(m_planes[i].Get(), nullptr, &m_planeViews[i]), "UAV of a plane");
            m_planesReadback[i] = CreatePlane(D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ);
        }
        m_parameters = CreateBuffer(16, D3D11_USAGE_DYNAMIC, D3D11_BIND_CONSTANT_BUFFER, D3D11_CPU_ACCESS_WRITE);
    }

    int Width() const { return m_width; }
    int Height() const { return m_height; }

    /// Copies pixels within the sent picture, exactly as the client will.
    void Move(const ::Move& move)
    {
        const Rect source = move.Source();
        const D3D11_BOX box = Box(source);
        m_context->CopySubresourceRegion(m_scratch.Get(), 0, source.Left, source.Top, 0, m_shown.Get(), 0, &box);
        m_context->CopySubresourceRegion(m_shown.Get(), 0, move.Destination.Left, move.Destination.Top, 0, m_scratch.Get(), 0, &box);
    }

    /// For each rectangle (within one tile each): which blocks of its tile differ between `picture` and what was sent.
    /// Returns BlocksPerTile flags per rectangle, row by row.
    std::vector<uint32_t> Compare(ID3D11Texture2D* picture, const std::vector<Rect>& rects)
    {
        if (rects.empty()) return {};
        ComPtr<ID3D11ShaderResourceView> now = View(picture);
        Upload(m_rects.Get(), rects);
        ID3D11ShaderResourceView* views[] = { now.Get(), m_shownView.Get(), m_rectsView.Get() };
        m_context->CSSetShader(m_diff.Get(), nullptr, 0);
        m_context->CSSetShaderResources(0, 3, views);
        m_context->CSSetUnorderedAccessViews(0, 1, m_flagsView.GetAddressOf(), nullptr);
        m_context->Dispatch(TileSize / BlockSize, TileSize / BlockSize, static_cast<UINT>(rects.size()));
        Unbind();

        const UINT bytes = static_cast<UINT>(rects.size() * BlocksPerTile * 4);
        const D3D11_BOX box = { 0, 0, 0, bytes, 1, 1 };
        m_context->CopySubresourceRegion(m_flagsReadback.Get(), 0, 0, 0, 0, m_flags.Get(), 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped;
        Check(m_context->Map(m_flagsReadback.Get(), 0, D3D11_MAP_READ, 0, &mapped), "reading the flags");
        std::vector<uint32_t> flags(static_cast<const uint32_t*>(mapped.pData), static_cast<const uint32_t*>(mapped.pData) + rects.size() * BlocksPerTile);
        m_context->Unmap(m_flagsReadback.Get(), 0);
        return flags;
    }

    /// Makes the sent picture equal to `picture` within these rectangles.
    void Accept(ID3D11Texture2D* picture, const std::vector<Rect>& rects)
    {
        for (const Rect& rect : rects)
        {
            const D3D11_BOX box = Box(rect);
            m_context->CopySubresourceRegion(m_shown.Get(), 0, rect.Left, rect.Top, 0, picture, 0, &box);
        }
    }

    /// Converts rectangles of the sent picture (left and top on a 16 pixel grid) into JPEG planes.
    std::vector<Planes> Convert(const std::vector<Rect>& rects, int chroma)
    {
        if (rects.empty()) return {};
        const int subX = chroma == 444 ? 1 : 2, subY = chroma == 420 ? 2 : 1;
        D3D11_MAPPED_SUBRESOURCE mapped;
        Check(m_context->Map(m_parameters.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped), "writing the parameters");
        const int parameters[4] = { subX, subY, 0, 0 };
        memcpy(mapped.pData, parameters, sizeof(parameters));
        m_context->Unmap(m_parameters.Get(), 0);

        Upload(m_rects.Get(), rects);
        ID3D11ShaderResourceView* views[] = { m_shownView.Get(), m_rectsView.Get() };
        ID3D11UnorderedAccessView* outputs[] = { m_planeViews[0].Get(), m_planeViews[1].Get(), m_planeViews[2].Get() };
        m_context->CSSetShader(m_convert.Get(), nullptr, 0);
        m_context->CSSetConstantBuffers(0, 1, m_parameters.GetAddressOf());
        m_context->CSSetShaderResources(0, 2, views);
        m_context->CSSetUnorderedAccessViews(0, 3, outputs, nullptr);
        m_context->Dispatch(TileSize / 16, TileSize / 16, static_cast<UINT>(rects.size()));
        Unbind();

        std::vector<Planes> result(rects.size());
        std::vector<Rect> chromaRects(rects.size());
        for (size_t i = 0; i < rects.size(); i++)
        {
            const Rect& r = rects[i];
            chromaRects[i] = { r.Left / subX, r.Top / subY, Ceil(r.Right, subX), Ceil(r.Bottom, subY) };
            const D3D11_BOX luma = Box(r), color = Box(chromaRects[i]);
            m_context->CopySubresourceRegion(m_planesReadback[0].Get(), 0, r.Left, r.Top, 0, m_planes[0].Get(), 0, &luma);
            for (int p = 1; p < 3; p++)
                m_context->CopySubresourceRegion(m_planesReadback[p].Get(), 0, chromaRects[i].Left, chromaRects[i].Top, 0, m_planes[p].Get(), 0, &color);
            result[i].Width = r.Width();
            result[i].Height = r.Height();
            result[i].ChromaWidth = chromaRects[i].Width();
            result[i].ChromaHeight = chromaRects[i].Height();
        }
        for (int p = 0; p < 3; p++)
        {
            Check(m_context->Map(m_planesReadback[p].Get(), 0, D3D11_MAP_READ, 0, &mapped), "reading a plane");
            for (size_t i = 0; i < rects.size(); i++)
            {
                const Rect& area = p == 0 ? rects[i] : chromaRects[i];
                std::vector<uint8_t>& out = p == 0 ? result[i].Y : p == 1 ? result[i].Cb : result[i].Cr;
                out.resize(static_cast<size_t>(area.Width()) * area.Height());
                for (int y = area.Top; y < area.Bottom; y++)
                    memcpy(&out[static_cast<size_t>(y - area.Top) * area.Width()],
                           static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch + area.Left, area.Width());
            }
            m_context->Unmap(m_planesReadback[p].Get(), 0);
        }
        return result;
    }

private:
    template <typename T> ComPtr<T> Compile(const char* entry)
    {
        ComPtr<ID3DBlob> code, errors;
        const D3D_SHADER_MACRO defines[] = { { strcmp(entry, "Diff") == 0 ? "DIFF" : "CONVERT", "1" }, { nullptr, nullptr } };
        const HRESULT hr = D3DCompile(Shaders, sizeof(Shaders) - 1, "tilecast", defines, nullptr, entry, "cs_5_0",
                                      D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &errors);
        if (FAILED(hr))
            throw std::runtime_error(std::string("compiling the shaders: ") + (errors ? static_cast<const char*>(errors->GetBufferPointer()) : "?"));
        ComPtr<T> shader;
        Check(m_device->CreateComputeShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &shader), "CreateComputeShader");
        return shader;
    }

    ComPtr<ID3D11Buffer> CreateBuffer(UINT bytes, D3D11_USAGE usage, UINT bind, UINT cpu, UINT misc = 0, UINT stride = 0)
    {
        D3D11_BUFFER_DESC description = { bytes, usage, bind, cpu, misc, stride };
        ComPtr<ID3D11Buffer> buffer;
        Check(m_device->CreateBuffer(&description, nullptr, &buffer), "CreateBuffer");
        return buffer;
    }

    ComPtr<ID3D11Buffer> CreateStructured(int count, ComPtr<ID3D11ShaderResourceView>& view)
    {
        ComPtr<ID3D11Buffer> buffer = CreateBuffer(count * 16, D3D11_USAGE_DYNAMIC, D3D11_BIND_SHADER_RESOURCE, D3D11_CPU_ACCESS_WRITE,
                                                   D3D11_RESOURCE_MISC_BUFFER_STRUCTURED, 16);
        Check(m_device->CreateShaderResourceView(buffer.Get(), nullptr, &view), "SRV of a buffer");
        return buffer;
    }

    ComPtr<ID3D11Texture2D> CreatePlane(D3D11_USAGE usage, UINT bind, UINT cpu)
    {
        // Full size whatever the subsampling, so that changing it needs nothing new.
        D3D11_TEXTURE2D_DESC description = {};
        description.Width = m_width;
        description.Height = m_height;
        description.MipLevels = 1;
        description.ArraySize = 1;
        description.Format = DXGI_FORMAT_R8_UNORM;
        description.SampleDesc.Count = 1;
        description.Usage = usage;
        description.BindFlags = bind;
        description.CPUAccessFlags = cpu;
        ComPtr<ID3D11Texture2D> texture;
        Check(m_device->CreateTexture2D(&description, nullptr, &texture), "creating a plane");
        return texture;
    }

    ComPtr<ID3D11ShaderResourceView> View(ID3D11Texture2D* picture)
    {
        if (picture != m_viewed)
        {
            m_pictureView.Reset();
            Check(m_device->CreateShaderResourceView(picture, nullptr, &m_pictureView), "SRV of the picture");
            m_viewed = picture;
        }
        return m_pictureView;
    }

    void Upload(ID3D11Buffer* buffer, const std::vector<Rect>& rects)
    {
        D3D11_MAPPED_SUBRESOURCE mapped;
        Check(m_context->Map(buffer, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped), "writing the rectangles");
        auto* out = static_cast<int*>(mapped.pData);
        for (const Rect& r : rects)
        {
            *out++ = r.Left;
            *out++ = r.Top;
            *out++ = r.Right;
            *out++ = r.Bottom;
        }
        m_context->Unmap(buffer, 0);
    }

    void Unbind()
    {
        ID3D11ShaderResourceView* views[3] = {};
        ID3D11UnorderedAccessView* outputs[3] = {};
        m_context->CSSetShaderResources(0, 3, views);
        m_context->CSSetUnorderedAccessViews(0, 3, outputs, nullptr);
    }

    static D3D11_BOX Box(const Rect& r)
    {
        return { static_cast<UINT>(r.Left), static_cast<UINT>(r.Top), 0, static_cast<UINT>(r.Right), static_cast<UINT>(r.Bottom), 1 };
    }

    ComPtr<ID3D11Device> m_device;
    ComPtr<ID3D11DeviceContext> m_context;
    int m_width = 0, m_height = 0;
    ComPtr<ID3D11ComputeShader> m_diff, m_convert;
    ComPtr<ID3D11Texture2D> m_shown, m_scratch;
    ComPtr<ID3D11ShaderResourceView> m_shownView, m_pictureView, m_rectsView;
    ID3D11Texture2D* m_viewed = nullptr;
    ComPtr<ID3D11Buffer> m_rects, m_flags, m_flagsReadback, m_parameters;
    ComPtr<ID3D11UnorderedAccessView> m_flagsView;
    ComPtr<ID3D11Texture2D> m_planes[3], m_planesReadback[3];
    ComPtr<ID3D11UnorderedAccessView> m_planeViews[3];
};
}  // namespace gpu
