// Bplayer 原生弹幕覆盖层：DirectComposition 透明层上的 D3D11 → D2D1 → DirectWrite 字形轮廓。
//
// 线程边界：
// - Tauri 命令线程只改共享输入（队列/样式/视口/同步样本），不碰任何 COM 对象。
// - 后台排布线程用独立 DirectWrite factory 测量整份列表并生成不可变 Timeline 快照。
// - 渲染线程只做：等交换链帧槽 → 平滑时钟取当前媒体时间 → 二分取在屏条目 → 画缓存字形轮廓与填充 → Present。
//   默认由 waitable 交换链的呈现信号控拍；只有显式限帧才额外用高分辨率 waitable timer。
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX

#include <windows.h>
#include <d3d11_1.h>
#include <d3dcompiler.h>
#include <dxgi1_3.h>
#include <d2d1_1.h>
#include <d2d1_2.h>
#include <dwrite_3.h>
#include <dcomp.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <new>
#include <string>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

#include "overlay_api.h"
#include "overlay_clock.h"
#include "overlay_recovery.h"
#include "overlay_timeline.h"

using Microsoft::WRL::ComPtr;

namespace {

double qpcSeconds() {
    static const double frequency = [] {
        LARGE_INTEGER f{};
        QueryPerformanceFrequency(&f);
        return f.QuadPart > 0 ? static_cast<double>(f.QuadPart) : 1.0;
    }();
    LARGE_INTEGER c{};
    QueryPerformanceCounter(&c);
    return static_cast<double>(c.QuadPart) / frequency;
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

bool allowedFrameLimit(uint32_t fps) {
    switch (fps) {
        case 0u:
        case 60u:
        case 120u:
        case 144u:
        case 165u:
        case 240u:
            return true;
        default:
            return false;
    }
}

// Windows 会按焦点/可见性自动把窗口线程降到 Medium/Low QoS；仅对正在前台或可见播放的渲染线程
// 显式请求 High QoS，暂停/隐藏/空闲时恢复自动，不把整个 WebView 或常驻后台线程一起提权。
bool setRenderThreadHighQos(bool high) noexcept {
    THREAD_POWER_THROTTLING_STATE state{};
    state.Version = THREAD_POWER_THROTTLING_CURRENT_VERSION;
    state.ControlMask = high ? THREAD_POWER_THROTTLING_EXECUTION_SPEED : 0u;
    state.StateMask = 0u;
    return SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, &state, sizeof(state)) != FALSE;
}

HRESULT setCompositorBoost(bool enable) {
    using BoostFn = HRESULT(WINAPI*)(BOOL);
    static BoostFn boost = [] {
        HMODULE dcomp = GetModuleHandleW(L"dcomp.dll");
        return dcomp ? reinterpret_cast<BoostFn>(GetProcAddress(dcomp, "DCompositionBoostCompositorClock")) : nullptr;
    }();
    return boost ? boost(enable ? TRUE : FALSE) : E_NOTIMPL;
}

struct RenderThreadQos {
    int mode = -1; // -1 未设置，1 显式 High，0 系统自动，2 本次会话不支持显式设置
    bool cpuBoosted = false;
    bool boostAttempted = false;
    bool compositorBoosted = false;
    void update(bool high) {
        if (high) {
            if (!boostAttempted) { boostAttempted = true; compositorBoosted = SUCCEEDED(setCompositorBoost(true)); }
            if (mode != 1 && mode != 2) mode = setRenderThreadHighQos(true) ? 1 : 2;
            // 失焦后普通线程优先级会被前台应用压住；只在本渲染线程真正出帧期间提高 CPU 调度，停止即还原。
            if (!cpuBoosted && SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL)) cpuBoosted = true;
        } else {
            if (compositorBoosted) { setCompositorBoost(false); compositorBoosted = false; boostAttempted = false; }
            if (mode != 0 && mode != 2) mode = setRenderThreadHighQos(false) ? 0 : 2;
            if (cpuBoosted) {
                SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
                cpuBoosted = false;
            }
        }
    }
    // CPU 预乘精灵路径的渲染线程只做内存混合，不碰 D3D/DWM 队列。不能沿用旧 GPU 实验的
    // TIME_CRITICAL + DCompositionBoostCompositorClock：那会在整个播放期间抢占 WebView2/输入线程与合成器节拍，
    // 肉眼就是播放控件条点击、滑出/收起都发肉。这里只保留“失焦时别被降成 EcoQoS”的 HighQoS 请求和温和的
    // ABOVE_NORMAL（仍高于普通线程，但低于 HIGHEST/TIME_CRITICAL），暂停/隐藏立刻交还系统自动。
    void updateCpu(bool high) {
        if (high) {
            if (mode != 1 && mode != 2) mode = setRenderThreadHighQos(true) ? 1 : 2;
            if (!cpuBoosted && SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL)) cpuBoosted = true;
        } else {
            if (mode != 0 && mode != 2) mode = setRenderThreadHighQos(false) ? 0 : 2;
            if (cpuBoosted) {
                SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
                cpuBoosted = false;
            }
        }
    }

    ~RenderThreadQos() {
        if (compositorBoosted) setCompositorBoost(false);
        if (mode == 1) setRenderThreadHighQos(false);
        if (cpuBoosted) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
    }
};

constexpr uint32_t kMaxQueueItems = BPLAYER_OVERLAY_MAX_ITEMS;       // 200000
constexpr uint32_t kMaxTextUnits = BPLAYER_OVERLAY_MAX_TEXT_UNITS;   // 512
constexpr uint64_t kMaxTotalUnits = BPLAYER_OVERLAY_MAX_TOTAL_UNITS; // 8,000,000 UTF-16
constexpr size_t kSampleRing = 64;
constexpr size_t kTextCacheCapacity = 2048;
// sprite 位图四周至少留的透明余量；加粗外描边时按实际半径在 bake 内取更大的 padding。
constexpr uint32_t kMinSpritePadding = 4;
// 斜45度投影：每轴位移随物理字号增长，最低 2px；dx=dy 才是严格的右下45度硬边投影。
constexpr float kProjection45FontFactor = 0.08f;
constexpr uint32_t kMinProjection45Offset = 2;
constexpr size_t kTraceCapacity = 8192;
constexpr double kLayoutDebounceSeconds = 0.180;
constexpr double kIdlePollSeconds = 0.008;

struct QueueItem {
    std::wstring text;
    uint32_t mode = 0;
    uint32_t color = 0xFFFFFF;
    double start = 0.0;
};

struct Style {
    float fontSize = 25.0f;
    float opacity = 1.0f;
    float speedSeconds = 20.0f; // 已按同步倍速折算成媒体秒
    float marginTop = 0.0f;
    float marginBottom = 0.25f;
    uint32_t modesMask = 0x7;
    bool antiOverlap = true;
    bool outlineEnabled = true;
    float outlineStrength = 0.75f; // 物理倍率；0.75 是上限（界面显示100%，实际沿用旧版75%的效果）
    bool projection45 = false;     // true 时只做斜45度硬投影，忽略 outlineEnabled/outlineStrength
};

struct SyncSample {
    double positionSeconds = 0.0;
    double observedSeconds = 0.0;
    double rate = 1.0;
    bool playing = false;
};

struct Snapshot {
    std::shared_ptr<const bplayer::Timeline> timeline;
    Style style;
    int width = 0;
    int height = 0;
    uint64_t queueGeneration = 0;
    uint64_t layoutGeneration = 0;
    double createdAt = 0.0;
};

struct Health {
    uint32_t status = 0; // 0 ok / 1 recovering / 2 error
    uint32_t frameLimit = 0;
    uint64_t frames = 0;
    uint64_t framesWithContent = 0;
    uint64_t lastActive = 0;
    std::array<double, 512> intervals{};
    size_t intervalCount = 0;
    size_t intervalNext = 0;
    uint64_t deviceRebuilds = 0;
    int32_t lastHr = 0;
    uint64_t presentFailures = 0;
};

struct Shared {
    std::mutex mu;
    std::condition_variable cvRender;
    std::condition_variable cvLayout;
    bool stop = false;

    // 输入（Tauri 线程写，渲染/排布线程读）
    bool active = false;
    bool playing = false;
    double rate = 1.0;
    int width = 0;
    int height = 0;
    uint32_t frameLimit = 0;
    uint64_t visibilityEpoch = 0;
    std::deque<SyncSample> samples;
    uint64_t droppedSamples = 0;
    bool dirty = true;

    // 排布输入与已发布快照
    std::shared_ptr<const std::vector<QueueItem>> queue;
    std::shared_ptr<const Style> style = std::make_shared<Style>();
    uint64_t queueGeneration = 0;
    uint64_t layoutGeneration = 0;
    uint64_t changeCounter = 0;
    double lastLayoutChange = 0.0;
    std::atomic<bool> cancelFlag{false};
    std::shared_ptr<const Snapshot> snapshot;

    // 排布诊断
    uint64_t layoutBuilds = 0;
    uint64_t layoutCancelled = 0;
    uint32_t acceptedItems = 0;
    uint64_t rejectedNoLane = 0;
    uint64_t rejectedInvalid = 0;
    uint64_t rejectedTooWide = 0;
    uint64_t storedItems = 0;
    uint64_t requestedItems = 0;
    uint64_t queueInvalid = 0;
    uint64_t queueBudgetDropped = 0;

    Health health;

    // 创建握手（renderMain 初始化图形后置位）
    bool initDone = false;
    bool initOk = false;
    std::string initError;
};

// ---------------------------------------------------------------------------
// 有界帧轨迹。未设置环境变量时 enabled=false，不分配 vector、不写文件；热路径只填栈上 POD。
// Extra column playing 用于离线 S2 排除暂停段（轨道只在实际提交帧时写）。
// ---------------------------------------------------------------------------
struct TracedFrame {
    uint64_t frame = 0;
    double qpcSeconds = 0.0;
    double mediaMs = 0.0;
    uint64_t generation = 0;
    uint32_t active = 0;
    bool hasFirst = false;
    uint64_t firstSource = 0;
    float firstX = 0.0f;
    float firstWidth = 0.0f;
    float viewportW = 0.0f;
    float viewportH = 0.0f;
    double firstDurationMs = 0.0;
    bool intervalValid = false;
    double intervalMs = 0.0;
    double drawCpuMs = 0.0;
    double frameWaitMs = 0.0;
    double pumpMs = 0.0;
    uint32_t uploadedSprites = 0;
    double endDrawMs = 0.0;
    HRESULT gpuPriorityHr = E_NOTIMPL;
    int32_t renderQos = 0;
    double presentCallMs = 0.0;
    HRESULT presentHr = S_OK;
    bool hasPresentStats = false;
    uint64_t presentCount = 0;
    uint64_t presentRefreshCount = 0;
    uint32_t deviceRebuilds = 0;
    bool playing = false;
    bool discontinuity = false;
};

class FrameTrace {
public:
    void configureFromEnv() {
        if (checked_) return;
        checked_ = true;
        wchar_t buf[32768];
        DWORD n = GetEnvironmentVariableW(L"BPLAYER_NATIVE_DANMAKU_TRACE", buf, 32768);
        if (n == 0 || n >= 32768) return;
        path_.assign(buf, n);
        if (path_.empty()) return;
        enabled_ = true;
        frames_.reserve(kTraceCapacity);
        origin_ = qpcSeconds();
    }
    bool enabled() const { return enabled_; }
    double origin() const { return origin_; }
    void record(const TracedFrame& frame) {
        if (!enabled_) return;
        if (frames_.size() < kTraceCapacity) {
            frames_.push_back(frame);
        } else {
            frames_[static_cast<size_t>(total_ % kTraceCapacity)] = frame;
        }
        ++total_;
    }
    void flush() {
        if (!enabled_ || flushed_) return;
        flushed_ = true;
        HANDLE file = CreateFileW(path_.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                                  CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) return;
        std::string out;
        out.reserve(280 + frames_.size() * 190);
        out += "frame,qpc_s,media_ms,generation,active,first_source_index,first_x_px,first_width_px,";
        out += "viewport_w_px,viewport_h_px,first_duration_ms,interval_ms,draw_cpu_ms,present_hr,";
        out += "present_count,present_refresh_count,device_rebuilds,playing,discontinuity,wait_ms,present_call_ms,pump_ms,uploaded_sprites,enddraw_ms,gpu_priority_hr,render_qos\n";
        const size_t start = total_ > frames_.size() ? static_cast<size_t>(total_ % frames_.size()) : 0;
        for (size_t k = 0; k < frames_.size(); ++k) {
            const TracedFrame& f = frames_[(start + k) % frames_.size()];
            char source[32] = "";
            char fx[32] = "";
            char fw[32] = "";
            char vw[32] = "";
            char vh[32] = "";
            char fd[32] = "";
            if (f.hasFirst) {
                std::snprintf(source, sizeof(source), "%llu", static_cast<unsigned long long>(f.firstSource));
                std::snprintf(fx, sizeof(fx), "%.3f", f.firstX);
                std::snprintf(fw, sizeof(fw), "%.3f", f.firstWidth);
                std::snprintf(vw, sizeof(vw), "%.1f", f.viewportW);
                std::snprintf(vh, sizeof(vh), "%.1f", f.viewportH);
                std::snprintf(fd, sizeof(fd), "%.3f", f.firstDurationMs);
            }
            char interval[48] = "";
            if (f.intervalValid) std::snprintf(interval, sizeof(interval), "%.4f", f.intervalMs);
            char pc[32] = "";
            char prc[32] = "";
            if (f.hasPresentStats) {
                std::snprintf(pc, sizeof(pc), "%llu", static_cast<unsigned long long>(f.presentCount));
                std::snprintf(prc, sizeof(prc), "%llu", static_cast<unsigned long long>(f.presentRefreshCount));
            }
            char line[768];
            int len = std::snprintf(
                line, sizeof(line),
                "%llu,%.6f,%.3f,%llu,%u,%s,%s,%s,%s,%s,%s,%s,%.4f,0x%08X,%s,%s,%u,%d,%d,%.4f,%.4f,%.4f,%u,%.4f,0x%08lX,%d\n",
                static_cast<unsigned long long>(f.frame), f.qpcSeconds - origin_, f.mediaMs,
                static_cast<unsigned long long>(f.generation), f.active, source, fx, fw, vw, vh, fd,
                interval, f.drawCpuMs, static_cast<unsigned>(f.presentHr), pc, prc, f.deviceRebuilds,
                f.playing ? 1 : 0, f.discontinuity ? 1 : 0, f.frameWaitMs, f.presentCallMs,
                f.pumpMs, f.uploadedSprites, f.endDrawMs, static_cast<unsigned long>(f.gpuPriorityHr), f.renderQos);
            if (len > 0) out.append(line, static_cast<size_t>(std::min<int>(len, static_cast<int>(sizeof(line) - 1))));
        }
        if (!out.empty()) {
            DWORD written = 0;
            WriteFile(file, out.data(), static_cast<DWORD>(out.size()), &written, nullptr);
        }
        CloseHandle(file);
    }

private:
    bool checked_ = false;
    bool enabled_ = false;
    bool flushed_ = false;
    std::wstring path_;
    std::vector<TracedFrame> frames_;
    double origin_ = 0.0;
    uint64_t total_ = 0;
};

