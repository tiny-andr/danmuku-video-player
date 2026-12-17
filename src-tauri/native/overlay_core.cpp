// Bplayer 原生弹幕覆盖层：把弹幕直接合成进 mpv 宿主子窗口里的 DirectComposition 透明层。
//
// 这层不在 WebView2 里：DComp 绑定在 BplayerMpvHost 自己的 HWND 上，topmost=TRUE，
// 盖住 mpv 的渲染子窗口；透明 WebView2 仍是 mpv 宿主窗口的兄弟层，继续负责 UI/字幕。
// 这样弹幕和视频由同一个 DWM 合成路径上屏，不再依赖整张透明 WebView2 每帧重合成。
//
// 线程模型：建层/销毁在调用线程，D3D/D2D/DWrite 与 Present 全部只在一个渲染线程里；
// 外部（Tauri 命令）只更新带锁的共享快照，不直接碰 COM 对象。
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX

#include <windows.h>
#include <d3d11_1.h>
#include <dxgi1_3.h>
#include <d2d1_1.h>
#include <dwrite_3.h>
#include <dcomp.h>
#include <wrl/client.h>
#include <mmsystem.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <new>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "overlay_api.h"

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

namespace {

double monoSeconds() {
    return std::chrono::duration<double>(Clock::now().time_since_epoch()).count();
}

void writeError(char* errbuf, int errlen, const std::string& message) {
    if (!errbuf || errlen <= 0) return;
    std::snprintf(errbuf, static_cast<size_t>(errlen), "%s", message.c_str());
}

std::string hexHr(HRESULT hr) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned>(hr));
    return std::string(buf);
}

void trace(const char* fmt, ...) {
    // 仅调试器/调试工具可见，不向普通用户目录写日志。
    if (!IsDebuggerPresent()) return;
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    OutputDebugStringA("[native-danmaku] ");
    OutputDebugStringA(buf);
    OutputDebugStringA("\n");
}

float clampFloat(float value, float lo, float hi) {
    if (!std::isfinite(value)) return lo;
    return std::max(lo, std::min(hi, value));
}

struct QueueItem {
    std::wstring text;
    uint32_t mode = 0;
    uint32_t color = 0xFFFFFF;
    double start = 0.0;
};

struct Style {
    float fontSize = 25.0f;
    float opacity = 1.0f;
    float speedSeconds = 20.0f;   // 已按同步倍速/倍速折算成媒体秒
    float marginTop = 0.0f;       // 占高度的比例
    float marginBottom = 0.25f;   // 占高度的比例
    uint32_t modesMask = 0x7;
    bool antiOverlap = true;
};

struct Shared {
    std::mutex mu;
    std::condition_variable cv;
    bool stop = false;
    bool dirty = true;
    bool active = false;
    bool playing = false;
    double time = 0.0;
    double wall = 0.0;
    double rate = 1.0;
    int width = 0;
    int height = 0;
    std::shared_ptr<const std::vector<QueueItem>> queue;
    std::shared_ptr<const Style> style = std::make_shared<Style>();
    bool initDone = false;
    bool initOk = false;
    std::string initError;
};

struct GlyphOutline {
    ComPtr<ID2D1PathGeometry> geometry;
    float originX = 0.0f;
    float originY = 0.0f;
};

struct TextLayout {
    float width = 0.0f;
    float height = 0.0f;
    std::vector<GlyphOutline> outlines;
};

class OutlineCollector final : public IDWriteTextRenderer {
public:
    std::vector<GlyphOutline> runs;
    ID2D1Factory1* factory = nullptr;
    LONG refs = 1;

