// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// tilecast: captures one display and writes only what changed to stdout: moved
// areas as copy commands and changed rectangles as JPEG images.
//
//   tilecast --rect <left> <top> <right> <bottom>   the display at these desktop coordinates (physical pixels)
//   tilecast --window <hwnd>                        one window, even where others cover it (seamless mode)
//   tilecast --test 2000x1000                       generates a test picture; needs no desktop
//
// stdin, one command per line; the process exits when stdin closes:
//   set <fps> <sharpQuality> <roughQuality> <chroma 420|422|444>
//   ack <batch>                        the client has drawn this batch
//
// stdout: messages prefixed with their length (u32). All integers little endian.
//   1 tile    u8 type, u8 0, u32 batch, u16 x, y, w, h, JPEG data
//   2 end     u8 type, u8 0, u32 batch                draw the batch now
//   3 shape   u8 type, u8 0, u16 w, h, hotX, hotY, RGBA pixels   of the mouse pointer
//   4 pointer u8 type, u8 visible, u32 sequence, i16 x, y         top left corner of the shape
//   5 move    u8 type, u8 0, u32 batch, u16 sourceX, sourceY, w, h, x, y
//   6 size    u8 type, u8 0, u16 w, h                 a new picture of this size follows; forget the old one
//
// Within a batch, moves come first and are applied in order, then the tiles.
//
// Lag stays bounded because pictures are never queued: while the client is
// behind, changes only accumulate as "dirty", and the next batch shows the newest
// state. Large changes go out at the rough quality and are sharpened once they rest.
//
// The GPU compares the picture with what the client has and converts what has
// to be sent into JPEG planes (see Gpu.h); the CPU only compresses them.

#include "Gpu.h"
#include "WindowSource.h"
#include <ppl.h>
#include <timeapi.h>
#include <wincodec.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <sstream>
#include <thread>

class JpegEncoder
{
public:
    JpegEncoder()
    {
        Check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&m_factory)), "WIC");
    }

    /// Appends the JPEG of these planes to `out`. Safe to call from several threads.
    void Encode(const gpu::Planes& planes, int quality, int chroma, std::vector<uint8_t>& out) const
    {
        const size_t header = out.size();
        out.resize(header + planes.Y.size() * 3 + 4096);  // more than any JPEG of this size needs
        ComPtr<IWICStream> stream;
        Check(m_factory->CreateStream(&stream), "CreateStream");
        Check(stream->InitializeFromMemory(out.data() + header, static_cast<DWORD>(out.size() - header)), "InitializeFromMemory");
        ComPtr<IWICBitmapEncoder> encoder;
        Check(m_factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder), "CreateEncoder");
        Check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "IWICBitmapEncoder::Initialize");
        ComPtr<IWICBitmapFrameEncode> image;
        ComPtr<IPropertyBag2> options;
        Check(encoder->CreateNewFrame(&image, &options), "CreateNewFrame");

        wchar_t qualityName[] = L"ImageQuality", chromaName[] = L"JpegYCrCbSubsampling";
        PROPBAG2 names[2] = {};
        names[0].pstrName = qualityName;
        names[1].pstrName = chromaName;
        VARIANT values[2] = {};
        values[0].vt = VT_R4;
        values[0].fltVal = quality / 100.0f;
        values[1].vt = VT_UI1;
        values[1].bVal = static_cast<BYTE>(chroma == 444   ? WICJpegYCrCbSubsampling444
                                           : chroma == 422 ? WICJpegYCrCbSubsampling422
                                                           : WICJpegYCrCbSubsampling420);
        Check(options->Write(2, names, values), "JPEG options");
        Check(image->Initialize(options.Get()), "IWICBitmapFrameEncode::Initialize");
        Check(image->SetSize(planes.Width, planes.Height), "SetSize");
        WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;  // required, although the planes are what is written
        Check(image->SetPixelFormat(&format), "SetPixelFormat");

        // The planes are already in the JPEG's color space and subsampled, so the
        // encoder skips both steps.
        ComPtr<IWICPlanarBitmapFrameEncode> planar;
        Check(image.As(&planar), "IWICPlanarBitmapFrameEncode");
        // Two planes, Y and interleaved CbCr, is what the WIC encoder takes.
        std::vector<uint8_t> cbcr(planes.Cb.size() * 2);
        for (size_t i = 0; i < planes.Cb.size(); i++)
        {
            cbcr[i * 2] = planes.Cb[i];
            cbcr[i * 2 + 1] = planes.Cr[i];
        }
        WICBitmapPlane input[2] = {
            { GUID_WICPixelFormat8bppY, const_cast<BYTE*>(planes.Y.data()), static_cast<UINT>(planes.Width), static_cast<UINT>(planes.Y.size()) },
            { GUID_WICPixelFormat16bppCbCr, cbcr.data(), static_cast<UINT>(planes.ChromaWidth) * 2, static_cast<UINT>(cbcr.size()) },
        };
        Check(planar->WritePixels(planes.Height, input, 2), "IWICPlanarBitmapFrameEncode::WritePixels");
        Check(image->Commit(), "IWICBitmapFrameEncode::Commit");
        Check(encoder->Commit(), "IWICBitmapEncoder::Commit");
        ULARGE_INTEGER position;
        Check(stream->Seek({}, STREAM_SEEK_CUR, &position), "Seek");
        out.resize(header + static_cast<size_t>(position.QuadPart));
    }