// ---------------------------------------------------------------------------
// 后台排布：独立 DirectWrite factory；每次变化只保留最新请求，结果与代际匹配才原子发布。
// ---------------------------------------------------------------------------
class LayoutWorker {
public:
    explicit LayoutWorker(std::shared_ptr<Shared> shared) : shared_(std::move(shared)) {}
    ~LayoutWorker() { stopAndJoin(); }

    void start() {
        if (!thread_.joinable()) thread_ = std::thread(&LayoutWorker::run, this);
    }
    void stopAndJoin() {
        if (thread_.joinable()) thread_.join();
    }

private:
    std::wstring chooseFamily() {
        const wchar_t* candidates[] = {L"SimHei", L"Microsoft YaHei UI", L"Microsoft YaHei", L"Microsoft JhengHei", L"Segoe UI"};
        ComPtr<IDWriteFontCollection> collection;
        if (FAILED(dwrite_->GetSystemFontCollection(&collection, FALSE)) || !collection) return L"";
        for (const wchar_t* cand : candidates) {
            UINT32 idx = 0;
            BOOL exists = FALSE;
            if (SUCCEEDED(collection->FindFamilyName(cand, &idx, &exists)) && exists) return cand;
        }
        return L"";
    }

    bool ensureMeasureFormat(float fontSize) {
        if (!dwrite_) return false;
        if (format_ && std::fabs(fontSize - formatSize_) < 0.001f) return true;
        ComPtr<IDWriteTextFormat> fmt;
        HRESULT hr = dwrite_->CreateTextFormat(family_.c_str(), nullptr, DWRITE_FONT_WEIGHT_NORMAL,
                                               DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                               fontSize, L"zh-cn", &fmt);
        if (FAILED(hr) || !fmt) return false;
        fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        fmt->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
        fmt->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
        format_ = fmt;
        formatSize_ = fontSize;
        return true;
    }

    bplayer::TextExtent measure(const std::wstring& text, float fontSize) {
        if (!dwrite_ || text.empty() || !ensureMeasureFormat(fontSize)) return {0.0f, 0.0f};
        ComPtr<IDWriteTextLayout> layout;
        HRESULT hr = dwrite_->CreateTextLayout(text.c_str(), static_cast<UINT32>(text.size()),
                                               format_.Get(), 1000000.0f, 2000.0f, &layout);
        if (FAILED(hr) || !layout) return {0.0f, 0.0f};
        DWRITE_TEXT_METRICS metrics{};
        if (FAILED(layout->GetMetrics(&metrics))) return {0.0f, 0.0f};
        return {metrics.width, metrics.height};
    }

    void run() {
        HRESULT hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                         reinterpret_cast<IUnknown**>(dwrite_.GetAddressOf()));
        if (SUCCEEDED(hr) && dwrite_) family_ = chooseFamily();
        for (;;) {
            std::shared_ptr<const std::vector<QueueItem>> queue;
            std::shared_ptr<const Style> style;
            int width = 0, height = 0;
            uint64_t queueGeneration = 0, layoutGeneration = 0, version = 0;
            {
                std::unique_lock<std::mutex> lk(shared_->mu);
                for (;;) {
                    if (shared_->stop) return;
                    if (!shared_->queue) {
                        shared_->cvLayout.wait(lk, [&] { return shared_->stop || shared_->queue != nullptr; });
                        continue;
                    }
                    const bool hasCurrent = shared_->snapshot &&
                        shared_->snapshot->queueGeneration == shared_->queueGeneration &&
                        shared_->snapshot->layoutGeneration == shared_->layoutGeneration;
                    if (hasCurrent) {
                        const uint64_t seenVersion = shared_->changeCounter;
                        shared_->cvLayout.wait(lk, [&] {
                            return shared_->stop || shared_->changeCounter != seenVersion ||
                                   !shared_->snapshot ||
                                   shared_->snapshot->queueGeneration != shared_->queueGeneration ||
                                   shared_->snapshot->layoutGeneration != shared_->layoutGeneration;
                        });
                        continue;
                    }
                    const bool contentUrgent = !shared_->snapshot ||
                        shared_->snapshot->queueGeneration != shared_->queueGeneration;
                    if (!contentUrgent) {
                        // 样式/缩放连续拖动只在 180ms 内合并；初次播放和换内容立即排布。
                        const double remaining = shared_->lastLayoutChange + kLayoutDebounceSeconds - qpcSeconds();
                        if (remaining > 0.0005) {
                            shared_->cvLayout.wait_for(lk, std::chrono::duration<double>(remaining));
                            continue;
                        }
                    }
                    queue = shared_->queue;
                    style = shared_->style;
                    width = shared_->width;
                    height = shared_->height;
                    queueGeneration = shared_->queueGeneration;
                    layoutGeneration = shared_->layoutGeneration;
                    version = shared_->changeCounter;
                    shared_->cancelFlag.store(false, std::memory_order_relaxed);
                    break;
                }
            }

            std::vector<bplayer::TimelineInput> inputs;
            inputs.reserve(queue->size());
            bool copyCancelled = false;
            for (size_t i = 0; i < queue->size(); ++i) {
                if ((i & 1023u) == 0 && shared_->cancelFlag.load(std::memory_order_relaxed)) {
                    copyCancelled = true;
                    break;
                }
                const QueueItem& src = (*queue)[i];
                bplayer::TimelineInput in;
                in.text = src.text;
                in.mode = src.mode;
                in.color = src.color;
                in.startSeconds = src.start;
                in.sourceIndex = i;
                inputs.push_back(std::move(in));
            }
            bplayer::BuildResult result;
            if (copyCancelled) {
                result.cancelled = true;
            } else {
                bplayer::TimelineStyle ts;
                ts.fontSize = style->fontSize;
                ts.strokeWidth = std::max(1.0f, style->fontSize * 0.065f);
                ts.marginTopFraction = style->marginTop;
                ts.marginBottomFraction = style->marginBottom;
                ts.speedSeconds = style->speedSeconds;
                ts.modesMask = style->modesMask;
                ts.antiOverlap = style->antiOverlap;
                ts.viewportWidth = width;
                ts.viewportHeight = height;
                bplayer::TextMeasure fn = [this](const std::wstring& text, float fs) { return measure(text, fs); };
                result = bplayer::buildTimeline(std::move(inputs), ts, fn, queueGeneration, shared_->cancelFlag);
            }

            {
                std::lock_guard<std::mutex> lk(shared_->mu);
                if (shared_->stop) return;
                const bool cancelled = result.cancelled || shared_->cancelFlag.load(std::memory_order_relaxed);
                const bool stale = shared_->changeCounter != version ||
                                   shared_->queueGeneration != queueGeneration ||
                                   shared_->layoutGeneration != layoutGeneration;
                if (cancelled || stale || !result.timeline) {
                    ++shared_->layoutCancelled;
                    continue;
                }
                auto snap = std::make_shared<Snapshot>();
                snap->timeline = result.timeline;
                snap->style = *style;
                snap->width = width;
                snap->height = height;
                snap->queueGeneration = queueGeneration;
                snap->layoutGeneration = layoutGeneration;
                snap->createdAt = qpcSeconds();
                shared_->snapshot = std::move(snap);
                ++shared_->layoutBuilds;
                shared_->acceptedItems = static_cast<uint32_t>(std::min<size_t>(result.accepted, UINT32_MAX));
                shared_->rejectedNoLane = result.noLane;
                shared_->rejectedInvalid = result.invalid;
                shared_->rejectedTooWide = result.tooWide;
                shared_->cvRender.notify_all();
            }
        }
    }

    std::shared_ptr<Shared> shared_;
    std::thread thread_;
    ComPtr<IDWriteFactory> dwrite_;
    ComPtr<IDWriteTextFormat> format_;
    std::wstring family_;
    float formatSize_ = 0.0f;
};

// 彩色轮廓精灵缓存键：同一个字面不同颜色要生成不同预乘位图，不能共用 fillBrush 的颜色以外观冒充缓存命中。
struct SpriteKey {
    std::wstring text;
    uint32_t color = 0xFFFFFF;
    bool operator==(const SpriteKey& other) const noexcept {
        return color == other.color && text == other.text;
    }
};
struct SpriteKeyHash {
    size_t operator()(const SpriteKey& key) const noexcept {
        const size_t h = std::hash<std::wstring>{}(key.text);
        return h ^ (static_cast<size_t>(key.color) * static_cast<size_t>(0x9E3779B1u) + (h << 6) + (h >> 2));
    }
};

struct BakedSprite {
    SpriteKey key;
    uint64_t requestId = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t stride = 0;
    uint32_t padding = 0; // 文字原点相对位图左上角的物理像素余量，含外描边扩展
    float textWidth = 0.0f;
    float textHeight = 0.0f;
    std::vector<uint8_t> pixels;
    bool ok = false;
};

// 矢量描边/软件栅格化放到独立编组线程；渲染线程只在结果就绪时上传位图并混合，不在出帧路径上提轮廓。
class SpriteBaker {
public:
    ~SpriteBaker() { stop(); }

    bool start(std::wstring family) {
        stop();
        family_ = std::move(family);
        stopping_ = false;
        try {
            thread_ = std::thread([this] { run(); });
        } catch (...) {
            return false;
        }
        return true;
    }

    bool request(uint64_t id, const SpriteKey& key, float fontSize, float outlineWidth, bool projection45) {
        std::lock_guard<std::mutex> lk(mu_);
        if (!thread_.joinable() || stopping_) return false;
        jobs_.push_back(Job{id, key, fontSize, outlineWidth, projection45});
        cv_.notify_one();
        return true;
    }

    void take(std::vector<BakedSprite>& out) {
        std::lock_guard<std::mutex> lk(mu_);
        out.swap(done_);
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (!thread_.joinable()) return;
            stopping_ = true;
            jobs_.clear();
            done_.clear();
        }
        cv_.notify_all();
        if (thread_.joinable()) thread_.join();
    }