    explicit OutlineCollector(ID2D1Factory1* f) : factory(f) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IDWriteTextRenderer) ||
            riid == __uuidof(IDWritePixelSnapping)) {
            *ppv = static_cast<IDWriteTextRenderer*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs); }
    ULONG STDMETHODCALLTYPE Release() override { return InterlockedDecrement(&refs); }

    HRESULT STDMETHODCALLTYPE IsPixelSnappingDisabled(void*, BOOL* isDisabled) override {
        *isDisabled = FALSE;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetCurrentTransform(void*, DWRITE_MATRIX* m) override {
        *m = {1.0f, 0.0f, 0.0f, 1.0f, 0.0f, 0.0f};
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetPixelsPerDip(void*, FLOAT* ppd) override {
        *ppd = 1.0f;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE DrawGlyphRun(
        void*,
        FLOAT baselineOriginX,
        FLOAT baselineOriginY,
        DWRITE_MEASURING_MODE,
        const DWRITE_GLYPH_RUN* glyphRun,
        const DWRITE_GLYPH_RUN_DESCRIPTION*,
        IUnknown*) override {
        if (!glyphRun || !glyphRun->fontFace) return S_OK;
        ComPtr<ID2D1PathGeometry> path;
        HRESULT hr = factory->CreatePathGeometry(&path);
        if (FAILED(hr)) return hr;
        ComPtr<ID2D1GeometrySink> sink;
        hr = path->Open(&sink);
        if (FAILED(hr)) return hr;
        sink->SetFillMode(D2D1_FILL_MODE_WINDING);
        hr = glyphRun->fontFace->GetGlyphRunOutline(
            glyphRun->fontEmSize,
            glyphRun->glyphIndices,
            glyphRun->glyphAdvances,
            glyphRun->glyphOffsets,
            glyphRun->glyphCount,
            glyphRun->isSideways,
            (glyphRun->bidiLevel & 1) ? TRUE : FALSE,
            sink.Get());
        if (FAILED(hr)) return hr;
        hr = sink->Close();
        if (FAILED(hr)) return hr;
        GlyphOutline g;
        g.geometry = path;
        g.originX = baselineOriginX;
        g.originY = baselineOriginY;
        runs.push_back(std::move(g));
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE DrawUnderline(void*, FLOAT, FLOAT, const DWRITE_UNDERLINE*, IUnknown*) override {
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE DrawStrikethrough(void*, FLOAT, FLOAT, const DWRITE_STRIKETHROUGH*, IUnknown*) override {
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE DrawInlineObject(void*, FLOAT, FLOAT, IDWriteInlineObject*, BOOL, BOOL, IUnknown*) override {
        return S_OK;
    }
};

class Renderer {
public:
    Renderer() = default;
    ~Renderer() { release(); }

    bool init(HWND hwnd, std::string& error) {
        hwnd_ = hwnd;
        if (!IsWindow(hwnd)) {
            error = "宿主窗口句柄无效";
            return false;
        }

        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
        D3D_FEATURE_LEVEL fl = D3D_FEATURE_LEVEL_11_0;
        HRESULT hr = D3D11CreateDevice(
            nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels, 2,
            D3D11_SDK_VERSION, &d3d_, &fl, &d3dCtx_);
        if (FAILED(hr)) {
            error = "D3D11CreateDevice 失败 " + hexHr(hr);
            return false;
        }
        hr = d3d_.As(&dxgiDevice_);
        if (FAILED(hr)) {
            error = "获取 IDXGIDevice 失败 " + hexHr(hr);
            return false;
        }
        ComPtr<IDXGIAdapter> adapter;
        hr = dxgiDevice_->GetAdapter(&adapter);
        if (FAILED(hr) || !adapter) {
            error = "获取 DXGI 适配器失败 " + hexHr(hr);
            return false;
        }
        hr = adapter->GetParent(IID_PPV_ARGS(&dxgiFactory_));
        if (FAILED(hr)) {
            error = "获取 IDXGIFactory2 失败 " + hexHr(hr);
            return false;
        }

        D2D1_FACTORY_OPTIONS fo = {};
        hr = D2D1CreateFactory(
            D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory1), &fo,
            reinterpret_cast<void**>(d2dFactory_.GetAddressOf()));
        if (FAILED(hr)) {
            error = "D2D1CreateFactory 失败 " + hexHr(hr);
            return false;
        }
        hr = d2dFactory_->CreateDevice(dxgiDevice_.Get(), &d2dDevice_);
        if (FAILED(hr)) {
            error = "D2D1 CreateDevice 失败 " + hexHr(hr);
            return false;
        }
        hr = d2dDevice_->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &d2dCtx_);
        if (FAILED(hr)) {
            error = "D2D1 CreateDeviceContext 失败 " + hexHr(hr);
            return false;
        }
        d2dCtx_->SetDpi(96.0f, 96.0f);
        d2dCtx_->SetAntialiasMode(D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);

        hr = DCompositionCreateDevice(dxgiDevice_.Get(), IID_PPV_ARGS(&dcomp_));
        if (FAILED(hr)) {
            error = "DCompositionCreateDevice 失败 " + hexHr(hr);
            return false;
        }
        // topmost=TRUE 是让 DComp 内容盖过 mpv 在同一个 HWND 里的子渲染窗口的关键；
        // 普通（非 topmost）内容会被 mpv 的子窗口压在下面（原型实测）。
        hr = dcomp_->CreateTargetForHwnd(hwnd_, TRUE, &dcompTarget_);
        if (FAILED(hr)) {
            error = "CreateTargetForHwnd(topmost=TRUE) 失败 " + hexHr(hr);
            return false;
        }
        hr = dcomp_->CreateVisual(&dcompVisual_);
        if (FAILED(hr)) {
            error = "CreateVisual 失败 " + hexHr(hr);
            return false;
        }
        hr = dcompTarget_->SetRoot(dcompVisual_.Get());
        if (FAILED(hr)) {
            error = "SetRoot 失败 " + hexHr(hr);
            return false;
        }
        hr = dcomp_->Commit();
        if (FAILED(hr)) {
            error = "DComp Commit 失败 " + hexHr(hr);
            return false;
        }

        hr = DWriteCreateFactory(
            DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
            reinterpret_cast<IUnknown**>(dwrite_.GetAddressOf()));
        if (FAILED(hr)) {
            error = "DWriteCreateFactory 失败 " + hexHr(hr);
            return false;
        }

        D2D1_STROKE_STYLE_PROPERTIES ssp = D2D1::StrokeStyleProperties(
            D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND,
            D2D1_LINE_JOIN_ROUND, 10.0f, D2D1_DASH_STYLE_SOLID, 0.0f);
        hr = d2dFactory_->CreateStrokeStyle(ssp, nullptr, 0, &strokeStyle_);
        if (FAILED(hr)) {
            error = "CreateStrokeStyle 失败 " + hexHr(hr);
            return false;
        }
        hr = d2dCtx_->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1, 1), &fillBrush_);
        if (FAILED(hr)) {
            error = "CreateSolidColorBrush(fill) 失败 " + hexHr(hr);
            return false;
        }
        hr = d2dCtx_->CreateSolidColorBrush(D2D1::ColorF(0, 0, 0, 1), &outlineBrush_);
        if (FAILED(hr)) {
            error = "CreateSolidColorBrush(outline) 失败 " + hexHr(hr);
            return false;
        }

        if (!chooseFont()) {
            error = "找不到可用的中文字体";
            return false;
        }
        if (!ensureTextFormat(25.0f)) {
            error = "创建 DirectWrite 文本格式失败";
            return false;
        }
        return true;
    }

    void run(const std::shared_ptr<Shared>& shared) {
        shared_ = shared;
        double nextFrame = monoSeconds();
        const double frameDuration = 1.0 / 60.0;
        int lastDrawnSizeW = -1, lastDrawnSizeH = -1;
        bool lastDrawnActive = false;
        while (true) {
            std::shared_ptr<const std::vector<QueueItem>> queue;
            std::shared_ptr<const Style> style;
            bool active = false, playing = false, dirty = false;
            int width = 0, height = 0;
            double t = 0.0;
            {
                std::unique_lock<std::mutex> lk(shared->mu);
                for (;;) {
                    if (shared->stop) return;
                    if (shared->active && shared->playing) {
                        double now = monoSeconds();
                        if (now >= nextFrame || shared->dirty) break;
                        auto deadline = Clock::time_point(
                            std::chrono::duration_cast<Clock::duration>(
                                std::chrono::duration<double>(nextFrame)));
                        shared->cv.wait_until(lk, deadline, [&] {
                            return shared->stop || shared->dirty;
                        });
                        if (shared->stop) return;
                        if (shared->dirty) break;
                    } else {
                        shared->cv.wait(lk, [&] {
                            return shared->stop || shared->dirty;
                        });
                        if (shared->stop) return;
                        break;
                    }
                }
                dirty = shared->dirty;
                shared->dirty = false;
                active = shared->active;
                playing = shared->playing;
                queue = shared->queue;
                style = shared->style;
                width = shared->width;
                height = shared->height;
                t = shared->time + (playing ? (monoSeconds() - shared->wall) * shared->rate : 0.0);
            }
            (void)dirty;
            (void)playing;

            if (width <= 0 || height <= 0) {
                lastDrawnActive = false;
                nextFrame = monoSeconds() + frameDuration;
                continue;
            }
            if (!ensureTarget(width, height)) {
                // 重建失败：等待下一次 dirty 再试，避免满核刷错误。
                lastDrawnActive = false;
                nextFrame = monoSeconds() + frameDuration;
                continue;
            }
            if (!ensureTextFormat(style->fontSize)) {
                nextFrame = monoSeconds() + frameDuration;
                continue;
            }

            bool drewText = active && drawFrame(t, width, height, *style, *queue, lastDrawnActive);
            if (!active) drawEmpty();
            lastDrawnActive = active && drewText;
            lastDrawnSizeW = width;
            lastDrawnSizeH = height;
            (void)lastDrawnActive;
            (void)lastDrawnSizeW;
            (void)lastDrawnSizeH;

            double after = monoSeconds();
            nextFrame += frameDuration;
            if (nextFrame < after - frameDuration) nextFrame = after + frameDuration;
        }
    }

    void release() {
        if (d2dCtx_) d2dCtx_->SetTarget(nullptr);
        targetBitmap_.Reset();
        backbuffer_.Reset();
        swap_.Reset();
        if (dcompVisual_) dcompVisual_->SetContent(nullptr);
        if (dcompTarget_) dcompTarget_->SetRoot(nullptr);
        if (dcomp_) dcomp_->Commit();
        layouts_.clear();
        textFormat_.Reset();
        fillBrush_.Reset();
        outlineBrush_.Reset();
        strokeStyle_.Reset();
        dwrite_.Reset();
        dcompVisual_.Reset();
        dcompTarget_.Reset();
        dcomp_.Reset();
        d2dCtx_.Reset();
        d2dDevice_.Reset();
        d2dFactory_.Reset();
        dxgiFactory_.Reset();
        dxgiDevice_.Reset();
        d3dCtx_.Reset();
        d3d_.Reset();
        hwnd_ = nullptr;
        shared_.reset();
    }

private:
    struct Placed {
        const QueueItem* item = nullptr;
        std::shared_ptr<TextLayout> layout;
        int lane = 0;
        bool scroll = true;
        float x = 0.0f;
        float y = 0.0f;
    };

    bool chooseFont() {
        // Bplayer 的弹幕插件 CSS 依次是 SimHei / Microsoft JhengHei / Arial。
        // Windows 简体中文环境一定有 SimHei；这里保留 fallback 以免精简系统缺字体时直接不可用。
        const wchar_t* candidates[] = {L"SimHei", L"Microsoft YaHei UI", L"Microsoft YaHei", L"Microsoft JhengHei", L"Segoe UI"};
        ComPtr<IDWriteFontCollection> collection;
        if (FAILED(dwrite_->GetSystemFontCollection(&collection, FALSE)) || !collection) return false;
        for (const wchar_t* cand : candidates) {
            UINT32 idx = 0;
            BOOL exists = FALSE;
            if (SUCCEEDED(collection->FindFamilyName(cand, &idx, &exists)) && exists) {
                fontFamily_ = cand;
                return true;
            }
        }
        return false;
    }

    bool ensureTextFormat(float fontSize) {
        fontSize = clampFloat(fontSize, 8.0f, 160.0f);
        if (textFormat_ && std::fabs(fontSize - textFontSize_) < 0.01f) return true;
        ComPtr<IDWriteTextFormat> fmt;
        HRESULT hr = dwrite_->CreateTextFormat(
            fontFamily_.c_str(), nullptr, DWRITE_FONT_WEIGHT_NORMAL,
            DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, fontSize,
            L"zh-cn", &fmt);
        if (FAILED(hr) || !fmt) {
            trace("CreateTextFormat failed %s", hexHr(hr).c_str());
            return false;
        }
        fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        fmt->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
        fmt->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
        textFormat_ = fmt;
        textFontSize_ = fontSize;
        layouts_.clear();  // 字号变了，已有轮廓的字号不对，不能复用。
        return true;
    }

    std::shared_ptr<TextLayout> getLayout(const std::wstring& text) {
        auto hit = layouts_.find(text);
        if (hit != layouts_.end()) return hit->second;
        if (layouts_.size() >= 3000) layouts_.clear();
        ComPtr<IDWriteTextLayout> dwLayout;
        HRESULT hr = dwrite_->CreateTextLayout(
            text.c_str(), static_cast<UINT32>(text.size()), textFormat_.Get(),
            100000.0f, 1000.0f, &dwLayout);
        if (FAILED(hr) || !dwLayout) return nullptr;
        dwLayout->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        DWRITE_TEXT_METRICS tm = {};
        hr = dwLayout->GetMetrics(&tm);
        if (FAILED(hr)) return nullptr;
        OutlineCollector collector(d2dFactory_.Get());
        hr = dwLayout->Draw(nullptr, &collector, 0.0f, 0.0f);
        if (FAILED(hr)) return nullptr;
        auto layout = std::make_shared<TextLayout>();
        layout->width = tm.width;
        layout->height = tm.height;
        layout->outlines = std::move(collector.runs);
        layouts_.emplace(text, layout);
        return layout;
    }

    bool ensureTarget(int width, int height) {
        if (width <= 0 || height <= 0) return false;
        if (targetBitmap_ && targetW_ == width && targetH_ == height) return true;
        if (d2dCtx_) d2dCtx_->SetTarget(nullptr);
        targetBitmap_.Reset();
        backbuffer_.Reset();
        swap_.Reset();
        targetW_ = targetH_ = 0;

        DXGI_SWAP_CHAIN_DESC1 scd = {};
        scd.Width = static_cast<UINT>(width);
        scd.Height = static_cast<UINT>(height);
        scd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        scd.SampleDesc.Count = 1;
        scd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        scd.BufferCount = 2;
        scd.Scaling = DXGI_SCALING_STRETCH;
        scd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        scd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
        HRESULT hr = dxgiFactory_->CreateSwapChainForComposition(d3d_.Get(), &scd, nullptr, &swap_);
        if (FAILED(hr) || !swap_) {
            trace("CreateSwapChainForComposition(%dx%d) failed %s", width, height, hexHr(hr).c_str());
            return false;
        }
        hr = swap_->GetBuffer(0, IID_PPV_ARGS(&backbuffer_));
        if (FAILED(hr) || !backbuffer_) {
            swap_.Reset();
            return false;
        }
        D2D1_BITMAP_PROPERTIES1 bp = D2D1::BitmapProperties1(
            D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED),
            96.0f, 96.0f);
        hr = d2dCtx_->CreateBitmapFromDxgiSurface(backbuffer_.Get(), &bp, &targetBitmap_);
        if (FAILED(hr) || !targetBitmap_) {
            targetBitmap_.Reset();
            backbuffer_.Reset();
            swap_.Reset();
            return false;
        }
        d2dCtx_->SetTarget(targetBitmap_.Get());
        d2dCtx_->SetDpi(96.0f, 96.0f);
        d2dCtx_->SetAntialiasMode(D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        hr = dcompVisual_->SetContent(swap_.Get());
        if (FAILED(hr)) return false;
        hr = dcomp_->Commit();
        if (FAILED(hr)) return false;
        targetW_ = width;
        targetH_ = height;
        return true;
    }

    void beginFrame() {
        d2dCtx_->BeginDraw();
        d2dCtx_->Clear(D2D1::ColorF(0.0f, 0.0f, 0.0f, 0.0f));
    }

    void endFrame() {
        HRESULT endHr = d2dCtx_->EndDraw();
        if (endHr == D2DERR_RECREATE_TARGET) {
            d2dCtx_->SetTarget(nullptr);
            targetBitmap_.Reset();
            backbuffer_.Reset();
            swap_.Reset();
            targetW_ = targetH_ = 0;
            return;
        }
        if (FAILED(endHr)) {
            trace("EndDraw failed %s", hexHr(endHr).c_str());
            return;
        }
        HRESULT phr = swap_->Present(1, 0);
        if (FAILED(phr)) trace("Present failed %s", hexHr(phr).c_str());
    }

    void drawEmpty() {
        if (!targetBitmap_ || !swap_) return;
        beginFrame();
        endFrame();
    }

    bool canShareLane(const std::vector<Placed>& placed, int index,
                      const QueueItem& cand, const TextLayout& layout,
                      double t, double duration, float width) const {
        const Placed& a = placed[static_cast<size_t>(index)];
        bool aScroll = a.item->mode == 0;
        bool bScroll = cand.mode == 0;
        if (!aScroll || !bScroll) return false;
        // 两条都是滚动弹幕：只在“现在这一刻”不重叠不够，后面的追赶也要算。
        // 轨迹相对速度恒定，最小间距只在两个端点之一取得，因此检查 now 与两者结束时刻即可。
        auto gapAt = [&](double tt) {
            double xa = width - (tt - a.item->start) / duration * (width + a.layout->width);
            double xb = width - (tt - cand.start) / duration * (width + layout.width);
            return xb - (xa + a.layout->width);
        };
        double endT = std::min(a.item->start + duration, cand.start + duration);
        return gapAt(t) >= -0.5 && gapAt(endT) >= -0.5;
    }

    bool drawFrame(double t, int width, int height, const Style& style,
                   const std::vector<QueueItem>& queue, bool hadContent) {
        if (queue.empty() || style.opacity <= 0.001f || style.speedSeconds <= 0.05f) {
            if (hadContent) drawEmpty();
            return false;
        }
        double duration = static_cast<double>(style.speedSeconds);
        double beginTime = t - duration;
        auto endIt = std::upper_bound(
            queue.begin(), queue.end(), t,
            [](double value, const QueueItem& item) { return value < item.start; });
        size_t endIdx = static_cast<size_t>(endIt - queue.begin());
        size_t beginIdx = endIdx;
        while (beginIdx > 0 && queue[beginIdx - 1].start >= beginTime) --beginIdx;
        if (beginIdx >= endIdx) {
            if (hadContent) drawEmpty();
            return false;
        }

        float W = static_cast<float>(width);
        float H = static_cast<float>(height);
        float usableTop = clampFloat(style.marginTop, 0.0f, 0.9f) * H;
        float usableBottom = H - clampFloat(style.marginBottom, 0.0f, 0.9f) * H;
        if (usableBottom - usableTop < 2.0f) {
            if (hadContent) drawEmpty();
            return false;
        }
        float nominalLane = std::max(4.0f, style.fontSize * 1.125f + 2.0f);
        int lanes = static_cast<int>((usableBottom - usableTop) / nominalLane);
        lanes = std::max(1, std::min(64, lanes));
        float laneHeight = (usableBottom - usableTop) / static_cast<float>(lanes);
        float outlineWidth = std::max(1.0f, style.fontSize * 0.065f);
        float alpha = clampFloat(style.opacity, 0.0f, 1.0f);

        std::vector<Placed> placed;
        placed.reserve(endIdx - beginIdx);
        std::vector<std::vector<int>> laneOccupants(static_cast<size_t>(lanes));
        int roundRobin = 0;

        // 按开始时间升序分配车道：已入场者保持原道，新入场者找空道。
        // 由于每帧都从同一有序候选集算起，结果是确定性的，不会左右跳道。
        for (size_t idx = beginIdx; idx < endIdx; ++idx) {
            const QueueItem& item = queue[idx];
            if (item.mode > 2 || (style.modesMask & (1u << item.mode)) == 0) continue;
            auto layout = getLayout(item.text);
            if (!layout || layout->width <= 0.0f || layout->height <= 0.0f) continue;
            if (item.start + duration <= t) continue;
            if (item.start > t) continue;
            // 滚动弹幕沿轨迹离开左边界后不用再画（固定弹幕始终居中，仍按时间结束）。
            if (item.mode == 0) {
                double elapsed = t - item.start;
                float x = W - static_cast<float>(elapsed / duration) * (W + layout->width);
                if (x + layout->width <= 0.0f) continue;
            }

            int chosen = -1;
            if (!style.antiOverlap) {
                chosen = roundRobin % lanes;
                ++roundRobin;
            } else if (item.mode == 2) {
                for (int lane = lanes - 1; lane >= 0; --lane) {
                    bool ok = true;
                    for (int occupant : laneOccupants[static_cast<size_t>(lane)]) {
                        if (!canShareLane(placed, occupant, item, *layout, t, duration, W)) {
                            ok = false;
                            break;
                        }
                    }
                    if (ok) {
                        chosen = lane;
                        break;
                    }
                }
            } else {
                for (int lane = 0; lane < lanes; ++lane) {
                    bool ok = true;
                    for (int occupant : laneOccupants[static_cast<size_t>(lane)]) {
                        if (!canShareLane(placed, occupant, item, *layout, t, duration, W)) {
                            ok = false;
                            break;
                        }
                    }
                    if (ok) {
                        chosen = lane;
                        break;
                    }
                }
            }
            if (chosen < 0) continue;

            Placed p;
            p.item = &item;
            p.layout = layout;
            p.lane = chosen;
            p.scroll = item.mode == 0;
            float laneTop = usableTop + static_cast<float>(chosen) * laneHeight;
            if (p.scroll) {
                double elapsed = t - item.start;
                p.x = W - static_cast<float>(elapsed / duration) * (W + layout->width);
            } else {
                p.x = (W - layout->width) * 0.5f;
            }
            p.y = laneTop + (laneHeight - layout->height) * 0.5f;
            int placedIndex = static_cast<int>(placed.size());
            laneOccupants[static_cast<size_t>(chosen)].push_back(placedIndex);
            placed.push_back(std::move(p));
        }

        if (placed.empty()) {
            if (hadContent) drawEmpty();
            return false;
        }
        beginFrame();
        {
            d2dCtx_->SetTransform(D2D1::Matrix3x2F::Identity());
            for (const Placed& p : placed) {
                D2D1_COLOR_F fill = D2D1::ColorF(
                    ((p.item->color >> 16) & 0xFF) / 255.0f,
                    ((p.item->color >> 8) & 0xFF) / 255.0f,
                    (p.item->color & 0xFF) / 255.0f,
                    alpha);
                fillBrush_->SetColor(fill);
                outlineBrush_->SetColor(D2D1::ColorF(0.0f, 0.0f, 0.0f, alpha));
                for (const GlyphOutline& g : p.layout->outlines) {
                    if (!g.geometry) continue;
                    d2dCtx_->SetTransform(
                        D2D1::Matrix3x2F::Translation(p.x + g.originX, p.y + g.originY));
                    d2dCtx_->DrawGeometry(
                        g.geometry.Get(), outlineBrush_.Get(), outlineWidth, strokeStyle_.Get());
                    d2dCtx_->FillGeometry(g.geometry.Get(), fillBrush_.Get());
                }
            }
            d2dCtx_->SetTransform(D2D1::Matrix3x2F::Identity());
        }
        endFrame();
        return true;
    }

    HWND hwnd_ = nullptr;
    std::shared_ptr<Shared> shared_;
    ComPtr<ID3D11Device> d3d_;
    ComPtr<ID3D11DeviceContext> d3dCtx_;
    ComPtr<IDXGIDevice> dxgiDevice_;
    ComPtr<IDXGIFactory2> dxgiFactory_;
    ComPtr<ID2D1Factory1> d2dFactory_;
    ComPtr<ID2D1Device> d2dDevice_;
    ComPtr<ID2D1DeviceContext> d2dCtx_;
    ComPtr<IDCompositionDevice> dcomp_;
    ComPtr<IDCompositionTarget> dcompTarget_;
    ComPtr<IDCompositionVisual> dcompVisual_;
    ComPtr<IDXGISwapChain1> swap_;
    ComPtr<IDXGISurface> backbuffer_;
    ComPtr<ID2D1Bitmap1> targetBitmap_;
    ComPtr<IDWriteFactory> dwrite_;
    ComPtr<IDWriteTextFormat> textFormat_;
    ComPtr<ID2D1StrokeStyle> strokeStyle_;
    ComPtr<ID2D1SolidColorBrush> fillBrush_;
    ComPtr<ID2D1SolidColorBrush> outlineBrush_;
    std::wstring fontFamily_;
    float textFontSize_ = 0.0f;
    int targetW_ = 0;
    int targetH_ = 0;
    std::unordered_map<std::wstring, std::shared_ptr<TextLayout>> layouts_;
};

struct Overlay {
    HWND hwnd = nullptr;
    std::shared_ptr<Shared> shared;
    std::thread worker;
};

struct RenderThreadArgs {
    Overlay* overlay = nullptr;
};

void renderMain(Overlay* overlay) {
    HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    timeBeginPeriod(1);
    Renderer renderer;
    std::string error;
    bool ok = renderer.init(overlay->hwnd, error);
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        overlay->shared->initDone = true;
        overlay->shared->initOk = ok;
        overlay->shared->initError = error;
    }
    overlay->shared->cv.notify_all();
    if (ok) renderer.run(overlay->shared);
    renderer.release();
    timeEndPeriod(1);
    if (SUCCEEDED(coHr)) CoUninitialize();
}

}  // namespace