private:
    ComPtr<IWICImagingFactory> m_factory;
};

class Message
{
public:
    explicit Message(uint8_t type, uint8_t flag = 0) : Data{ 0, 0, 0, 0, type, flag } {}

    template <typename T> Message& Add(T value)
    {
        const auto* bytes = reinterpret_cast<const uint8_t*>(&value);
        Data.insert(Data.end(), bytes, bytes + sizeof(T));
        return *this;
    }

    void Send()
    {
        const uint32_t length = static_cast<uint32_t>(Data.size() - 4);
        memcpy(Data.data(), &length, 4);
        DWORD written;
        if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), Data.data(), static_cast<DWORD>(Data.size()), &written, nullptr))
            throw std::runtime_error("the host has closed the pipe");
    }

    std::vector<uint8_t> Data;  // starts with room for the length prefix
};

struct Settings
{
    int Fps = 60, Sharp = 90, Rough = 60, Chroma = 444;
};

/// What the host tells us, written by the stdin thread.
struct Control
{
    std::mutex Lock;
    Settings Wanted;
    bool Changed = false;
    uint32_t Acknowledged = 0;
    std::atomic<bool> Stop = false;
};

static void ReadCommands(Control& control)
{
    std::string line;
    while (std::getline(std::cin, line))
    {
        std::istringstream input(line);
        std::string command;
        input >> command;
        std::lock_guard<std::mutex> lock(control.Lock);
        if (command == "ack") input >> control.Acknowledged;
        else if (command == "set")
        {
            Settings s;
            if (!(input >> s.Fps >> s.Sharp >> s.Rough >> s.Chroma)) continue;
            if (s.Chroma != 420 && s.Chroma != 422) s.Chroma = 444;
            control.Wanted = { std::clamp(s.Fps, 1, 240), std::clamp(s.Sharp, 1, 100), std::clamp(s.Rough, 1, 100), s.Chroma };
            control.Changed = true;
        }
    }
    control.Stop = true;
}

class Caster
{
public:
    Caster(Source& source, Control& control) : m_source(source), m_control(control) {}

    void Run()
    {
        while (!m_control.Stop)
        {
            Changes changes;
            // Short waits while there is work, so that an acknowledgement is noticed quickly.
            m_source.Update(m_work ? 3 : 30, changes, m_pointer);
            ReadControl();
            ID3D11Texture2D* picture = m_source.Picture();
            if (!picture) continue;
            if (!m_gpu || m_source.Generation() != m_generation) Reset(picture);
            else QueueMoves(changes.Moves);
            MarkDirty(changes.Dirty);
            SendPointer();
            m_work = SendBatch(picture);
        }
    }

private:
    static constexpr int TileSize = gpu::TileSize;  // keeps every JPEG within one data channel message
    static constexpr int Alignment = gpu::BlockSize;
    static constexpr double RestMs = 250;    // unchanged for this long: worth sharpening
    static constexpr double LostMs = 5000;   // no acknowledgement for this long: stop waiting for it
    static constexpr size_t MaxPipelinedBytes = 48 * 1024;
    static constexpr size_t SharpenTiles = 8;  // small steps, so that new changes need not wait
    static constexpr size_t MaxMoves = 32;

    struct Tile
    {
        Rect Area;
        Rect Dirty;           // may have changed since it was last sent
        Rect Rough;           // shown at rough quality
        double ChangedAt = 0;
        bool Shown = false;   // the client has some picture of it
    };
    struct Job
    {
        Rect Area;
        int Quality = 0;
        Message Output{ 1 };
    };
    struct Batch
    {
        uint32_t Id;
        size_t Bytes;
        double SentAt;
    };