private:
    struct Job {
        uint64_t id = 0;
        SpriteKey key;
        float fontSize = 25.0f;
        float outlineWidth = 2.5f;
        bool projection45 = false;
    };

    void run() {
        HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        bool ready = true;
        ComPtr<ID2D1Factory1> factory;
        ComPtr<IWICImagingFactory> wic;
        ComPtr<IDWriteFactory> dwrite;
        ComPtr<IDWriteTextFormat> format;
        float formatSize = -1.0f;
        DWRITE_FACTORY_TYPE dwType = DWRITE_FACTORY_TYPE_SHARED;
        if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory1), nullptr,
                                     reinterpret_cast<void**>(factory.GetAddressOf())))) ready = false;
        if (ready && (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                              IID_PPV_ARGS(&wic))) || !wic)) ready = false;
        if (ready && (FAILED(DWriteCreateFactory(dwType, __uuidof(IDWriteFactory),
                                                 reinterpret_cast<IUnknown**>(dwrite.GetAddressOf()))) || !dwrite)) ready = false;
        for (;;) {
            Job job;
            {
                std::unique_lock<std::mutex> lk(mu_);
                cv_.wait(lk, [&] { return stopping_ || !jobs_.empty(); });
                if (stopping_) break;
                job = std::move(jobs_.front());
                jobs_.pop_front();
            }
            BakedSprite out;
            out.requestId = job.id;
            out.key = job.key;
            if (ready) bake(job, out, factory.Get(), wic.Get(), dwrite.Get(), format, formatSize);
            {
                std::lock_guard<std::mutex> lk(mu_);
                done_.push_back(std::move(out));
            }
        }
        format.Reset();
        dwrite.Reset();
        wic.Reset();
        factory.Reset();
        if (SUCCEEDED(coHr)) CoUninitialize();
    }

    void bake(const Job& job, BakedSprite& out, ID2D1Factory1* factory, IWICImagingFactory* wic,
                     IDWriteFactory* dwrite, ComPtr<IDWriteTextFormat>& format, float& formatSize) {
        if (std::fabs(job.fontSize - formatSize) >= 0.01f) {
            format.Reset();
            HRESULT fr = dwrite->CreateTextFormat(family_.c_str(), nullptr, DWRITE_FONT_WEIGHT_NORMAL,
                                                  DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                                  job.fontSize, L"zh-cn", &format);
            if (FAILED(fr) || !format) return;
            format->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
            format->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
            format->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
            formatSize = job.fontSize;
        }
        ComPtr<IDWriteTextLayout> layout;
        HRESULT hr = dwrite->CreateTextLayout(job.key.text.c_str(), static_cast<UINT32>(job.key.text.size()),
                                              format.Get(), 1000000.0f, 2000.0f, &layout);
        if (FAILED(hr) || !layout) return;
        DWRITE_TEXT_METRICS tm{};
        hr = layout->GetMetrics(&tm);
        if (FAILED(hr) || !std::isfinite(tm.width) || !std::isfinite(tm.height) ||
            !(tm.width > 0.0f) || !(tm.height > 0.0f) || tm.width > 16384.0f || tm.height > 1024.0f) return;
        // 外描边按膨胀半径、斜投影按右下位移各自留够透明余量；两种装饰互斥，不叠加。
        // 投影位移 dx=dy=round(物理字号×0.08)，最低2px：25px 为向右下(2,2)px的45度硬投影，无模糊。
        const uint32_t projectionOffset = job.projection45
            ? std::max(kMinProjection45Offset, static_cast<uint32_t>(std::lround(job.fontSize * kProjection45FontFactor)))
            : 0u;
        const float radius = job.projection45 ? 0.0f : std::max(0.0f, std::min(job.outlineWidth, 24.0f));
        const uint32_t pad = job.projection45
            ? std::max(kMinSpritePadding, projectionOffset + 1u)
            : std::max(kMinSpritePadding, static_cast<uint32_t>(std::ceil(radius)) + 1u);
        const uint32_t w = static_cast<uint32_t>(std::ceil(tm.width)) + 2 * pad;
        const uint32_t h = static_cast<uint32_t>(std::ceil(tm.height)) + 2 * pad;
        ComPtr<IWICBitmap> surface;
        hr = wic->CreateBitmap(w, h, GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnLoad, &surface);
        if (FAILED(hr) || !surface) return;
        ComPtr<ID2D1RenderTarget> rt;
        D2D1_RENDER_TARGET_PROPERTIES props = D2D1::RenderTargetProperties(
            D2D1_RENDER_TARGET_TYPE_DEFAULT,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED), 96.0f, 96.0f);
        hr = factory->CreateWicBitmapRenderTarget(surface.Get(), &props, &rt);
        if (FAILED(hr) || !rt) return;
        rt->SetAntialiasMode(D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        rt->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        ComPtr<ID2D1SolidColorBrush> ink;
        // 只让 DirectWrite 产出一张干净的抗锯齿覆盖率蒙版（白墨透明底），颜色稍后统一按请求着色。
        // 不能直接用彩色墨反推覆盖率：暗色的最大通道很小，量化噪声大；白墨的 rawMax 就是覆盖率。
        hr = rt->CreateSolidColorBrush(D2D1::ColorF(1.0f, 1.0f, 1.0f, 1.0f), &ink);
        if (FAILED(hr) || !ink) return;
        rt->BeginDraw();
        rt->SetTransform(D2D1::Matrix3x2F::Identity());
        rt->Clear(D2D1::ColorF(0, 0, 0, 0));
        rt->DrawTextLayout(D2D1::Point2F(static_cast<float>(pad), static_cast<float>(pad)),
                           layout.Get(), ink.Get(), D2D1_DRAW_TEXT_OPTIONS_NONE);
        hr = rt->EndDraw();
        if (FAILED(hr)) return;
        WICRect area{0, 0, static_cast<INT>(w), static_cast<INT>(h)};
        ComPtr<IWICBitmapLock> lock;
        hr = surface->Lock(&area, WICBitmapLockRead, &lock);
        UINT stride = 0;
        UINT bytes = 0;
        BYTE* data = nullptr;
        if (SUCCEEDED(hr) && lock) hr = lock->GetStride(&stride);
        if (SUCCEEDED(hr)) hr = lock->GetDataPointer(&bytes, &data);
        if (FAILED(hr) || !data || stride != w * 4 || bytes < stride * h) return;
        const size_t cells = static_cast<size_t>(w) * h;
        std::vector<uint8_t> coverage(cells, 0);
        for (uint32_t y = 0; y < h; ++y) {
            for (uint32_t x = 0; x < w; ++x) {
                const size_t idx = static_cast<size_t>(y) * stride + static_cast<size_t>(x) * 4;
                coverage[static_cast<size_t>(y) * w + x] = std::max({data[idx], data[idx + 1], data[idx + 2]});
            }
        }
        // 黑色底层有两种互斥形态：
        //   描边：字形覆盖率在半径 radius 的圆盘内做形态学膨胀（灰度 max 保边，不引入高斯模糊）；
        //   斜45度投影：把同字形覆盖率整体向右下平移(offset,offset)px作为纯黑硬投影，不模糊、不外扩轮廓。
        // 二者都只生成填在彩色字形下方的黑色覆盖 S，彩色填充 F 原样保留、不被蚕食。
        std::vector<uint8_t> silhouette;
        if (job.projection45) {
            silhouette.assign(cells, 0);
            const int offset = static_cast<int>(projectionOffset);
            for (uint32_t y = 0; y < h; ++y) {
                for (uint32_t x = 0; x < w; ++x) {
                    const int sx = static_cast<int>(x) - offset;
                    const int sy = static_cast<int>(y) - offset;
                    if (sx < 0 || sy < 0 || sx >= static_cast<int>(w) || sy >= static_cast<int>(h)) continue;
                    silhouette[static_cast<size_t>(y) * w + x] = coverage[static_cast<size_t>(sy) * w + sx];
                }
            }
        } else if (radius > 0.0f) {
            const int reach = static_cast<int>(std::ceil(radius));
            const float radiusSq = radius * radius + 0.001f;
            std::vector<std::pair<int, int>> disk;
            disk.reserve(static_cast<size_t>((2 * reach + 1) * (2 * reach + 1)));
            for (int dy = -reach; dy <= reach; ++dy) {
                for (int dx = -reach; dx <= reach; ++dx) {
                    if (static_cast<float>(dx * dx + dy * dy) <= radiusSq) disk.emplace_back(dx, dy);
                }
            }
            silhouette.assign(cells, 0);
            for (uint32_t y = 0; y < h; ++y) {
                for (uint32_t x = 0; x < w; ++x) {
                    unsigned expanded = 0;
                    for (const auto& d : disk) {
                        const int nx = static_cast<int>(x) + d.first;
                        const int ny = static_cast<int>(y) + d.second;
                        if (nx < 0 || ny < 0 || nx >= static_cast<int>(w) || ny >= static_cast<int>(h)) continue;
                        expanded = std::max(expanded, static_cast<unsigned>(coverage[static_cast<size_t>(ny) * w + nx]));
                    }
                    silhouette[static_cast<size_t>(y) * w + x] = static_cast<uint8_t>(expanded);
                }
            }
        }
        // 正确合成“不透明黑色底层在下、彩色字形在上”：输出是预乘 PBGRA。
        //   RGB   = 字形颜色 × 填充覆盖率 F（黑墨贡献 0）
        //   Alpha = F + S×(1−F)，S 是外扩剪影或平移后的投影覆盖率
        // 不能把 RGB 按 F 着色却把 Alpha 只写成 F：白字边缘在亮底上会透成灰色虚线；也不能把 RGB 直接
        // 写成满色再配 S：半透明内缘会被错误提亮成彩色光晕。全满的字形内部仍是原色、Alpha=255。
        // 关闭描边时没有黑色底层，Alpha 必须就是 F；仍套 S=F 的叠加公式会凭空加厚抗锯齿边缘。
        const unsigned cb = job.key.color & 0xFFu;
        const unsigned cg = (job.key.color >> 8) & 0xFFu;
        const unsigned cr = (job.key.color >> 16) & 0xFFu;
        std::vector<uint8_t> shaded(static_cast<size_t>(stride) * h, 0);
        for (size_t i = 0; i < cells; ++i) {
            const unsigned f = coverage[i];
            const unsigned s = silhouette.empty() ? 0u : silhouette[i];
            if (!s && !f) continue;
            const size_t idx = i * 4;
            if (f) {
                shaded[idx] = static_cast<uint8_t>((cb * f + 127u) / 255u);
                shaded[idx + 1] = static_cast<uint8_t>((cg * f + 127u) / 255u);
                shaded[idx + 2] = static_cast<uint8_t>((cr * f + 127u) / 255u);
            }
            shaded[idx + 3] = s
                ? static_cast<uint8_t>(std::min(255u, f + ((s * (255u - f) + 127u) / 255u)))
                : static_cast<uint8_t>(f);
        }
        out.pixels = std::move(shaded);
        out.width = w;
        out.height = h;
        out.stride = stride;
        out.padding = pad;
        out.textWidth = tm.width;
        out.textHeight = tm.height;
        out.ok = true;
    }

    std::wstring family_;
    std::thread thread_;
    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<Job> jobs_;
    std::vector<BakedSprite> done_;
    bool stopping_ = false;
};

// ---------------------------------------------------------------------------
// 渲染器与图形设备恢复
// ---------------------------------------------------------------------------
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
        return initGraphics(error);
    }

    void run(const std::shared_ptr<Shared>& shared);

    void release() {
        releaseGraphics();
        trace_.flush();
        if (frameTimer_) {
            CloseHandle(frameTimer_);
            frameTimer_ = nullptr;
        }
        shared_.reset();
        hwnd_ = nullptr;
    }