extern "C" {

void* bplayer_overlay_create(uintptr_t hwnd, char* errbuf, int errlen) {
    if (errbuf && errlen > 0) errbuf[0] = 0;
    if (hwnd == 0 || !IsWindow(reinterpret_cast<HWND>(hwnd))) {
        writeError(errbuf, errlen, "宿主窗口句柄无效");
        return nullptr;
    }
    auto* overlay = new (std::nothrow) Overlay();
    if (!overlay) {
        writeError(errbuf, errlen, "内存不足");
        return nullptr;
    }
    overlay->hwnd = reinterpret_cast<HWND>(hwnd);
    overlay->shared = std::make_shared<Shared>();
    try {
        overlay->worker = std::thread(renderMain, overlay);
    } catch (const std::exception& e) {
        writeError(errbuf, errlen, std::string("启动渲染线程失败：") + e.what());
        delete overlay;
        return nullptr;
    }
    bool done = false, ok = false;
    std::string error;
    {
        std::unique_lock<std::mutex> lk(overlay->shared->mu);
        overlay->shared->cv.wait(lk, [&] { return overlay->shared->initDone; });
        done = overlay->shared->initDone;
        ok = overlay->shared->initOk;
        error = overlay->shared->initError;
    }
    (void)done;
    if (!ok) {
        writeError(errbuf, errlen, error.empty() ? "原生覆盖层初始化失败" : error);
        // init 失败时 renderMain 已把 initOk 置 false 并结束；仍要走标准收尾。
        {
            std::lock_guard<std::mutex> lk(overlay->shared->mu);
            overlay->shared->stop = true;
        }
        overlay->shared->cv.notify_all();
        if (overlay->worker.joinable()) overlay->worker.join();
        delete overlay;
        return nullptr;
    }
    return overlay;
}

void bplayer_overlay_destroy(void* handle) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        overlay->shared->stop = true;
    }
    overlay->shared->cv.notify_all();
    if (overlay->worker.joinable()) overlay->worker.join();
    delete overlay;
}