    void ReadControl()
    {
        std::lock_guard<std::mutex> lock(m_control.Lock);
        const double now = Now();
        while (!m_inFlight.empty() && static_cast<int32_t>(m_control.Acknowledged - m_inFlight.front().Id) >= 0)
        {
            // Adapt the rough quality to what the network and the client can keep up with.
            const Batch& batch = m_inFlight.front();
            const double elapsed = now - batch.SentAt;
            if (elapsed > 120) m_roughPenalty = std::min(m_roughPenalty + 10, 60);
            else if (elapsed < 50 && batch.Bytes > MaxPipelinedBytes) m_roughPenalty = std::max(m_roughPenalty - 5, 0);
            m_inFlight.erase(m_inFlight.begin());
        }
        if (!m_inFlight.empty() && now - m_inFlight.front().SentAt > LostMs) m_inFlight.clear();

        if (!m_control.Changed) return;
        m_control.Changed = false;
        const Settings& wanted = m_control.Wanted;
        if (m_settings.Sharp != wanted.Sharp || m_settings.Chroma != wanted.Chroma)
            for (Tile& tile : m_tiles) tile.Rough = tile.Area;  // send everything again at the new quality
        m_settings = wanted;
    }

    /// A new device or picture size: start over and send everything.
    void Reset(ID3D11Texture2D* picture)
    {
        m_gpu = std::make_unique<gpu::Pipeline>(m_source.Device(), picture);
        m_generation = m_source.Generation();
        m_moves.clear();
        m_width = m_gpu->Width();
        m_height = m_gpu->Height();
        m_columns = (m_width + TileSize - 1) / TileSize;
        Message(6).Add(static_cast<uint16_t>(m_width)).Add(static_cast<uint16_t>(m_height)).Send();
        m_tiles.clear();
        for (int y = 0; y < m_height; y += TileSize)
        {
            for (int x = 0; x < m_width; x += TileSize)
            {
                Tile tile;
                tile.Area = Rect{ x, y, x + TileSize, y + TileSize }.Intersect(Bounds());
                tile.Dirty = tile.Area;
                m_tiles.push_back(tile);
            }
        }
    }

    Rect Bounds() const { return { 0, 0, m_width, m_height }; }

    template <typename F> void ForTiles(const Rect& area, F f)
    {
        const Rect rect = area.Intersect(Bounds());
        if (rect.Empty()) return;
        for (int row = rect.Top / TileSize; row <= (rect.Bottom - 1) / TileSize; row++)
            for (int column = rect.Left / TileSize; column <= (rect.Right - 1) / TileSize; column++)
                f(m_tiles[static_cast<size_t>(row) * m_columns + column], rect);
    }

    void QueueMoves(const std::vector<Move>& moves)
    {
        m_moves.insert(m_moves.end(), moves.begin(), moves.end());
        // Dropping moves is always safe, as long as neither side applies them.
        if (m_moves.size() > MaxMoves) m_moves.clear();
    }

    void MarkDirty(const std::vector<Rect>& dirty)
    {
        for (const Rect& rect : dirty)
            ForTiles(rect, [](Tile& tile, const Rect& r) { tile.Dirty.Include(r.Intersect(tile.Area)); });
    }

    static Rect Align(const Rect& rect, const Rect& limit)
    {
        return Rect{ rect.Left / Alignment * Alignment, rect.Top / Alignment * Alignment,
                     (rect.Right + Alignment - 1) / Alignment * Alignment,
                     (rect.Bottom + Alignment - 1) / Alignment * Alignment }.Intersect(limit);
    }

    /// Applies the queued moves to what the client has; returns their messages.
    std::vector<Message> ApplyMoves(uint32_t id, double now)
    {
        std::vector<Message> messages;
        for (const Move& move : m_moves)
        {
            const Rect source = move.Source();
            // The client may still show an old picture where nothing has been sent yet.
            bool unknown = false;
            bool rough = false;
            ForTiles(source, [&](Tile& tile, const Rect& r) {
                unknown |= !tile.Shown;
                rough |= tile.Rough.Intersects(r);
            });
            if (unknown) continue;
            m_gpu->Move(move);
            ForTiles(move.Destination, [&](Tile& tile, const Rect& r) {
                tile.Dirty.Include(r.Intersect(tile.Area));
                tile.ChangedAt = now;
                if (rough) tile.Rough.Include(Align(r.Intersect(tile.Area), tile.Area));
            });
            messages.push_back(std::move(Message(5).Add(id)
                .Add(static_cast<uint16_t>(source.Left)).Add(static_cast<uint16_t>(source.Top))
                .Add(static_cast<uint16_t>(source.Width())).Add(static_cast<uint16_t>(source.Height()))
                .Add(static_cast<uint16_t>(move.Destination.Left)).Add(static_cast<uint16_t>(move.Destination.Top))));
        }
        m_moves.clear();
        return messages;
    }