private:
    enum class SpriteState : uint8_t { Pending, Ready, Failed };
    struct SpriteVertex {
        float x, y, u, v, alpha;
    };
    static_assert(sizeof(SpriteVertex) == 20, "SpriteVertex layout must match input element description");
    struct TextCacheEntry {
        ComPtr<ID3D11Texture2D> texture;
        ComPtr<ID3D11ShaderResourceView> view;
        std::vector<uint8_t> pixels;
        uint32_t pixelStride = 0;
        float width = 0.0f;
        float height = 0.0f;
        float outlineWidth = 1.0f;
        uint32_t padding = 0;
        uint32_t bitmapW = 0;
        uint32_t bitmapH = 0;
        uint64_t lastUse = 0;
        uint64_t requestId = 0;
        SpriteState state = SpriteState::Pending;
    };

    enum class SubmitKind { Presented, Occluded, Fault, Fatal };
    struct SubmitResult {
        SubmitKind kind = SubmitKind::Presented;
        HRESULT hr = S_OK;
    };
    struct CpuPresentJob {
        uint64_t id = 0;
        HDC dc = nullptr;
        int width = 0, height = 0;
        POINT dst{};
    };

    bool initSpritePipeline(std::string& error) {
        static const char* kSource = R"hlsl(
struct VSIn { float2 pos : POSITION; float2 uv : TEXCOORD0; float alpha : TEXCOORD1; };
struct PSIn { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float alpha : TEXCOORD1; };
PSIn VSMain(VSIn i) {
    PSIn o;
    o.pos = float4(i.pos, 0.0, 1.0);
    o.uv = i.uv;
    o.alpha = i.alpha;
    return o;
}
Texture2D<float4> sprites : register(t0);
SamplerState linearClamp : register(s0);
float4 PSMain(PSIn i) : SV_Target {
    return sprites.Sample(linearClamp, i.uv) * i.alpha;
}
)hlsl";
        ComPtr<ID3DBlob> vsCode, psCode, messages;
        HRESULT hr = D3DCompile(kSource, std::strlen(kSource), "bplayer_sprite", nullptr, nullptr, "VSMain", "vs_4_0",
                                D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &vsCode, &messages);
        if (FAILED(hr) || !vsCode) { error = "编译精灵顶点着色器失败"; return false; }
        messages.Reset();
        hr = D3DCompile(kSource, std::strlen(kSource), "bplayer_sprite", nullptr, nullptr, "PSMain", "ps_4_0",
                        D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &psCode, &messages);
        if (FAILED(hr) || !psCode) { error = "编译精灵像素着色器失败"; return false; }
        hr = d3d_->CreateVertexShader(vsCode->GetBufferPointer(), vsCode->GetBufferSize(), nullptr, &spriteVs_);
        if (FAILED(hr)) { error = "CreateVertexShader(精灵) 失败"; return false; }
        hr = d3d_->CreatePixelShader(psCode->GetBufferPointer(), psCode->GetBufferSize(), nullptr, &spritePs_);
        if (FAILED(hr)) { error = "CreatePixelShader(精灵) 失败"; return false; }
        const D3D11_INPUT_ELEMENT_DESC elements[] = {
            {"POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0},
            {"TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 8, D3D11_INPUT_PER_VERTEX_DATA, 0},
            {"TEXCOORD", 1, DXGI_FORMAT_R32_FLOAT, 0, 16, D3D11_INPUT_PER_VERTEX_DATA, 0},
        };
        hr = d3d_->CreateInputLayout(elements, ARRAYSIZE(elements), vsCode->GetBufferPointer(),
                                     vsCode->GetBufferSize(), &spriteLayout_);
        if (FAILED(hr)) { error = "CreateInputLayout(精灵) 失败"; return false; }
        D3D11_BLEND_DESC bd{};
        bd.RenderTarget[0].BlendEnable = TRUE;
        bd.RenderTarget[0].SrcBlend = D3D11_BLEND_ONE;
        bd.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
        bd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        bd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
        bd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
        bd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        hr = d3d_->CreateBlendState(&bd, &spriteBlend_);
        if (FAILED(hr)) { error = "CreateBlendState(精灵) 失败"; return false; }
        D3D11_SAMPLER_DESC sd{};
        sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sd.MaxAnisotropy = 1;
        sd.ComparisonFunc = D3D11_COMPARISON_NEVER;
        sd.MinLOD = 0.0f;
        sd.MaxLOD = 0.0f;
        hr = d3d_->CreateSamplerState(&sd, &spriteSampler_);
        if (FAILED(hr)) { error = "CreateSamplerState(精灵) 失败"; return false; }
        D3D11_RASTERIZER_DESC rd{};
        rd.FillMode = D3D11_FILL_SOLID;
        rd.CullMode = D3D11_CULL_NONE;
        rd.DepthClipEnable = TRUE;
        hr = d3d_->CreateRasterizerState(&rd, &spriteRaster_);
        if (FAILED(hr)) { error = "CreateRasterizerState(精灵) 失败"; return false; }
        if (!ensureQuadCapacity(4096)) { error = "CreateBuffer(精灵顶点) 失败"; return false; }
        quadVertices_.reserve(4096 * 6);
        spriteViews_.reserve(256);
        return true;
    }

    bool ensureQuadCapacity(uint32_t quads) {
        if (quadVb_ && quadCapacity_ >= quads) return true;
        uint32_t cap = 4096;
        while (cap < quads) cap *= 2;
        D3D11_BUFFER_DESC bd{};
        bd.ByteWidth = cap * 6 * sizeof(SpriteVertex);
        bd.Usage = D3D11_USAGE_DYNAMIC;
        bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
        bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        ComPtr<ID3D11Buffer> buffer;
        if (FAILED(d3d_->CreateBuffer(&bd, nullptr, &buffer)) || !buffer) return false;
        quadVb_ = buffer;
        quadCapacity_ = cap;
        return true;
    }

    static LRESULT CALLBACK cpuLayerProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_NCHITTEST) return HTTRANSPARENT;
        if (msg == WM_ERASEBKGND) return 1;
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    // 非 owner 的兄弟窗只能靠 Z 序贴着宿主：检查它是否紧挨在 hostRoot 之上（GW_HWNDNEXT 是下面一个窗口）。
    static bool cpuLayerAboveHost(HWND layer, HWND hostRoot) {
        return layer && hostRoot && GetWindow(layer, GW_HWNDNEXT) == hostRoot;
    }

    // SetWindowPos 的 hWndInsertAfter 是「排在谁后面（更低）」；要位于 hostRoot 正上方，就插到当前紧邻 hostRoot 上方
    // 的那个普通窗口后面。宿主已是普通窗口带顶端时（上方只剩 topmost 带）改用 HWND_TOP——非 topmost 窗放普通带顶端，
    // 仍低于 topmost 带；绝不能把 topmost 句柄传给 hWndInsertAfter，否则自己也会被系统提升为 topmost。
    static void placeCpuLayerAboveHost(HWND layer, HWND hostRoot, bool show) {
        if (!layer || !hostRoot || !IsWindow(layer) || !IsWindow(hostRoot)) return;
        HWND above = GetWindow(hostRoot, GW_HWNDPREV);
        if (above && (GetWindowLongPtrW(above, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) above = nullptr;
        UINT flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
        if (show) flags |= SWP_SHOWWINDOW;
        SetWindowPos(layer, above ? above : HWND_TOP, 0, 0, 0, 0, flags);
    }

    void runCpuPresenter() {
        // 异步提交线程只需比普通线程早一点被调度；HIGHEST 会让它在每次 ULW 回来时压住同进程 WebView 输入线程。
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        // 分层窗必须由实际调用 UpdateLayeredWindow 的线程创建；跨线程提交在 resize 等同步消息上会与渲染线程互等。
        // 不能给跨线程窗口设 owner，也不能做桌面级 TOPMOST：前者会 attached input queue，关窗/激活时与 Bplayer 主线程互等；
        // 后者在其他应用前置时仍悬在最上层。这里建普通非激活工具窗，由 placeCpuLayerAboveHost 在每次呈现/看守时
        // 把它排到宿主(Bplayer 主窗)的正上方——mpv 视频子窗在其下，而任何盖住 Bplayer 的普通窗口也在它之上。
        HWND layer = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                                     L"BplayerDanmakuCpuLayer", L"", WS_POPUP, 0, 0, 1, 1, nullptr, nullptr,
                                     GetModuleHandleW(nullptr), nullptr);
        bool shown = false;
        std::unique_lock<std::mutex> lk(cpuMu_);
        layerHwnd_ = layer;
        cpuWindowOk_ = layer != nullptr;
        cpuReady_ = true;
        cpuCv_.notify_all();
        for (;;) {
            // 暂停/空闲时没有新帧可等；用短超时仍持续看守宿主：最小化/关闭就隐藏，主窗重新激活则把冻结画面连同
            // 覆盖层一起提回主窗正上方（无 owner 关系时 Windows 只会把主窗提到普通窗口带顶端）。
            cpuCv_.wait_for(lk, std::chrono::milliseconds(40), [&] { return cpuStop_ || cpuJobReady_; });
            if (!cpuJobReady_) {
                if (shown) {
                    const bool hostAlive = cpuOwnerRoot_ && IsWindow(cpuOwnerRoot_) &&
                                           IsWindowVisible(cpuOwnerRoot_) && !IsIconic(cpuOwnerRoot_);
                    if (!hostAlive && layerHwnd_) { ShowWindow(layerHwnd_, SW_HIDE); shown = false; }
                    else if (hostAlive && layerHwnd_ && !cpuLayerAboveHost(layerHwnd_, cpuOwnerRoot_)) {
                        placeCpuLayerAboveHost(layerHwnd_, cpuOwnerRoot_, false);
                    }
                }
                if (cpuStop_) break;
                continue;
            }
            CpuPresentJob job = cpuJob_;
            cpuJobReady_ = false;
            lk.unlock();
            // 宿主最小化/隐藏/销毁时隐藏覆盖层，避免留下没有播放器的桌面孤儿弹幕。
            const bool hostPresent = cpuOwnerRoot_ && IsWindow(cpuOwnerRoot_) &&
                                     IsWindowVisible(cpuOwnerRoot_) && !IsIconic(cpuOwnerRoot_);
            if (!hostPresent) {
                if (shown && layerHwnd_) { ShowWindow(layerHwnd_, SW_HIDE); shown = false; }
                lk.lock();
                cpuDoneMs_ = 0.0;
                cpuDoneHr_ = S_OK;
                cpuDoneId_ = job.id;
                cpuCv_.notify_all();
                continue;
            }
            if (layerHwnd_ && (!shown || !cpuLayerAboveHost(layerHwnd_, cpuOwnerRoot_))) {
                // Bplayer 被激活后 Windows 只把主窗提到普通窗口带顶端；没有 owner 关系，需要在下一帧把它重新排到主窗正上方。
                placeCpuLayerAboveHost(layerHwnd_, cpuOwnerRoot_, true);
                shown = true;
            }
            SIZE sz{job.width, job.height};
            POINT src{0, 0};
            BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
            const double start = qpcSeconds();
            const BOOL ok = layerHwnd_ ? UpdateLayeredWindow(layerHwnd_, screenDc_, &job.dst, &sz, job.dc, &src, 0, &blend, ULW_ALPHA) : FALSE;
            const HRESULT hr = ok ? S_OK : HRESULT_FROM_WIN32(GetLastError() ? GetLastError() : ERROR_GEN_FAILURE);
            lk.lock();
            cpuDoneMs_ = (qpcSeconds() - start) * 1000.0;
            cpuDoneHr_ = hr;
            cpuDoneId_ = job.id;
            cpuCv_.notify_all();
        }
        HWND own = layerHwnd_;
        layerHwnd_ = nullptr;
        lk.unlock();
        if (own) DestroyWindow(own);
    }

    bool initCpuGraphics(std::string& error) {
        trace("cpu init start");
        HRESULT hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                         reinterpret_cast<IUnknown**>(dwrite_.GetAddressOf()));
        if (FAILED(hr) || !dwrite_) { error = "DWriteCreateFactory(CPU) 失败"; return false; }
        if (!chooseFont()) { error = "找不到可用中文字体(CPU)"; return false; }
        try {
            if (!baker_.start(fontFamily_) || !ensureTextStyle(25.0f, true, 0.75f, false)) { error = "创建精灵编组(CPU)失败"; return false; }
        } catch (...) { error = "启动精灵编组线程(CPU)失败"; return false; }
        static const ATOM cls = [] {
            WNDCLASSEXW wc{};
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = &Renderer::cpuLayerProc;
            wc.hInstance = GetModuleHandleW(nullptr);
            wc.lpszClassName = L"BplayerDanmakuCpuLayer";
            return RegisterClassExW(&wc);
        }();
        if (!cls) { error = "RegisterClass(CPU 分层窗)失败"; return false; }
        HWND owner = GetAncestor(hwnd_, GA_ROOT);
        if (!owner) owner = hwnd_;
        cpuOwnerRoot_ = owner;
        cpuReady_ = false;
        cpuWindowOk_ = false;
        screenDc_ = GetDC(nullptr);
        memDc_ = screenDc_ ? CreateCompatibleDC(screenDc_) : nullptr;
        memDcB_ = screenDc_ ? CreateCompatibleDC(screenDc_) : nullptr;
        if (!screenDc_ || !memDc_ || !memDcB_) { error = "创建 CPU 分层窗绘制 DC 失败"; return false; }
        cpuStop_ = false;
        cpuDoneId_ = 0;
        cpuSubmittedId_ = 0;
        try { cpuPresenter_ = std::thread([this] { runCpuPresenter(); }); }
        catch (...) { error = "启动 CPU 合成提交线程失败"; return false; }
        {
            std::unique_lock<std::mutex> lk(cpuMu_);
            cpuCv_.wait(lk, [&] { return cpuReady_; });
            if (!cpuWindowOk_) { lk.unlock(); error = "CreateWindowEx(CPU 分层窗)失败"; return false; }
        }
        layouts_.reserve(kTextCacheCapacity + 1);
        cpuDirty_[0].reserve(192);
        cpuDirty_[1].reserve(192);
        trace("cpu init ok hwnd=%p layer=%p", hwnd_, layerHwnd_);
        graphicsReady_ = true;
        targetW_ = targetH_ = 0;
        surfaceClear_ = false;
        lastInitErrorHr_ = S_OK;
        return true;
    }

    bool initGraphics(std::string& error) {
        releaseGraphics();
        lastInitErrorHr_ = E_FAIL;
        wchar_t cpuFlag[8]{};
        DWORD cpuLen = GetEnvironmentVariableW(L"BPLAYER_NATIVE_DANMAKU_CPU_LAYER", cpuFlag, 8);
        cpuMode_ = !(cpuLen > 0 && cpuFlag[0] == L'0');
        if (cpuMode_) return initCpuGraphics(error);
        std::string discarded;
        auto fail = [&](const std::string& message, HRESULT hr) {
            error = message + " " + hexHr(hr);
            lastInitErrorHr_ = hr;
            releaseGraphics();
            return false;
        };

        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
        D3D_FEATURE_LEVEL fl = D3D_FEATURE_LEVEL_11_0;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels, 2,
                                       D3D11_SDK_VERSION, &d3d_, &fl, &d3dCtx_);
        if (FAILED(hr)) return fail("D3D11CreateDevice 失败", hr);
        hr = d3d_.As(&dxgiDevice_);
        if (FAILED(hr)) return fail("获取 IDXGIDevice 失败", hr);
        // 失焦时 WDDM 可能优先排前台应用；为只承担轻量透明合成的弹幕设备请求最高 GPU 线程优先级，不提升其他进程。
        gpuPriorityHr_ = dxgiDevice_->SetGPUThreadPriority(7);
        ComPtr<IDXGIAdapter> adapter;
        hr = dxgiDevice_->GetAdapter(&adapter);
        if (FAILED(hr) || !adapter) return fail("获取 DXGI 适配器失败", hr);
        hr = adapter->GetParent(IID_PPV_ARGS(&dxgiFactory_));
        if (FAILED(hr)) return fail("获取 IDXGIFactory2 失败", hr);
        if (!initSpritePipeline(error)) return fail(error, E_FAIL);

        hr = DCompositionCreateDevice(dxgiDevice_.Get(), IID_PPV_ARGS(&dcomp_));
        if (FAILED(hr)) return fail("DCompositionCreateDevice 失败", hr);
        // topmost=TRUE 是让 DComp 内容盖过 mpv 在同一 HWND 里的子渲染窗口的关键。
        hr = dcomp_->CreateTargetForHwnd(hwnd_, TRUE, &dcompTarget_);
        if (FAILED(hr)) return fail("CreateTargetForHwnd(topmost=TRUE) 失败", hr);
        hr = dcomp_->CreateVisual(&dcompVisual_);
        if (FAILED(hr)) return fail("CreateVisual 失败", hr);
        hr = dcompTarget_->SetRoot(dcompVisual_.Get());
        if (FAILED(hr)) return fail("SetRoot 失败", hr);
        hr = dcomp_->Commit();
        if (FAILED(hr)) return fail("DComp Commit 失败", hr);

        hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                 reinterpret_cast<IUnknown**>(dwrite_.GetAddressOf()));
        if (FAILED(hr)) return fail("DWriteCreateFactory 失败", hr);
        if (!chooseFont()) {
            error = "找不到可用的中文字体";
            lastInitErrorHr_ = E_FAIL;
            releaseGraphics();
            return false;
        }
        try {
            if (!baker_.start(fontFamily_) || !ensureTextStyle(25.0f, true, 0.75f, false)) {
                error = "创建 DirectWrite 文本格式/精灵缓存失败";
                lastInitErrorHr_ = E_FAIL;
                releaseGraphics();
                return false;
            }
        } catch (...) {
            error = "启动精灵编组线程失败";
            lastInitErrorHr_ = E_FAIL;
            releaseGraphics();
            return false;
        }
        layouts_.reserve(kTextCacheCapacity + 1);
        graphicsReady_ = true;
        targetW_ = targetH_ = 0;
        surfaceClear_ = false;
        lastInitErrorHr_ = S_OK;
        return true;
    }

    void releaseGraphics() {
        baker_.stop(); // 先停并 join 编组线程，之后才能释放它可能仍在引用的字体/缓存状态。
        if (cpuPresenter_.joinable()) {
            { std::lock_guard<std::mutex> lk(cpuMu_); cpuStop_ = true; }
            cpuCv_.notify_all();
            cpuPresenter_.join();
        }
        if (layerHwnd_) { DestroyWindow(layerHwnd_); layerHwnd_ = nullptr; }
        auto cleanupSlot = [](HDC& dc, HBITMAP& dib, HGDIOBJ& old) {
            if (dc) {
                if (dib && old) SelectObject(dc, old);
                DeleteDC(dc);
                dc = nullptr;
                old = nullptr;
            }
            if (dib) { DeleteObject(dib); dib = nullptr; }
        };
        cleanupSlot(memDc_, cpuDib_, oldBmp_);
        cleanupSlot(memDcB_, cpuDibB_, oldBmpB_);
        cpuBits_ = nullptr;
        cpuBitsB_ = nullptr;
        cpuDirty_[0].clear();
        cpuDirty_[1].clear();
        if (screenDc_) { ReleaseDC(nullptr, screenDc_); screenDc_ = nullptr; }
        resetFrameWait();
        if (d3dCtx_) {
            d3dCtx_->ClearState();
            d3dCtx_->Flush();
        }
        spriteRenderTarget_.Reset();
        spriteRaster_.Reset();
        spriteBlend_.Reset();
        spriteSampler_.Reset();
        spriteLayout_.Reset();
        spritePs_.Reset();
        spriteVs_.Reset();
        quadVb_.Reset();
        quadCapacity_ = 0;
        quadVertices_.clear();
        spriteViews_.clear();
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
        d2dCtx1_.Reset();
        d2dCtx_.Reset();
        d2dDevice_.Reset();
        d2dFactory_.Reset();
        dxgiFactory_.Reset();
        dxgiDevice_.Reset();
        d3dCtx_.Reset();
        d3d_.Reset();
        fontFamily_.clear();
        textFontSize_ = 0.0f;
        targetW_ = targetH_ = 0;
        graphicsReady_ = false;
        surfaceClear_ = false;
    }

    bool chooseFont() {
        // 与旧实现保持相同候选顺序，避免为了流畅度悄悄换字体。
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

    // 字形格式和描边参数一起决定 sprite 像素；任一项变化都要让旧位图/在途编组失效。
    bool ensureTextStyle(float fontSize, bool outlineEnabled, float outlineStrength, bool projection45) {
        fontSize = clampFloat(fontSize, 8.0f, 160.0f);
        outlineStrength = clampFloat(outlineStrength, 0.375f, 0.75f);
        const bool sameFormat = textFormat_ && std::fabs(fontSize - textFontSize_) < 0.01f;
        const bool sameOutline = outlineEnabled == textOutlineEnabled_ && projection45 == textProjection45_ &&
                                 std::fabs(outlineStrength - textOutlineStrength_) < 0.001f;
        if (sameFormat && sameOutline) return true;
        if (!sameFormat) {
            ComPtr<IDWriteTextFormat> fmt;
            HRESULT hr = dwrite_->CreateTextFormat(fontFamily_.c_str(), nullptr, DWRITE_FONT_WEIGHT_NORMAL,
                                                   DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                                   fontSize, L"zh-cn", &fmt);
            if (FAILED(hr) || !fmt) {
                trace("CreateTextFormat failed %s", hexHr(hr).c_str());
                return false;
            }
            fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
            fmt->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
            fmt->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
            textFormat_ = fmt;
            textFontSize_ = fontSize;
        }
        textOutlineEnabled_ = outlineEnabled;
        textOutlineStrength_ = outlineStrength;
        textProjection45_ = projection45;
        // 不能只清当前在屏字形：换描边后 getSprite 会创建同 key 的新 Pending 项；
        // pump 用 requestId 丢弃旧结果。未清掉的 Ready 条目还会继续画旧半径的位图。
        layouts_.clear();
        return true;
    }

    // 只查缓存/投递编组请求；未就绪的条目本轮跳过，绝不把 WIC 描边/轮廓计算放回出帧线程。
    const TextCacheEntry* getSprite(const std::wstring& text, uint32_t color) {
        ++layoutTick_;
        SpriteKey key{text, color & 0xFFFFFFu};
        auto hit = layouts_.find(key);
        if (hit != layouts_.end()) {
            hit->second.lastUse = layoutTick_;
            return hit->second.state == SpriteState::Ready ? &hit->second : nullptr;
        }
        if (layouts_.size() >= kTextCacheCapacity) {
            auto victim = layouts_.begin();
            for (auto it = layouts_.begin(); it != layouts_.end(); ++it) {
                if (it->second.lastUse < victim->second.lastUse) victim = it;
            }
            layouts_.erase(victim);
        }
        auto inserted = layouts_.emplace(key, TextCacheEntry{});
        TextCacheEntry& entry = inserted.first->second;
        entry.lastUse = layoutTick_;
        entry.requestId = ++spriteRequestSeq_;
        // 外描边向外膨胀半径（物理像素）：基准 max(2, 物理字号×0.10)，25px 基准为 2.5px，并随 DPR/字号放大。
        // 界面显示 50%..100%，但传给原生的是物理倍率0.375..0.75；界面100%对应这里的0.75，即旧版最大描边（25px@DPR1有效1.875px）。
        // 强度只缩放半径；旧的固定彩色笔画 3×3 近似已淘汰。关闭传 0，让 bake 完全不生成外环。
        const float baseOutline = std::max(2.0f, textFontSize_ * 0.10f);
        entry.outlineWidth = (!textProjection45_ && textOutlineEnabled_)
            ? std::min(24.0f, baseOutline * textOutlineStrength_)
            : 0.0f;
        if (!baker_.request(entry.requestId, key, textFontSize_, entry.outlineWidth, textProjection45_)) {
            entry.state = SpriteState::Failed;
            ++layoutFailures_;
        }
        return nullptr;
    }

    // 只把后台已算好的像素上传为纹理；上传耗时计入 draw_cpu_ms，不用统计口径掩盖渲染线程成本。
    uint32_t pumpSpriteResults() {
        uint32_t uploaded = 0;
        std::vector<BakedSprite> ready;
        baker_.take(ready);
        for (BakedSprite& r : ready) {
            auto it = layouts_.find(r.key);
            if (it == layouts_.end()) continue; // 已被淘汰或整批清空，结果丢弃。
            TextCacheEntry& entry = it->second;
            if (entry.state != SpriteState::Pending || entry.requestId != r.requestId) continue;
            if (!r.ok || !r.width || !r.height || r.pixels.size() < static_cast<size_t>(r.stride) * r.height) {
                entry.state = SpriteState::Failed;
                ++layoutFailures_;
                continue;
            }
            D3D11_TEXTURE2D_DESC td{};
            td.Width = r.width;
            td.Height = r.height;
            td.MipLevels = 1;
            td.ArraySize = 1;
            td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            td.SampleDesc.Count = 1;
            td.Usage = D3D11_USAGE_DEFAULT;
            td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
            D3D11_SUBRESOURCE_DATA init{};
            init.pSysMem = r.pixels.data();
            init.SysMemPitch = r.stride;
            ComPtr<ID3D11Texture2D> texture;
            HRESULT hr = d3d_->CreateTexture2D(&td, &init, &texture);
            if (SUCCEEDED(hr) && texture) hr = d3d_->CreateShaderResourceView(texture.Get(), nullptr, &entry.view);
            if (FAILED(hr) || !texture || !entry.view) {
                entry.state = SpriteState::Failed;
                ++layoutFailures_;
                continue;
            }
            entry.texture = texture;
            entry.width = r.textWidth;
            entry.height = r.textHeight;
            entry.padding = r.padding;
            entry.bitmapW = r.width;
            entry.bitmapH = r.height;
            entry.state = SpriteState::Ready;
            ++uploaded;
        }
        return uploaded;
    }

    uint32_t pumpCpuSprites() {
        uint32_t uploaded = 0;
        std::vector<BakedSprite> ready;
        baker_.take(ready);
        for (BakedSprite& r : ready) {
            auto it = layouts_.find(r.key);
            if (it == layouts_.end()) continue;
            TextCacheEntry& entry = it->second;
            if (entry.state != SpriteState::Pending || entry.requestId != r.requestId) continue;
            if (!r.ok || !r.width || !r.height || r.pixels.size() < static_cast<size_t>(r.stride) * r.height) {
                entry.state = SpriteState::Failed;
                ++layoutFailures_;
                continue;
            }
            entry.pixels = std::move(r.pixels);
            entry.pixelStride = r.stride;
            entry.width = r.textWidth;
            entry.height = r.textHeight;
            entry.padding = r.padding;
            entry.bitmapW = r.width;
            entry.bitmapH = r.height;
            entry.state = SpriteState::Ready;
            ++uploaded;
        }
        return uploaded;
    }

    // 暂停时也能判断“这一帧是否有字形还在后台编组”。只在离屏/暂停重绘路径调用，不在 165Hz 热路径扫描。
    bool hasPendingSprites() const {
        for (const auto& item : layouts_) {
            if (item.second.state == SpriteState::Pending) return true;
        }
        return false;
    }

    bool ensureCpuTarget(int width, int height) {
        if (cpuDib_ && cpuDibB_ && cpuBits_ && cpuBitsB_ && targetW_ == width && targetH_ == height) return true;
        if (!screenDc_ || !memDc_ || !memDcB_) return false;
        { std::unique_lock<std::mutex> lk(cpuMu_); cpuCv_.wait(lk, [&] { return cpuDoneId_ >= cpuSubmittedId_; }); }
        BITMAPINFO bi{};
        bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bi.bmiHeader.biWidth = width;
        bi.bmiHeader.biHeight = -height;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        bool allOk = true;
        for (int slot = 0; slot < 2; ++slot) {
            void* bits = nullptr;
            HBITMAP nb = CreateDIBSection(screenDc_, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
            if (!nb || !bits) { if (nb) DeleteObject(nb); allOk = false; break; }
            HDC dc = slot == 0 ? memDc_ : memDcB_;
            HBITMAP& cur = slot == 0 ? cpuDib_ : cpuDibB_;
            HGDIOBJ& old = slot == 0 ? oldBmp_ : oldBmpB_;
            uint32_t*& out = slot == 0 ? cpuBits_ : cpuBitsB_;
            HGDIOBJ prev = SelectObject(dc, nb);
            if (!prev || prev == HGDI_ERROR) { DeleteObject(nb); allOk = false; break; }
            if (!old) old = prev;
            if (prev != old && prev != HGDI_ERROR) DeleteObject(prev);
            cur = nb;
            out = static_cast<uint32_t*>(bits);
            std::memset(out, 0, static_cast<size_t>(width) * static_cast<size_t>(height) * sizeof(uint32_t));
        }
        if (!allOk) return false;
        cpuDirty_[0].clear();
        cpuDirty_[1].clear();
        targetW_ = width;
        targetH_ = height;
        surfaceClear_ = false;
        trace("cpu target %dx%d bits=%p/%p layer=%p", width, height, cpuBits_, cpuBitsB_, layerHwnd_);
        lastGraphicsHr_ = S_OK;
        return true;
    }

    void resetFrameWait() {
        if (frameWait_) {
            CloseHandle(frameWait_);
            frameWait_ = nullptr;
        }
    }

    void waitForFrameSlot() {
        lastFrameWaitMs_ = 0.0;
        if (!frameWait_ && !cpuMode_) return;
        const double start = qpcSeconds();
        // 直接跟系统合成器节拍，不依赖后台窗口被降频后的交换链信号。
        using WaitClockFn = DWORD(WINAPI*)(UINT, const HANDLE*, DWORD);
        static WaitClockFn waitClock = [] {
            HMODULE dcomp = GetModuleHandleW(L"dcomp.dll");
            return dcomp ? reinterpret_cast<WaitClockFn>(GetProcAddress(dcomp, "DCompositionWaitForCompositorClock")) : nullptr;
        }();
        if (waitClock) waitClock(0, nullptr, 100);
        else if (frameWait_) WaitForSingleObjectEx(frameWait_, 100, FALSE);
        else waitFrameTimer(1.0 / 165.0);
        lastFrameWaitMs_ = (qpcSeconds() - start) * 1000.0;
    }

    bool ensureTarget(int width, int height) {
        if (!graphicsReady_ || width <= 0 || height <= 0) return false;
        if (cpuMode_) return ensureCpuTarget(width, height);
        if (spriteRenderTarget_ && swap_ && targetW_ == width && targetH_ == height) return true;
        auto resetTarget = [&] {
            resetFrameWait();
            if (d3dCtx_) d3dCtx_->OMSetRenderTargets(0, nullptr, nullptr);
            spriteRenderTarget_.Reset();
            backbuffer_.Reset();
            swap_.Reset();
            targetW_ = targetH_ = 0;
            surfaceClear_ = false;
        };
        resetTarget();
        DXGI_SWAP_CHAIN_DESC1 scd{};
        scd.Width = static_cast<UINT>(width);
        scd.Height = static_cast<UINT>(height);
        scd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        scd.SampleDesc.Count = 1;
        scd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        scd.BufferCount = 4;
        scd.Scaling = DXGI_SCALING_STRETCH;
        scd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        scd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
        scd.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
        HRESULT hr = dxgiFactory_->CreateSwapChainForComposition(d3d_.Get(), &scd, nullptr, &swap_);
        if (FAILED(hr) || !swap_) {
            lastGraphicsHr_ = FAILED(hr) ? hr : E_FAIL;
            trace("CreateSwapChainForComposition(%dx%d) failed %s", width, height, hexHr(lastGraphicsHr_).c_str());
            resetTarget();
            return false;
        }
        ComPtr<IDXGISwapChain2> swap2;
        hr = swap_.As(&swap2);
        if (FAILED(hr) || !swap2) {
            lastGraphicsHr_ = FAILED(hr) ? hr : E_FAIL;
            resetTarget();
            return false;
        }
        // 带 waitable 标志的交换链按自身延迟放行：最多 3 帧在途、4 个缓冲给 DWM 留周转余量。
        // 延迟 1/2 实测后台/焦点切换会周期性少一帧；不能改回设备级 1 或固定 60Hz 软件节拍。
        hr = swap2->SetMaximumFrameLatency(3);
        if (FAILED(hr)) {
            lastGraphicsHr_ = hr;
            resetTarget();
            return false;
        }
        frameWait_ = swap2->GetFrameLatencyWaitableObject();
        if (!frameWait_) {
            lastGraphicsHr_ = E_FAIL;
            resetTarget();
            return false;
        }
        hr = swap_->GetBuffer(0, IID_PPV_ARGS(&backbuffer_));
        if (FAILED(hr) || !backbuffer_) {
            lastGraphicsHr_ = FAILED(hr) ? hr : E_FAIL;
            resetTarget();
            return false;
        }
        hr = d3d_->CreateRenderTargetView(backbuffer_.Get(), nullptr, &spriteRenderTarget_);
        if (FAILED(hr) || !spriteRenderTarget_) {
            lastGraphicsHr_ = FAILED(hr) ? hr : E_FAIL;
            resetTarget();
            return false;
        }
        hr = dcompVisual_->SetContent(swap_.Get());
        if (FAILED(hr)) {
            lastGraphicsHr_ = hr;
            resetTarget();
            return false;
        }
        hr = dcomp_->Commit();
        if (FAILED(hr)) {
            lastGraphicsHr_ = hr;
            resetTarget();
            return false;
        }
        targetW_ = width;
        targetH_ = height;
        surfaceClear_ = false; // 新交换链缓冲必须由一次 Clear+Present 成为透明
        lastGraphicsHr_ = S_OK;
        return true;
    }

    void publishSubmitStats(const TracedFrame& tf) {
        trace_.record(tf);
        std::lock_guard<std::mutex> lk(shared_->mu);
        Health& h = shared_->health;
        ++h.frames;
        if (tf.active > 0) ++h.framesWithContent;
        h.lastActive = tf.active;
        if (tf.intervalValid && tf.presentHr >= 0 && tf.presentHr != DXGI_STATUS_OCCLUDED) {
            h.intervals[h.intervalNext] = tf.intervalMs;
            h.intervalNext = (h.intervalNext + 1) % h.intervals.size();
            if (h.intervalCount < h.intervals.size()) ++h.intervalCount;
        }
        h.lastHr = static_cast<int32_t>(tf.presentHr);
        if (FAILED(tf.presentHr)) ++h.presentFailures;
        h.deviceRebuilds = deviceRebuilds_;
    }

    SubmitResult drawAndPresentCpu(const Snapshot* snapshot,
                                   const std::vector<const bplayer::PlannedComment*>* active,
                                   double mediaSeconds, bool playing, int width, int height, double frameStart) {
        SubmitResult result;
        const bool hasContent = snapshot && active && !active->empty();
        TracedFrame tf;
        tf.qpcSeconds = frameStart;
        tf.mediaMs = mediaSeconds * 1000.0;
        tf.generation = (snapshot && snapshot->timeline) ? snapshot->timeline->generation() : 0;
        tf.active = hasContent ? static_cast<uint32_t>(active->size()) : 0;
        tf.viewportW = static_cast<float>(snapshot ? snapshot->width : width);
        tf.viewportH = static_cast<float>(snapshot ? snapshot->height : height);
        tf.deviceRebuilds = deviceRebuilds_;
        tf.playing = playing;
        tf.discontinuity = pendingDiscontinuity_;
        tf.frame = ++submittedFrames_;
        tf.frameWaitMs = lastFrameWaitMs_;
        tf.renderQos = qosMode_ * 10 + (cpuBoosted_ ? 1 : 0);
        if (hasIntervalStart_) {
            tf.intervalValid = true;
            tf.intervalMs = (frameStart - lastSubmitStart_) * 1000.0;
        }
        hasIntervalStart_ = true;
        lastSubmitStart_ = frameStart;
        const double drawStart = qpcSeconds();
        tf.uploadedSprites = pumpCpuSprites();
        tf.pumpMs = (qpcSeconds() - drawStart) * 1000.0;
        const uint64_t jobId = ++cpuSubmittedId_;
        const int slot = static_cast<int>((jobId - 1u) & 1u);
        uint32_t* const frameBits = slot == 0 ? cpuBits_ : cpuBitsB_;
        HDC const frameDc = slot == 0 ? memDc_ : memDcB_;
        const double paintStart = qpcSeconds();
        // 只擦这块 DIB 上一次画过的 sprite 矩形，不能整屏 memset：4K 窗口每帧清 33 MB、165 Hz 就是 5.5 GB/s
        // 的纯写带宽，和 WebView/输入线程抢内存控制器。两块 DIB 奇偶交替，各自的脏矩形也只属于自己。
        std::vector<RECT>& dirty = cpuDirty_[slot];
        for (const RECT& rc : dirty) {
            const int x0 = std::max(0, static_cast<int>(rc.left));
            const int y0 = std::max(0, static_cast<int>(rc.top));
            const int x1 = std::min(width, static_cast<int>(rc.right));
            const int y1 = std::min(height, static_cast<int>(rc.bottom));
            const size_t bytes = static_cast<size_t>(std::max(0, x1 - x0)) * sizeof(uint32_t);
            if (bytes == 0) continue;
            for (int row = y0; row < y1; ++row) {
                std::memset(frameBits + static_cast<size_t>(row) * static_cast<size_t>(width) + x0, 0, bytes);
            }
        }
        dirty.clear();
        if (hasContent && snapshot) {
            const int opacity = std::max(0, std::min(255, static_cast<int>(std::lround(clampFloat(snapshot->style.opacity, 0.0f, 1.0f) * 255.0f))));
            for (const bplayer::PlannedComment* p : *active) {
                if (!p) continue;
                const TextCacheEntry* text = getSprite(p->text, p->color);
                if (!text || text->state != SpriteState::Ready || text->pixels.empty()) continue;
                const float x = p->xAt(mediaSeconds);
                const int ix = static_cast<int>(std::lround(x - static_cast<float>(text->padding)));
                const int iy = static_cast<int>(std::lround(p->centerYPx - text->height * 0.5f - static_cast<float>(text->padding)));
                const int sx0 = std::max(0, -ix), sy0 = std::max(0, -iy);
                const int dx0 = std::max(0, ix), dy0 = std::max(0, iy);
                const int copyW = std::min(static_cast<int>(text->bitmapW) - sx0, width - dx0);
                const int copyH = std::min(static_cast<int>(text->bitmapH) - sy0, height - dy0);
                if (copyW > 0 && copyH > 0 && text->pixelStride >= text->bitmapW * 4) {
                    dirty.push_back(RECT{dx0, dy0, dx0 + copyW, dy0 + copyH});
                    for (int row = 0; row < copyH; ++row) {
                        uint32_t* dst = frameBits + static_cast<size_t>(dy0 + row) * static_cast<size_t>(width) + dx0;
                        const uint32_t* src = reinterpret_cast<const uint32_t*>(text->pixels.data() + static_cast<size_t>(sy0 + row) * text->pixelStride) + sx0;
                        for (int col = 0; col < copyW; ++col, ++dst, ++src) {
                            uint32_t v = *src;
                            if (!v) continue;
                            unsigned a = v >> 24;
                            if (opacity != 255) {
                                a = (a * static_cast<unsigned>(opacity) + 127u) / 255u;
                                if (!a) continue;
                                const unsigned r = ((v >> 16 & 0xFFu) * static_cast<unsigned>(opacity) + 127u) / 255u;
                                const unsigned g = ((v >> 8 & 0xFFu) * static_cast<unsigned>(opacity) + 127u) / 255u;
                                const unsigned b = ((v & 0xFFu) * static_cast<unsigned>(opacity) + 127u) / 255u;
                                v = (a << 24) | (r << 16) | (g << 8) | b;
                            }
                            if (a == 255) { *dst = v; continue; }
                            const uint32_t d = *dst;
                            const unsigned ia = 255u - a;
                            const unsigned da = d >> 24;
                            const unsigned outA = std::min(255u, a + (((da * ia + 127u) / 255u)));
                            const unsigned r = std::min(255u, (v >> 16 & 0xFFu) + (((d >> 16 & 0xFFu) * ia + 127u) / 255u));
                            const unsigned g = std::min(255u, (v >> 8 & 0xFFu) + (((d >> 8 & 0xFFu) * ia + 127u) / 255u));
                            const unsigned b = std::min(255u, (v & 0xFFu) + (((d & 0xFFu) * ia + 127u) / 255u));
                            *dst = (outA << 24) | (r << 16) | (g << 8) | b;
                        }
                    }
                }
                if (!tf.hasFirst && p->mode == 0) {
                    tf.hasFirst = true;
                    tf.firstSource = p->sourceIndex;
                    tf.firstX = x;
                    tf.firstWidth = text->width;
                    tf.firstDurationMs = (p->endSeconds - p->startSeconds) * 1000.0;
                }
            }
        }
        const double paintEnd = qpcSeconds();
        tf.endDrawMs = (paintEnd - paintStart) * 1000.0;
        tf.drawCpuMs = (paintEnd - drawStart) * 1000.0;
        POINT dstPt{};
        ClientToScreen(hwnd_, &dstPt);
        CpuPresentJob job;
        job.id = jobId;
        job.dc = frameDc;
        job.width = width;
        job.height = height;
        job.dst = dstPt;
        {
            std::unique_lock<std::mutex> lk(cpuMu_);
            cpuCv_.wait(lk, [&] { return !cpuJobReady_; });
            cpuJob_ = job;
            cpuJobReady_ = true;
        }
        cpuCv_.notify_all();
        // 只回收上一帧的提交结果，当前帧此时已在另一个线程调用 UpdateLayeredWindow；两块 DIB 奇偶交替。
        if (cpuPendingValid_) {
            HRESULT prevHr = S_OK;
            double prevMs = 0.0;
            {
                std::unique_lock<std::mutex> lk(cpuMu_);
                cpuCv_.wait(lk, [&] { return cpuDoneId_ >= cpuPendingId_; });
                prevHr = cpuDoneHr_;
                prevMs = cpuDoneMs_;
            }
            TracedFrame prev = cpuPendingTf_;
            prev.presentCallMs = prevMs;
            prev.presentHr = prevHr;
            lastGraphicsHr_ = prevHr;
            publishSubmitStats(prev);
        }
        cpuPendingTf_ = tf;
        cpuPendingId_ = jobId;
        cpuPendingValid_ = true;
        result.hr = S_OK;
        result.kind = SubmitKind::Presented;
        occluded_ = false;
        pendingDiscontinuity_ = false;
        return result;
    }

    SubmitResult drawAndPresent(const Snapshot* snapshot,
                                const std::vector<const bplayer::PlannedComment*>* active,
                                double mediaSeconds, bool playing, int width, int height,
                                double frameStart) {
        if (cpuMode_) return drawAndPresentCpu(snapshot, active, mediaSeconds, playing, width, height, frameStart);
        SubmitResult result;
        const bool hasContent = snapshot && active && !active->empty();
        TracedFrame tf;
        tf.qpcSeconds = frameStart;
        tf.mediaMs = mediaSeconds * 1000.0;
        tf.generation = (snapshot && snapshot->timeline) ? snapshot->timeline->generation() : 0;
        tf.active = hasContent ? static_cast<uint32_t>(active->size()) : 0;
        // 记录实际参与 xAt 计算的快照视口；样式/缩放重建期间旧快照短暂仍在画，不能拿新目标尺寸误判速度。
        tf.viewportW = static_cast<float>(snapshot ? snapshot->width : width);
        tf.viewportH = static_cast<float>(snapshot ? snapshot->height : height);
        tf.deviceRebuilds = deviceRebuilds_;
        tf.playing = playing;
        tf.discontinuity = pendingDiscontinuity_;
        tf.frame = ++submittedFrames_;
        tf.frameWaitMs = lastFrameWaitMs_;
        tf.gpuPriorityHr = gpuPriorityHr_;
        tf.renderQos = qosMode_ * 10 + (cpuBoosted_ ? 1 : 0);
        if (hasIntervalStart_) {
            tf.intervalValid = true;
            tf.intervalMs = (frameStart - lastSubmitStart_) * 1000.0;
        }
        hasIntervalStart_ = true;
        lastSubmitStart_ = frameStart;

        const double drawStart = qpcSeconds();
        tf.uploadedSprites = pumpSpriteResults();
        tf.pumpMs = (qpcSeconds() - drawStart) * 1000.0;
        quadVertices_.clear();
        spriteViews_.clear();
        const float scaleX = 2.0f / static_cast<float>(width);
        const float scaleY = 2.0f / static_cast<float>(height);
        if (hasContent) {
            const float a = clampFloat(snapshot->style.opacity, 0.0f, 1.0f);
            for (const bplayer::PlannedComment* p : *active) {
                if (!p) continue;
                const TextCacheEntry* text = getSprite(p->text, p->color);
                if (!text || !text->view) continue; // 后台尚未编好/失败的项本轮不画，不在出帧线程重试或栅格化。
                const float x = p->xAt(mediaSeconds);
                const float y = p->centerYPx - text->height * 0.5f;
                // 以物理像素边界构造屏幕四边形，uv 线性采样承担亚像素平移；彩色轮廓已烘焙在预乘纹理中。
                const float left = x - static_cast<float>(text->padding);
                const float top = y - static_cast<float>(text->padding);
                const float right = left + static_cast<float>(text->bitmapW);
                const float bottom = top + static_cast<float>(text->bitmapH);
                const float l = left * scaleX - 1.0f, rr = right * scaleX - 1.0f;
                const float t = 1.0f - top * scaleY, bb = 1.0f - bottom * scaleY;
                quadVertices_.push_back({l, t, 0.0f, 0.0f, a});
                quadVertices_.push_back({rr, t, 1.0f, 0.0f, a});
                quadVertices_.push_back({l, bb, 0.0f, 1.0f, a});
                quadVertices_.push_back({l, bb, 0.0f, 1.0f, a});
                quadVertices_.push_back({rr, t, 1.0f, 0.0f, a});
                quadVertices_.push_back({rr, bb, 1.0f, 1.0f, a});
                spriteViews_.push_back(text->view.Get());
                if (!tf.hasFirst && p->mode == 0) {
                    tf.hasFirst = true;
                    tf.firstSource = p->sourceIndex;
                    tf.firstX = x;
                    tf.firstWidth = text->width;
                    tf.firstDurationMs = (p->endSeconds - p->startSeconds) * 1000.0;
                }
            }
        }
        const double paintStart = qpcSeconds();
        HRESULT paintHr = S_OK;
        if (!ensureQuadCapacity(static_cast<uint32_t>(quadVertices_.size() / 6))) paintHr = E_OUTOFMEMORY;
        if (SUCCEEDED(paintHr)) {
            const float clear[4] = {0.0f, 0.0f, 0.0f, 0.0f};
            d3dCtx_->ClearRenderTargetView(spriteRenderTarget_.Get(), clear);
            if (!quadVertices_.empty()) {
                D3D11_MAPPED_SUBRESOURCE mapped{};
                paintHr = d3dCtx_->Map(quadVb_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped);
                if (SUCCEEDED(paintHr)) {
                    std::memcpy(mapped.pData, quadVertices_.data(), quadVertices_.size() * sizeof(SpriteVertex));
                    d3dCtx_->Unmap(quadVb_.Get(), 0);
                    UINT stride = sizeof(SpriteVertex), offset = 0;
                    ID3D11Buffer* vb = quadVb_.Get();
                    d3dCtx_->IASetInputLayout(spriteLayout_.Get());
                    d3dCtx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
                    d3dCtx_->IASetVertexBuffers(0, 1, &vb, &stride, &offset);
                    d3dCtx_->VSSetShader(spriteVs_.Get(), nullptr, 0);
                    d3dCtx_->PSSetShader(spritePs_.Get(), nullptr, 0);
                    ID3D11SamplerState* sampler = spriteSampler_.Get();
                    d3dCtx_->PSSetSamplers(0, 1, &sampler);
                    d3dCtx_->RSSetState(spriteRaster_.Get());
                    const float blendFactor[4] = {0.0f, 0.0f, 0.0f, 0.0f};
                    d3dCtx_->OMSetBlendState(spriteBlend_.Get(), blendFactor, 0xFFFFFFFFu);
                    ID3D11RenderTargetView* rtv = spriteRenderTarget_.Get();
                    d3dCtx_->OMSetRenderTargets(1, &rtv, nullptr);
                    D3D11_VIEWPORT vp{};
                    vp.Width = static_cast<float>(width);
                    vp.Height = static_cast<float>(height);
                    vp.MaxDepth = 1.0f;
                    d3dCtx_->RSSetViewports(1, &vp);
                    for (size_t qi = 0; qi < spriteViews_.size(); ++qi) {
                        d3dCtx_->PSSetShaderResources(0, 1, &spriteViews_[qi]);
                        d3dCtx_->Draw(6, static_cast<UINT>(qi * 6));
                    }
                    ID3D11ShaderResourceView* none = nullptr;
                    d3dCtx_->PSSetShaderResources(0, 1, &none);
                }
            }
        }
        const double drawEnd = qpcSeconds();
        tf.endDrawMs = (drawEnd - paintStart) * 1000.0;
        tf.drawCpuMs = (drawEnd - drawStart) * 1000.0;
        if (FAILED(paintHr)) {
            tf.presentHr = paintHr;
            lastGraphicsHr_ = paintHr;
            publishSubmitStats(tf);
            result.hr = paintHr;
            result.kind = SubmitKind::Fatal;
            return result;
        }
        const double presentStart = qpcSeconds();
        HRESULT phr = swap_->Present(0, 0);
        tf.presentCallMs = (qpcSeconds() - presentStart) * 1000.0;
        tf.presentHr = phr;
        DXGI_FRAME_STATISTICS stats{};
        if (SUCCEEDED(swap_->GetFrameStatistics(&stats))) {
            tf.hasPresentStats = true;
            tf.presentCount = stats.PresentCount;
            tf.presentRefreshCount = stats.PresentRefreshCount;
        }
        lastGraphicsHr_ = phr;
        publishSubmitStats(tf);
        result.hr = phr;
        occluded_ = phr == DXGI_STATUS_OCCLUDED;
        if (phr == DXGI_STATUS_OCCLUDED) {
            result.kind = SubmitKind::Occluded;
            pendingDiscontinuity_ = false;
        } else if (FAILED(phr)) {
            if (bplayer::classifyHresult(phr) == bplayer::HResultKind::Recoverable) result.kind = SubmitKind::Fault;
            else result.kind = SubmitKind::Fatal;
        } else {
            result.kind = SubmitKind::Presented;
            pendingDiscontinuity_ = false;
        }
        return result;
    }

    SubmitResult drawEmpty(double mediaSeconds, bool playing, int width, int height, double frameStart) {
        return drawAndPresent(nullptr, nullptr, mediaSeconds, playing, width, height, frameStart);
    }

    bool ensureFrameTimer() {
        if (frameTimer_) return true;
        frameTimer_ = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
        if (!frameTimer_) frameTimer_ = CreateWaitableTimerExW(nullptr, nullptr, 0, TIMER_ALL_ACCESS);
        return frameTimer_ != nullptr;
    }

    void waitFrameTimer(double seconds) {
        if (!(seconds > 0.0)) return;
        if (!ensureFrameTimer()) {
            std::this_thread::sleep_for(std::chrono::duration<double>(seconds));
            return;
        }
        LARGE_INTEGER due{};
        long long ticks = static_cast<long long>(seconds * 10000000.0);
        if (ticks < 1) ticks = 1;
        due.QuadPart = -ticks;
        if (!SetWaitableTimer(frameTimer_, &due, 0, nullptr, nullptr, FALSE)) {
            std::this_thread::sleep_for(std::chrono::duration<double>(seconds));
            return;
        }
        WaitForSingleObject(frameTimer_, INFINITE);
    }

    void updateHealth(uint32_t status, HRESULT hr) {
        std::lock_guard<std::mutex> lk(shared_->mu);
        Health& h = shared_->health;
        h.status = status;
        h.lastHr = static_cast<int32_t>(hr);
        h.deviceRebuilds = deviceRebuilds_;
    }

    void beginRecovery(HRESULT hr) {
        lastInitErrorHr_ = hr;
        releaseGraphics();
        recovering_ = true;
        errorLatched_ = false;
        recoveryAttempt_ = 0;
        recoveryDue_ = qpcSeconds() + bplayer::recoveryBackoffMs(0) / 1000.0;
        updateHealth(1, hr);
    }

    void attemptRecovery() {
        std::string error;
        if (initGraphics(error)) {
            ++deviceRebuilds_;
            recovering_ = false;
            errorLatched_ = false;
            recoveryAttempt_ = 0;
            lastInitErrorHr_ = S_OK;
            updateHealth(0, S_OK);
            return;
        }
        HRESULT hr = FAILED(lastInitErrorHr_) ? lastInitErrorHr_ : E_FAIL;
        if (recoveryAttempt_ + 1 < bplayer::kMaxDeviceRebuildAttempts) {
            ++recoveryAttempt_;
            recovering_ = true;
            recoveryDue_ = qpcSeconds() + bplayer::recoveryBackoffMs(recoveryAttempt_) / 1000.0;
            updateHealth(1, hr);
        } else {
            recovering_ = false;
            errorLatched_ = true;
            updateHealth(2, hr);
        }
    }

    void latchFatal(HRESULT hr) {
        lastFatalHr_ = hr;
        errorLatched_ = true;
        recovering_ = false;
        updateHealth(2, hr);
    }

    HWND hwnd_ = nullptr;
    bool cpuMode_ = false;
    HWND layerHwnd_ = nullptr;
    HDC screenDc_ = nullptr;
    HDC memDc_ = nullptr;
    HBITMAP cpuDib_ = nullptr;
    HGDIOBJ oldBmp_ = nullptr;
    uint32_t* cpuBits_ = nullptr;
    HDC memDcB_ = nullptr;
    HBITMAP cpuDibB_ = nullptr;
    HGDIOBJ oldBmpB_ = nullptr;
    uint32_t* cpuBitsB_ = nullptr;
    std::vector<RECT> cpuDirty_[2]; // 两块 CPU DIB 各自上一帧实际画过的 sprite 矩形，仅渲染线程读写
    HWND cpuOwnerRoot_ = nullptr;
    bool cpuReady_ = false;
    bool cpuWindowOk_ = false;
    std::thread cpuPresenter_;
    std::mutex cpuMu_;
    std::condition_variable cpuCv_;
    bool cpuStop_ = false;
    bool cpuJobReady_ = false;
    CpuPresentJob cpuJob_;
    uint64_t cpuSubmittedId_ = 0;
    uint64_t cpuDoneId_ = 0;
    double cpuDoneMs_ = 0.0;
    HRESULT cpuDoneHr_ = S_OK;
    TracedFrame cpuPendingTf_;
    uint64_t cpuPendingId_ = 0;
    bool cpuPendingValid_ = false;
    std::shared_ptr<Shared> shared_;
    ComPtr<ID3D11Device> d3d_;
    ComPtr<ID3D11DeviceContext> d3dCtx_;
    ComPtr<IDXGIDevice> dxgiDevice_;
    ComPtr<IDXGIFactory2> dxgiFactory_;
    ComPtr<ID2D1Factory1> d2dFactory_;
    ComPtr<ID2D1Device> d2dDevice_;
    ComPtr<ID2D1DeviceContext> d2dCtx_;
    ComPtr<ID2D1DeviceContext1> d2dCtx1_;
    ComPtr<IDCompositionDevice> dcomp_;
    ComPtr<IDCompositionTarget> dcompTarget_;
    ComPtr<IDCompositionVisual> dcompVisual_;
    ComPtr<IDXGISwapChain1> swap_;
    ComPtr<ID3D11Texture2D> backbuffer_;
    ComPtr<ID3D11RenderTargetView> spriteRenderTarget_;
    ComPtr<ID3D11VertexShader> spriteVs_;
    ComPtr<ID3D11PixelShader> spritePs_;
    ComPtr<ID3D11InputLayout> spriteLayout_;
    ComPtr<ID3D11RasterizerState> spriteRaster_;
    ComPtr<ID3D11BlendState> spriteBlend_;
    ComPtr<ID3D11SamplerState> spriteSampler_;
    ComPtr<ID3D11Buffer> quadVb_;
    uint32_t quadCapacity_ = 0;
    std::vector<SpriteVertex> quadVertices_;
    std::vector<ID3D11ShaderResourceView*> spriteViews_;
    ComPtr<IDWriteFactory> dwrite_;
    SpriteBaker baker_;
    ComPtr<IDWriteTextFormat> textFormat_;
    ComPtr<ID2D1SolidColorBrush> fillBrush_;
    ComPtr<ID2D1SolidColorBrush> outlineBrush_;
    ComPtr<ID2D1StrokeStyle> strokeStyle_;
    std::wstring fontFamily_;
    float textFontSize_ = 0.0f;
    bool textOutlineEnabled_ = true;
    float textOutlineStrength_ = 0.75f;
    bool textProjection45_ = false;
    int targetW_ = 0;
    int targetH_ = 0;
    bool graphicsReady_ = false;
    bool surfaceClear_ = false;
    std::unordered_map<SpriteKey, TextCacheEntry, SpriteKeyHash> layouts_;
    uint64_t layoutTick_ = 0;
    uint64_t layoutFailures_ = 0;
    uint64_t spriteRequestSeq_ = 0;
    FrameTrace trace_;
    uint64_t submittedFrames_ = 0;
    bool hasIntervalStart_ = false;
    double lastSubmitStart_ = 0.0;
    HANDLE frameTimer_ = nullptr;
    HANDLE frameWait_ = nullptr;
    double lastFrameWaitMs_ = 0.0;
    uint32_t deviceRebuilds_ = 0;
    HRESULT gpuPriorityHr_ = E_NOTIMPL;
    int32_t qosMode_ = -1;
    bool cpuBoosted_ = false;
    HRESULT lastGraphicsHr_ = S_OK;
    HRESULT lastInitErrorHr_ = S_OK;
    bool recovering_ = false;
    bool errorLatched_ = false;
    unsigned recoveryAttempt_ = 0;
    double recoveryDue_ = 0.0;
    HRESULT lastFatalHr_ = E_FAIL;
    bool pendingDiscontinuity_ = false;
    bool occluded_ = false;
};

void Renderer::run(const std::shared_ptr<Shared>& shared) {
    shared_ = shared;
    RenderThreadQos qos;
    trace_.configureFromEnv();
    trace("run enter cpu=%d", cpuMode_ ? 1 : 0);
    updateHealth(0, S_OK);
    bplayer::PlaybackClock clock;
    std::vector<const bplayer::PlannedComment*> scratch;
    bool pausedNeedsDraw = true;
    std::shared_ptr<const Snapshot> lastAppliedSnapshot;
    uint64_t seenVisibility = 0;
    bool timerScheduled = false;
    double timerDue = 0.0;
    uint32_t timerLimit = 0;

    auto waitForChange = [&](const std::shared_ptr<const Snapshot>& snap, int timeoutMs) {
        std::unique_lock<std::mutex> lk(shared_->mu);
        auto pred = [&] {
            return shared_->stop || shared_->dirty || shared_->visibilityEpoch != seenVisibility ||
                   !shared_->samples.empty() || shared_->snapshot != snap;
        };
        if (timeoutMs < 0) shared_->cvRender.wait(lk, pred);
        else shared_->cvRender.wait_for(lk, std::chrono::milliseconds(timeoutMs), pred);
    };

    for (;;) {
        const double loopNow = qpcSeconds();

        // 设备恢复独立于队列/时间轴：只重建图形资源，不重建已排好的快照。
        if (recovering_) {
            if (loopNow < recoveryDue_) {
                std::unique_lock<std::mutex> lk(shared_->mu);
                shared_->cvRender.wait_for(lk, std::chrono::duration<double>(recoveryDue_ - loopNow),
                                           [&] { return shared_->stop; });
                continue;
            }
            attemptRecovery();
            continue;
        }
        if (errorLatched_) {
            std::unique_lock<std::mutex> lk(shared_->mu);
            if (!shared_->stop && !shared_->dirty) {
                shared_->cvRender.wait(lk, [&] { return shared_->stop || shared_->dirty; });
                continue;
            }
            if (shared_->stop) break;
            shared_->dirty = false;
            errorLatched_ = false;
            recovering_ = true;
            recoveryAttempt_ = 0;
            recoveryDue_ = qpcSeconds() + bplayer::recoveryBackoffMs(0) / 1000.0;
            updateHealth(1, lastFatalHr_);
            continue;
        }

        bool active = false, playing = false, dirtySignal = false, discontinuity = false;
        uint32_t limit = 0;
        int width = 0, height = 0;
        std::shared_ptr<const Snapshot> snapshot;
        {
            std::unique_lock<std::mutex> lk(shared_->mu);
            if (shared_->stop) break;
            const uint64_t vis = shared_->visibilityEpoch;
            active = shared_->active;
            playing = shared_->playing;
            limit = shared_->frameLimit;
            width = shared_->width;
            height = shared_->height;
            dirtySignal = shared_->dirty;
            shared_->dirty = false;
            if (vis != seenVisibility) {
                seenVisibility = vis;
                clock.reset();
                pausedNeedsDraw = true;
                lastAppliedSnapshot.reset();
                timerScheduled = false;
                discontinuity = false;
            }
            // 每轮排空有界样本队列；只在渲染线程调用 clock.update/read。
            while (!shared_->samples.empty()) {
                const SyncSample sample = shared_->samples.front();
                shared_->samples.pop_front();
                const bplayer::ClockUpdate u = clock.update(
                    bplayer::PlaybackSample{sample.positionSeconds, sample.observedSeconds,
                                            sample.rate, sample.playing, 0.0});
                if (u.discontinuity) discontinuity = true;
            }
            snapshot = shared_->snapshot;
        }
        if (discontinuity) pendingDiscontinuity_ = true;
        // CPU 路径用温和 QoS，避免压住同进程控件条；旧 GPU 回退仍用原来的高优先级 + 合成器 boost 实验参数。
        if (cpuMode_) qos.updateCpu(active && playing && !occluded_);
        else qos.update(active && playing && !occluded_);
        qosMode_ = qos.mode;
        cpuBoosted_ = qos.cpuBoosted;
        if (!active) {
            if (width > 0 && height > 0 && !surfaceClear_) {
                if (!ensureTarget(width, height)) {
                    HRESULT hr = lastGraphicsHr_;
                    if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
                    else latchFatal(hr == S_OK ? E_FAIL : hr);
                    continue;
                }
                clock.read(qpcSeconds());
                const SubmitResult r = drawEmpty(0.0, false, width, height, qpcSeconds());
                if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
                    if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
                    else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
                    continue;
                }
                surfaceClear_ = true;
            }
            timerScheduled = false;
            waitForChange(snapshot, -1);
            continue;
        }

        if (playing) {
            if (limit != 0 && timerScheduled && timerLimit == limit) {
                if (loopNow < timerDue) {
                    waitFrameTimer(timerDue - loopNow);
                    continue;
                }
            }
            if (limit == 0 || timerLimit != limit) timerScheduled = false;
        } else {
            timerScheduled = false;
        }

        if (!playing) {
            // 暂停：保留最后一次有效画面。只有真实暂停拖动/清队列/样式或尺寸变更加 dirty 才重绘冻结位置。
            if (snapshot != lastAppliedSnapshot) pausedNeedsDraw = true;
            if ((dirtySignal || pausedNeedsDraw || discontinuity) && width > 0 && height > 0) {
                pausedNeedsDraw = false;
                if (!ensureTarget(width, height)) {
                    HRESULT hr = lastGraphicsHr_;
                    if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
                    else latchFatal(hr == S_OK ? E_FAIL : hr);
                    continue;
                }
                const double now = qpcSeconds();
                const double media = clock.read(now);
                bool hasDrawable = snapshot && snapshot->timeline &&
                                   snapshot->style.opacity > 0.001f;
                if (hasDrawable && ensureTextStyle(snapshot->style.fontSize, snapshot->style.outlineEnabled,
                                                   snapshot->style.outlineStrength, snapshot->style.projection45)) {
                    snapshot->timeline->active(media, scratch);
                    hasDrawable = !scratch.empty();
                } else {
                    hasDrawable = false;
                }
                SubmitResult r;
                if (hasDrawable) {
                    r = drawAndPresent(snapshot.get(), &scratch, media, false, width, height, now);
                } else {
                    r = drawEmpty(media, false, width, height, now);
                }
                if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
                    if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
                    else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
                    continue;
                }
                surfaceClear_ = !hasDrawable;
                lastAppliedSnapshot = snapshot;
            }
            // 用户可在暂停时开/关描边、拖强度或改字号：ensureTextStyle 会清旧 sprite，当前帧只能画已就绪的。
            // 编组是异步的；若此时无限期等待输入，首批结果要等恢复播放才会上屏，画面会一直空白/缺字。
            // 仅在有 Pending 字形时短轮询，直到所有结果落成 Ready/Failed；没有待烘焙项仍无限期等待，不做空转。
            if (hasPendingSprites()) {
                pausedNeedsDraw = true;
                waitForChange(snapshot, 4);
            } else {
                waitForChange(snapshot, -1);
            }
            continue;
        }

        if (!clock.hasSample()) {
            waitForChange(snapshot, -1);
            continue;
        }
        if (width <= 0 || height <= 0) {
            waitForChange(snapshot, -1);
            continue;
        }
        // 默认与限帧路径都先等交换链释放上一帧，再取当前媒体时间并绘制；Present 只负责入队上屏。
        waitForFrameSlot();
        const double now = qpcSeconds();
        const double media = clock.read(now);
        if (!snapshot) {
            if (!surfaceClear_) {
                if (!ensureTarget(width, height)) {
                    HRESULT hr = lastGraphicsHr_;
                    if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
                    else latchFatal(hr == S_OK ? E_FAIL : hr);
                    continue;
                }
                const SubmitResult r = drawEmpty(media, true, width, height, now);
                if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
                    if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
                    else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
                    continue;
                }
                surfaceClear_ = true;
            }
            waitForChange(snapshot, 4);
            continue;
        }
        const bool invisible = snapshot->style.opacity <= 0.001f || snapshot->timeline->items().empty();
        if (invisible) {
            if (!surfaceClear_) {
                if (!ensureTarget(width, height)) {
                    HRESULT hr = lastGraphicsHr_;
                    if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
                    else latchFatal(hr == S_OK ? E_FAIL : hr);
                    continue;
                }
                const SubmitResult r = drawEmpty(media, true, width, height, now);
                if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
                    if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
                    else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
                    continue;
                }
                surfaceClear_ = true;
            }
            waitForChange(snapshot, static_cast<int>(kIdlePollSeconds * 1000.0));
            continue;
        }
        snapshot->timeline->active(media, scratch);
        if (scratch.empty()) {
            if (!surfaceClear_) {
                if (!ensureTarget(width, height)) {
                    HRESULT hr = lastGraphicsHr_;
                    if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
                    else latchFatal(hr == S_OK ? E_FAIL : hr);
                    continue;
                }
                const SubmitResult r = drawEmpty(media, true, width, height, now);
                if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
                    if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
                    else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
                    continue;
                }
                surfaceClear_ = true;
            }
            waitForChange(snapshot, static_cast<int>(kIdlePollSeconds * 1000.0));
            continue;
        }
        if (!ensureTarget(width, height)) {
            HRESULT hr = lastGraphicsHr_;
            if (bplayer::classifyHresult(hr) == bplayer::HResultKind::Recoverable) beginRecovery(hr);
            else latchFatal(hr == S_OK ? E_FAIL : hr);
            continue;
        }
        if (!ensureTextStyle(snapshot->style.fontSize, snapshot->style.outlineEnabled,
                             snapshot->style.outlineStrength, snapshot->style.projection45)) {
            waitForChange(snapshot, 10);
            continue;
        }
        const double frameStart = qpcSeconds();
        const SubmitResult r = drawAndPresent(snapshot.get(), &scratch, media, true, width, height, frameStart);
        if (r.kind == SubmitKind::Fault || r.kind == SubmitKind::Fatal) {
            if (r.kind == SubmitKind::Fault) beginRecovery(r.hr);
            else { lastFatalHr_ = r.hr; latchFatal(r.hr); }
            continue;
        }
        surfaceClear_ = false;
        lastAppliedSnapshot = snapshot;
        if (r.kind == SubmitKind::Occluded) {
            // 被遮挡时 Present 不阻塞也不上屏，退避等待输入/少量时间，不能全核空转。
            waitForChange(snapshot, 50);
            continue;
        }
        if (limit > 0) {
            timerScheduled = true;
            timerLimit = limit;
            timerDue = frameStart + 1.0 / static_cast<double>(limit);
        } else {
            timerScheduled = false;
        }
    }
}