void bplayer_overlay_set_queue(void* handle, const BplayerOverlayItem* items, uint32_t count) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    auto queue = std::make_shared<std::vector<QueueItem>>();
    if (items && count > 0) {
        uint32_t limit = std::min<uint32_t>(count, 50000);
        queue->reserve(limit);
        for (uint32_t i = 0; i < limit; ++i) {
            const BplayerOverlayItem& src = items[i];
            if (!src.text || src.text_len == 0) continue;
            uint32_t len = std::min<uint32_t>(src.text_len, 512);
            QueueItem item;
            item.text.assign(reinterpret_cast<const wchar_t*>(src.text), len);
            item.mode = src.mode;
            item.color = src.color & 0xFFFFFFu;
            item.start = std::isfinite(src.start) ? src.start : 0.0;
            queue->push_back(std::move(item));
        }
        std::stable_sort(queue->begin(), queue->end(), [](const QueueItem& a, const QueueItem& b) {
            return a.start < b.start;
        });
    }
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        overlay->shared->queue = std::move(queue);
        overlay->shared->dirty = true;
    }
    overlay->shared->cv.notify_all();
}

void bplayer_overlay_set_style(
    void* handle,
    float font_size,
    float opacity,
    float speed_seconds,
    float margin_top,
    float margin_bottom,
    uint32_t modes_mask,
    int anti_overlap) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    auto style = std::make_shared<Style>();
    style->fontSize = clampFloat(font_size, 8.0f, 160.0f);
    style->opacity = clampFloat(opacity, 0.0f, 1.0f);
    style->speedSeconds = clampFloat(speed_seconds, 0.1f, 3600.0f);
    style->marginTop = clampFloat(margin_top, 0.0f, 0.9f);
    style->marginBottom = clampFloat(margin_bottom, 0.0f, 0.9f);
    if (style->marginTop + style->marginBottom > 0.98f) {
        style->marginBottom = std::max(0.0f, 0.98f - style->marginTop);
    }
    style->modesMask = modes_mask & 0x7u;
    style->antiOverlap = anti_overlap != 0;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        overlay->shared->style = std::move(style);
        overlay->shared->dirty = true;
    }
    overlay->shared->cv.notify_all();
}