    /// Returns whether something is left to do soon.
    bool SendBatch(ID3D11Texture2D* picture)
    {
        size_t bytesInFlight = 0;
        for (const Batch& batch : m_inFlight) bytesInFlight += batch.Bytes;
        // Small updates may overlap; a large one has to arrive before the next is built.
        if (bytesInFlight > MaxPipelinedBytes || m_inFlight.size() >= 8) return true;
        const double now = Now();
        if (now < m_nextBatch) return true;

        const uint32_t id = m_batch + 1;
        std::vector<Message> moves = ApplyMoves(id, now);
        std::vector<Job> jobs = CollectChanges(picture, now);
        if (!jobs.empty() || !moves.empty()) m_nextBatch = now + 1000.0 / m_settings.Fps - 1;
        else if (m_inFlight.empty()) jobs = CollectSharpening(now);
        if (jobs.empty() && moves.empty())
            return !m_inFlight.empty() || std::any_of(m_tiles.begin(), m_tiles.end(), [](const Tile& t) { return !t.Rough.Empty(); });

        m_batch = id;
        std::vector<Rect> areas;
        for (const Job& job : jobs) areas.push_back(job.Area);
        const std::vector<gpu::Planes> planes = m_gpu->Convert(areas, m_settings.Chroma);
        concurrency::parallel_for(size_t(0), jobs.size(), [&](size_t i) {
            Job& job = jobs[i];
            job.Output.Add(id).Add(static_cast<uint16_t>(job.Area.Left)).Add(static_cast<uint16_t>(job.Area.Top))
                .Add(static_cast<uint16_t>(job.Area.Width())).Add(static_cast<uint16_t>(job.Area.Height()));
            m_encoder.Encode(planes[i], job.Quality, m_settings.Chroma, job.Output.Data);
        });
        size_t bytes = 0;
        for (Message& move : moves)
        {
            bytes += move.Data.size();
            move.Send();
        }
        for (Job& job : jobs)
        {
            bytes += job.Output.Data.size();
            job.Output.Send();
        }
        Message(2).Add(id).Send();
        m_inFlight.push_back({ id, bytes, Now() });
        return true;
    }

    std::vector<Job> CollectChanges(ID3D11Texture2D* picture, double now)
    {
        // Windows reports generously; the GPU finds the blocks that really look different.
        std::vector<Tile*> compared;
        std::vector<Rect> rects;
        for (Tile& tile : m_tiles)
        {
            if (tile.Dirty.Empty() || !tile.Shown) continue;
            compared.push_back(&tile);
            rects.push_back(tile.Dirty);
        }
        const std::vector<uint32_t> flags = m_gpu->Compare(picture, rects);

        std::vector<Job> jobs;
        std::vector<Tile*> tiles;
        int area = 0;
        size_t next = 0;
        for (Tile& tile : m_tiles)
        {
            if (tile.Dirty.Empty()) continue;
            tile.Dirty = {};
            Rect box;
            if (!tile.Shown) box = tile.Area;
            else
            {
                const uint32_t* blocks = &flags[(next++) * gpu::BlocksPerTile];
                for (int i = 0; i < gpu::BlocksPerTile; i++)
                {
                    if (!blocks[i]) continue;
                    const int x = tile.Area.Left + (i % 16) * Alignment, y = tile.Area.Top + (i / 16) * Alignment;
                    box.Include({ x, y, x + Alignment, y + Alignment });
                }
                box = box.Intersect(tile.Area);
            }
            if (box.Empty()) continue;
            tile.ChangedAt = now;
            tile.Shown = true;
            Job job;
            job.Area = box;
            area += job.Area.Area();
            jobs.push_back(std::move(job));
            tiles.push_back(&tile);
        }
        const bool rough = area > m_width * m_height / 12;
        std::vector<Rect> accepted;
        for (size_t i = 0; i < jobs.size(); i++)
        {
            jobs[i].Quality = rough ? std::min(m_settings.Sharp, std::max(m_settings.Rough - m_roughPenalty, 15)) : m_settings.Sharp;
            if (rough) tiles[i]->Rough.Include(jobs[i].Area);
            accepted.push_back(jobs[i].Area);
        }
        m_gpu->Accept(picture, accepted);
        return jobs;
    }