// ---------------------------------------------------------------------------
// 后台布局与图形资源所有权
// ---------------------------------------------------------------------------
struct Overlay {
    HWND hwnd = nullptr;
    std::shared_ptr<Shared> shared;
    std::thread worker;
};

void renderMain(Overlay* overlay) {
    HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    Renderer renderer;
    std::string error;
    bool ok = renderer.init(overlay->hwnd, error);
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        overlay->shared->initDone = true;
        overlay->shared->initOk = ok;
        overlay->shared->initError = error;
    }
    overlay->shared->cvRender.notify_all();
    if (ok) {
        // 排布线程与渲染线程分开；destroy 先唤醒两者，renderer.run 返回后先 join 排布再释放图形。
        LayoutWorker layout(overlay->shared);
        layout.start();
        renderer.run(overlay->shared);
        {
            std::lock_guard<std::mutex> lk(overlay->shared->mu);
            overlay->shared->stop = true;
            overlay->shared->cancelFlag.store(true, std::memory_order_relaxed);
        }
        overlay->shared->cvLayout.notify_all();
        layout.stopAndJoin();
        renderer.release();
    } else {
        renderer.release();
    }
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
    bool ok = false;
    std::string error;
    {
        std::unique_lock<std::mutex> lk(overlay->shared->mu);
        overlay->shared->cvRender.wait(lk, [&] { return overlay->shared->initDone; });
        ok = overlay->shared->initOk;
        error = overlay->shared->initError;
    }
    if (!ok) {
        writeError(errbuf, errlen, error.empty() ? "原生覆盖层初始化失败" : error);
        {
            std::lock_guard<std::mutex> lk(overlay->shared->mu);
            overlay->shared->stop = true;
            overlay->shared->cancelFlag.store(true, std::memory_order_relaxed);
        }
        overlay->shared->cvRender.notify_all();
        overlay->shared->cvLayout.notify_all();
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
        overlay->shared->cancelFlag.store(true, std::memory_order_relaxed);
    }
    overlay->shared->cvRender.notify_all();
    overlay->shared->cvLayout.notify_all();
    if (overlay->worker.joinable()) overlay->worker.join();
    delete overlay;
}