void bplayer_overlay_resize(void* handle, int width, int height) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    width = std::max(0, width);
    height = std::max(0, height);
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        if (overlay->shared->width == width && overlay->shared->height == height) return;
        overlay->shared->width = width;
        overlay->shared->height = height;
        overlay->shared->dirty = true;
    }
    overlay->shared->cv.notify_all();
}

void bplayer_overlay_sync(
    void* handle,
    double time,
    int playing,
    double rate,
    int active) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    if (!std::isfinite(time)) time = 0.0;
    if (!std::isfinite(rate) || rate <= 0.0) rate = 1.0;
    bool newActive = active != 0;
    bool changed = false;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        Shared& s = *overlay->shared;
        if (newActive != s.active) {
            s.active = newActive;
            changed = true;
        }
        if (!newActive) {
            // 不显示期间忽略时间漂移，避免每 250 ms 醒来画一张全透明帧。
            if (changed) s.dirty = true;
        } else {
            bool newPlaying = playing != 0;
            if (newPlaying != s.playing || std::fabs(rate - s.rate) > 1e-9 ||
                std::fabs(time - s.time) > 1e-6) {
                s.playing = newPlaying;
                s.rate = rate;
                s.time = time;
                s.wall = monoSeconds();
                s.dirty = true;
                changed = true;
            } else if (changed) {
                s.playing = newPlaying;
                s.rate = rate;
                s.time = time;
                s.wall = monoSeconds();
                s.dirty = true;
            }
        }
    }
    if (changed) overlay->shared->cv.notify_all();
}

}  // extern "C"