    std::vector<Job> CollectSharpening(double now)
    {
        std::vector<Job> jobs;
        for (Tile& tile : m_tiles)
        {
            if (jobs.size() == SharpenTiles) break;
            if (tile.Rough.Empty() || now - tile.ChangedAt < RestMs) continue;
            Job job;
            job.Area = tile.Rough;
            job.Quality = m_settings.Sharp;
            tile.Rough = {};
            jobs.push_back(std::move(job));
        }
        return jobs;
    }

    void SendPointer()
    {
        if (m_pointer.ShapeChanged)
        {
            Message shape(3);
            shape.Add(static_cast<uint16_t>(m_pointer.Width)).Add(static_cast<uint16_t>(m_pointer.Height))
                .Add(static_cast<uint16_t>(m_pointer.HotX)).Add(static_cast<uint16_t>(m_pointer.HotY));
            shape.Data.insert(shape.Data.end(), m_pointer.Rgba.begin(), m_pointer.Rgba.end());
            shape.Send();
            m_pointer.ShapeChanged = false;
        }
        if (m_pointer.Moved) m_pointerRepeats = 3;  // positions travel unreliably, so the last one is repeated
        m_pointer.Moved = false;
        const double now = Now();
        if (m_pointerRepeats == 0 || now < m_nextPointer) return;
        m_pointerRepeats--;
        m_nextPointer = now + 8;
        Message(4, m_pointer.Visible).Add(++m_pointerSequence).Add(static_cast<int16_t>(m_pointer.X))
            .Add(static_cast<int16_t>(m_pointer.Y)).Send();
    }

    Source& m_source;
    Control& m_control;
    JpegEncoder m_encoder;
    Settings m_settings;
    std::unique_ptr<gpu::Pipeline> m_gpu;
    uint32_t m_generation = 0;
    int m_width = 0, m_height = 0;
    Pointer m_pointer;
    std::vector<Tile> m_tiles;
    std::vector<Move> m_moves;  // not yet applied
    int m_columns = 0;
    std::vector<Batch> m_inFlight;
    uint32_t m_batch = 0, m_pointerSequence = 0;
    int m_pointerRepeats = 0;
    int m_roughPenalty = 0;
    double m_nextBatch = 0, m_nextPointer = 0;
    bool m_work = true;
};

int wmain(int argc, wchar_t** argv)
{
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    timeBeginPeriod(1);
    try
    {
        // With a multithreaded apartment in place, the encoder threads need no COM setup of their own.
        Check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
        std::unique_ptr<Source> source;
        int width = 0, height = 0;
        if (argc == 6 && wcscmp(argv[1], L"--rect") == 0)
        {
            const RECT place = { _wtoi(argv[2]), _wtoi(argv[3]), _wtoi(argv[4]), _wtoi(argv[5]) };
            if (place.right <= place.left || place.bottom <= place.top) throw std::runtime_error("empty rectangle");
            source = std::make_unique<DisplaySource>(place);
        }
        else if (argc == 3 && wcscmp(argv[1], L"--window") == 0)
            source = std::make_unique<WindowSource>(reinterpret_cast<HWND>(static_cast<uintptr_t>(_wcstoui64(argv[2], nullptr, 10))));
        else if (argc == 3 && wcscmp(argv[1], L"--test") == 0 && swscanf_s(argv[2], L"%dx%d", &width, &height) == 2 && width >= 300 && height >= 400)
            source = std::make_unique<TestSource>(width, height);
        else throw std::runtime_error("usage: tilecast --rect <left> <top> <right> <bottom> | --window <hwnd> | --test <width>x<height>");

        static Control control;
        std::thread(ReadCommands, std::ref(control)).detach();
        Caster(*source, control).Run();
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << std::endl;
        _exit(1);
    }
    catch (const winrt::hresult_error& error)
    {
        std::wcerr << L"Windows.Graphics.Capture: " << error.message().c_str() << std::endl;
        _exit(1);
    }
    _exit(0);  // the stdin thread may still sit in a blocking read
}