void bplayer_overlay_set_queue(void* handle, const BplayerOverlayItem* items, uint32_t count) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    auto queue = std::make_shared<std::vector<QueueItem>>();
    uint64_t invalid = 0, budgetDropped = 0;
    if (count > kMaxQueueItems) {
        budgetDropped += static_cast<uint64_t>(count - kMaxQueueItems);
    }
    const uint32_t process = std::min<uint32_t>(count, kMaxQueueItems);
    if (items && process > 0) queue->reserve(std::min<uint32_t>(process, 65536));
    uint64_t totalUnits = 0;
    for (uint32_t i = 0; i < process; ++i) {
        const BplayerOverlayItem& src = items[i];
        if (!src.text || src.text_len == 0 || !std::isfinite(src.start) || src.mode > 2) {
            ++invalid;
            continue;
        }
        const uint32_t len = std::min<uint32_t>(src.text_len, kMaxTextUnits);
        if (totalUnits + len > kMaxTotalUnits) {
            budgetDropped += static_cast<uint64_t>(process - i);
            break;
        }
        QueueItem item;
        item.text.assign(reinterpret_cast<const wchar_t*>(src.text), static_cast<size_t>(len));
        item.mode = src.mode;
        item.color = src.color & 0xFFFFFFu;
        item.start = src.start;
        totalUnits += len;
        queue->push_back(std::move(item));
    }
    std::stable_sort(queue->begin(), queue->end(), [](const QueueItem& a, const QueueItem& b) {
        return a.start < b.start;
    });
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        Shared& s = *overlay->shared;
        s.queue = std::move(queue);
        ++s.queueGeneration;
        s.storedItems = s.queue->size();
        s.requestedItems = count;
        s.queueInvalid = invalid;
        s.queueBudgetDropped = budgetDropped;
        s.snapshot.reset(); // 内容代际变化立即撤下旧视频/旧过滤结果，透明等待新时间轴
        s.acceptedItems = 0;
        s.rejectedNoLane = s.rejectedInvalid = s.rejectedTooWide = 0;
        ++s.changeCounter;
        s.lastLayoutChange = qpcSeconds();
        s.cancelFlag.store(true, std::memory_order_relaxed);
        s.dirty = true;
    }
    overlay->shared->cvLayout.notify_all();
    overlay->shared->cvRender.notify_all();
}

void bplayer_overlay_set_style(
    void* handle,
    float font_size,
    float opacity,
    float speed_seconds,
    float margin_top,
    float margin_bottom,
    uint32_t modes_mask,
    int anti_overlap,
    int outline_enabled,
    float outline_strength,
    int projection45) {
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
    style->projection45 = projection45 != 0;
    style->outlineEnabled = outline_enabled != 0 && !style->projection45; // 硬互斥：投影开启时等同未勾选描边
    style->outlineStrength = std::isfinite(outline_strength) ? clampFloat(outline_strength, 0.375f, 0.75f) : 0.75f;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        Shared& s = *overlay->shared;
        s.style = std::move(style);
        ++s.layoutGeneration;
        ++s.changeCounter;
        s.lastLayoutChange = qpcSeconds();
        s.cancelFlag.store(true, std::memory_order_relaxed);
        s.dirty = true;
        // 样式调整不清队列/旧快照：旧完整快照继续显示，新的排布完成后原子替换。
    }
    overlay->shared->cvLayout.notify_all();
    overlay->shared->cvRender.notify_all();
}

void bplayer_overlay_resize(void* handle, int width, int height) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    width = std::max(0, width);
    height = std::max(0, height);
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        Shared& s = *overlay->shared;
        if (s.width == width && s.height == height) return;
        s.width = width;
        s.height = height;
        ++s.layoutGeneration;
        ++s.changeCounter;
        s.lastLayoutChange = qpcSeconds();
        s.cancelFlag.store(true, std::memory_order_relaxed);
        s.dirty = true;
    }
    overlay->shared->cvLayout.notify_all();
    overlay->shared->cvRender.notify_all();
}

void bplayer_overlay_sync(void* handle, double time, int playing, double rate, int active) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    const double observed = qpcSeconds();
    if (!std::isfinite(time)) time = 0.0;
    if (!std::isfinite(rate) || rate <= 0.0) rate = 1.0;
    const bool newActive = active != 0;
    bool changed = false;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        Shared& s = *overlay->shared;
        if (newActive != s.active) {
            s.active = newActive;
            ++s.visibilityEpoch;
            changed = true;
            if (!newActive) {
                s.playing = false;
                s.rate = 1.0;
                s.samples.clear(); // 不可见期间不积累旧会话样本
            }
            s.dirty = true;
        }
        if (!newActive) {
            // 不保留 raw 外推锚点；隐藏由 visibilityEpoch 通知渲染线程清透明。
        } else {
            SyncSample sample;
            sample.positionSeconds = time;
            sample.observedSeconds = observed;
            sample.rate = rate;
            sample.playing = playing != 0;
            if (s.samples.size() >= kSampleRing) {
                s.samples.pop_front();
                ++s.droppedSamples;
            }
            s.samples.push_back(sample);
            s.playing = sample.playing;
            s.rate = rate;
            changed = true;
        }
    }
    if (changed) overlay->shared->cvRender.notify_all();
}

void bplayer_overlay_set_frame_limit(void* handle, uint32_t fps) {
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    if (!allowedFrameLimit(fps)) fps = 0;
    {
        std::lock_guard<std::mutex> lk(overlay->shared->mu);
        if (overlay->shared->frameLimit == fps) return;
        overlay->shared->frameLimit = fps;
        overlay->shared->health.frameLimit = fps;
        overlay->shared->dirty = true;
    }
    overlay->shared->cvRender.notify_all();
}

void bplayer_overlay_get_stats(void* handle, BplayerOverlayStats* out) {
    if (!out) return;
    std::memset(out, 0, sizeof(*out));
    out->struct_size = static_cast<uint32_t>(sizeof(*out));
    auto* overlay = static_cast<Overlay*>(handle);
    if (!overlay) return;
    std::lock_guard<std::mutex> lk(overlay->shared->mu);
    const Shared& s = *overlay->shared;
    const Health& h = s.health;
    out->status = h.status;
    out->frame_limit_fps = s.frameLimit;
    out->frames = h.frames;
    out->frames_with_content = h.framesWithContent;
    out->last_active = h.lastActive;
    if (h.intervalCount > 0) {
        std::vector<double> sorted;
        sorted.reserve(h.intervalCount);
        for (size_t i = 0; i < h.intervalCount; ++i) sorted.push_back(h.intervals[i]);
        std::sort(sorted.begin(), sorted.end());
        auto percentile = [&](double p) {
            const double x = p * static_cast<double>(sorted.size() - 1);
            const size_t lo = static_cast<size_t>(std::floor(x));
            const size_t hi = std::min(sorted.size() - 1, lo + 1);
            return sorted[lo] + (sorted[hi] - sorted[lo]) * (x - static_cast<double>(lo));
        };
        out->interval_p50_ms = percentile(0.50);
        out->interval_p95_ms = percentile(0.95);
    }
    out->queue_generation = s.queueGeneration;
    out->layout_generation = s.layoutGeneration;
    out->layout_builds = s.layoutBuilds;
    out->layout_cancelled = s.layoutCancelled;
    out->device_rebuilds = h.deviceRebuilds;
    out->dropped_samples = s.droppedSamples;
    out->last_hr = h.lastHr;
    out->accepted_items = s.acceptedItems;
    out->rejected_no_lane = s.rejectedNoLane;
    out->rejected_invalid = s.rejectedInvalid;
    out->rejected_too_wide = s.rejectedTooWide;
    out->stored_items = s.storedItems;
    out->requested_items = s.requestedItems;
    out->present_failures = h.presentFailures;
}

}  // extern "C"
