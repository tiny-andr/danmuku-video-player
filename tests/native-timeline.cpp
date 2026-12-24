// 纯算法回归：完整弹幕时间轴的稳定排序、测宽去重、边界、固定车道、随机查询、确定性和取消。
#include "overlay_timeline.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <random>
#include <string>
#include <unordered_map>
#include <vector>

using namespace bplayer;

static int g_checks = 0;
static void check(bool ok, const char* what, int line) {
    ++g_checks;
    if (!ok) {
        std::fprintf(stderr, "FAIL line %d: %s\n", line, what);
        std::exit(1);
    }
}
#define CHECK(expr) check((expr), #expr, __LINE__)

static bool near(double a, double b, double tol = 1e-3) { return std::fabs(a - b) <= tol; }

struct Measure {
    std::unordered_map<std::wstring, int> calls;
    std::unordered_map<std::wstring, float> widths;
    std::unordered_map<std::wstring, float> heights;
    float defaultWidth = 100.0f;
    float defaultHeight = 50.0f;

    TextExtent operator()(const std::wstring& text, float fontSize) {
        calls[text]++;
        (void)fontSize;
        auto w = widths.find(text);
        auto h = heights.find(text);
        return TextExtent{w == widths.end() ? defaultWidth : w->second,
                          h == heights.end() ? defaultHeight : h->second};
    }
    TextMeasure fn() {
        return [this](const std::wstring& t, float fs) { return (*this)(t, fs); };
    }
};

static TimelineStyle style(int width = 1000, int height = 600, float fontSize = 100.0f,
                           float speed = 10.0f, float marginTop = 0.0f, float marginBottom = 0.0f,
                           bool antiOverlap = true) {
    TimelineStyle s;
    s.fontSize = fontSize;
    s.strokeWidth = std::max(1.0f, fontSize * 0.065f);
    s.marginTopFraction = marginTop;
    s.marginBottomFraction = marginBottom;
    s.speedSeconds = speed;
    s.modesMask = 0x7;
    s.antiOverlap = antiOverlap;
    s.viewportWidth = width;
    s.viewportHeight = height;
    return s;
}

static TimelineInput item(const wchar_t* text, uint32_t mode, double start, size_t source,
                          uint32_t color = 0xFFFFFF) {
    return TimelineInput{std::wstring(text), mode, color, start, source};
}

static BuildResult build(std::vector<TimelineInput> in, const TimelineStyle& st, Measure& m,
                         uint64_t gen = 1) {
    std::atomic<bool> cancel{false};
    return buildTimeline(std::move(in), st, m.fn(), gen, cancel);
}

static const PlannedComment* findText(const Timeline& tl, const wchar_t* text) {
    for (const auto& p : tl.items()) {
        if (p.text == text) return &p;
    }
    return nullptr;
}

// ① 乱序输入/同时间多条输出稳定有序，sourceIndex 保留。
static void testStableOrder() {
    Measure m;
    std::vector<TimelineInput> in = {
        item(L"late", 0, 5.0, 10, 0x123456),
        item(L"b", 0, 1.0, 7, 0x111111),
        item(L"a", 1, 1.0, 3, 0x222222),
        item(L"a2", 2, 1.0, 9, 0x333333),
        item(L"early", 0, 0.25, 99, 0xABCDEF),
    };
    TimelineStyle st = style();
    BuildResult r = build(in, st, m, 17);
    CHECK(r.timeline != nullptr);
    CHECK(!r.cancelled);
    CHECK(r.accepted == 5);
    CHECK(r.noLane == 0 && r.invalid == 0 && r.tooWide == 0);
    const auto& items = r.timeline->items();
    CHECK(items.size() == 5);
    const size_t wantSources[] = {99, 3, 7, 9, 10};
    const wchar_t* wantText[] = {L"early", L"a", L"b", L"a2", L"late"};
    for (size_t i = 0; i < items.size(); ++i) {
        CHECK(items[i].sourceIndex == wantSources[i]);
        CHECK(items[i].text == wantText[i]);
        CHECK(items[i].sourceIndex != static_cast<size_t>(-1));
    }
    CHECK(items[0].color == 0xABCDEF);
    CHECK(items[1].color == 0x222222);
    CHECK(items[2].color == 0x111111);
    CHECK(r.timeline->generation() == 17);
    CHECK(near(r.timeline->maxDurationSeconds(), 10.0));
}

// ② 测宽只对每个唯一文本/字号调用一次。
static void testMeasureDedup() {
    Measure m;
    m.widths[L"重复"] = 123.0f;
    m.widths[L"AB"] = 75.0f;
    std::vector<TimelineInput> in = {
        item(L"重复", 0, 0.0, 1),
        item(L"重复", 1, 20.0, 2),
        item(L"重复", 2, 40.0, 3),
        item(L"AB", 0, 60.0, 4),
        item(L"AB", 0, 80.0, 5),
        item(L"唯一", 0, 100.0, 6),
    };
    BuildResult r = build(in, style(), m, 2);
    CHECK(r.timeline && r.accepted == 6);
    CHECK(m.calls.size() == 3);
    CHECK(m.calls[L"重复"] == 1);
    CHECK(m.calls[L"AB"] == 1);
    CHECK(m.calls[L"唯一"] == 1);
    const auto* p = findText(*r.timeline, L"重复");
    CHECK(p && near(p->widthPx, 123.0));
}

// ③ 空/空白、NaN/负/无穷时间或宽高、未知模式安全；边界恰好开始/结束。
static void testInvalidAndBoundaries() {
    Measure m;
    const float nan = std::numeric_limits<float>::quiet_NaN();
    const float inf = std::numeric_limits<float>::infinity();
    m.widths[L"nan"] = nan;
    m.widths[L"neg"] = -5.0f;
    m.widths[L"inf"] = inf;
    m.widths[L"zero"] = 0.0f;
    m.widths[L"solo"] = 100.0f;
    m.heights[L"badh"] = nan;
    std::vector<TimelineInput> in = {
        item(L"", 0, 0.0, 1),
        item(L"   ", 0, 0.0, 2),
        item(L"badtimeNaN", 0, std::numeric_limits<double>::quiet_NaN(), 3),
        item(L"badtimeInf", 0, std::numeric_limits<double>::infinity(), 4),
        item(L"negtime", 0, -1.0, 5),
        item(L"mode3", 3, 1.0, 6),
        item(L"nan", 0, 2.0, 7),
        item(L"neg", 0, 3.0, 8),
        item(L"inf", 0, 4.0, 9),
        item(L"zero", 0, 5.0, 10),
        item(L"badh", 0, 6.0, 11),
        item(L"solo", 0, 0.0, 12),
    };
    BuildResult r = build(in, style(), m, 3);
    CHECK(r.timeline != nullptr);
    CHECK(r.accepted == 1);
    CHECK(r.invalid == 11);
    CHECK(r.noLane == 0 && r.tooWide == 0);
    CHECK(m.calls.find(L"") == m.calls.end());
    CHECK(m.calls.find(L"   ") == m.calls.end());
    CHECK(m.calls.find(L"badtimeNaN") == m.calls.end());
    CHECK(m.calls.find(L"mode3") == m.calls.end());
    std::vector<const PlannedComment*> out;
    r.timeline->active(-0.001, out);
    CHECK(out.empty());
    r.timeline->active(0.0, out);
    CHECK(out.size() == 1);
    r.timeline->active(9.999999, out);
    CHECK(out.size() == 1);
    r.timeline->active(10.0, out);
    CHECK(out.empty()); // endSeconds == t 不显示
    r.timeline->active(std::numeric_limits<double>::quiet_NaN(), out);
    CHECK(out.empty());
    CHECK(out.capacity() >= 1); // 复用调用方容器
    r.timeline->active(-100.0, out);
    CHECK(out.empty());
    CHECK(out.capacity() >= 1);
    r.timeline->active(1000.0, out);
    CHECK(out.empty());
}

// 过宽规则：固定 > 视口不画；滚动 > 2×视口不画；等于边界可画。
static void testTooWideAndModesMask() {
    Measure m;
    m.widths[L"widefixed"] = 1001.0f;
    m.widths[L"widefixed2"] = 2000.0f;
    m.widths[L"widescroll"] = 2000.5f;
    m.widths[L"edgefixed"] = 1000.0f;
    m.widths[L"edgescroll"] = 2000.0f;
    m.widths[L"normal"] = 100.0f;
    std::vector<TimelineInput> in = {
        item(L"widefixed", 1, 0.0, 1), item(L"widefixed2", 2, 15.0, 2),
        item(L"widescroll", 0, 30.0, 3), item(L"edgefixed", 1, 45.0, 4),
        item(L"edgescroll", 0, 60.0, 5), item(L"normal", 0, 75.0, 6),
    };
    BuildResult r = build(in, style(), m, 4);
    CHECK(r.timeline && r.accepted == 3);
    CHECK(r.tooWide == 3);
    CHECK(r.invalid == 0 && r.noLane == 0);
    CHECK(findText(*r.timeline, L"widefixed") == nullptr);
    CHECK(findText(*r.timeline, L"widescroll") == nullptr);
    CHECK(findText(*r.timeline, L"edgescroll") != nullptr);
    CHECK(findText(*r.timeline, L"edgefixed") != nullptr);
    CHECK(findText(*r.timeline, L"normal") != nullptr);

    TimelineStyle mask = style();
    mask.modesMask = 0x1; // 只滚动
    Measure m2;
    BuildResult r2 = build({item(L"topOff", 1, 0.0, 1), item(L"bottomOff", 2, 15.0, 2),
                            item(L"scrollOn", 0, 30.0, 3)}, mask, m2, 5);
    CHECK(r2.timeline && r2.accepted == 1);
    CHECK(r2.invalid == 2);
    CHECK(findText(*r2.timeline, L"scrollOn") != nullptr);
    CHECK(findText(*r2.timeline, L"topOff") == nullptr);
}

// ④ 滚动、顶、底坐标公式；固定横向居中；底部优先最下面车道。
static void testCoordinatesAndGeometry() {
    Measure m;
    m.widths[L"roll"] = 100.0f;
    m.heights[L"roll"] = 40.0f;
    m.widths[L"top"] = 200.0f;
    m.heights[L"top"] = 60.0f;
    m.widths[L"bottom"] = 300.0f;
    m.heights[L"bottom"] = 80.0f;
    std::vector<TimelineInput> in = {
        item(L"roll", 0, 0.0, 5, 0x112233),
        item(L"top", 1, 11.0, 6, 0xAABBCC),
        item(L"bottom", 2, 22.0, 7, 0xFFFFFF),
    };
    BuildResult r = build(in, style(1000, 300, 100.0f), m, 6);
    CHECK(r.timeline && r.accepted == 3 && r.noLane == 0);
    const auto* roll = findText(*r.timeline, L"roll");
    const auto* top = findText(*r.timeline, L"top");
    const auto* bottom = findText(*r.timeline, L"bottom");
    CHECK(roll && top && bottom);
    // H=300, nominalLane=114.5 → 2 lanes, laneHeight=150, centerY=75/225.
    CHECK(roll->lane == 0 && top->lane == 0 && bottom->lane == 1);
    CHECK(near(roll->xAtStartPx, 1000.0));
    CHECK(near(roll->widthPx, 100.0));
    CHECK(near(roll->heightPx, 40.0));
    CHECK(near(roll->centerYPx, 75.0));
    CHECK(near(roll->xAt(0.0), 1000.0));
    CHECK(near(roll->xAt(5.0), 450.0));
    CHECK(near(roll->xAt(2.5), 725.0));
    CHECK(near(roll->xAt(10.0), -100.0));
    CHECK(near(roll->startSeconds, 0.0) && near(roll->endSeconds, 10.0));
    CHECK(near(top->xAtStartPx, 400.0));
    CHECK(near(top->xAt(11.0), 400.0));
    CHECK(near(top->xAt(99.0), 400.0));
    CHECK(near(top->centerYPx, 75.0));
    CHECK(near(top->endSeconds, 21.0));
    CHECK(near(bottom->xAtStartPx, 350.0));
    CHECK(near(bottom->xAt(22.0), 350.0));
    CHECK(near(bottom->xAt(23.0), 350.0));
    CHECK(near(bottom->centerYPx, 225.0));
    CHECK(near(bottom->endSeconds, 32.0));
    CHECK(bottom->color == 0xFFFFFF && roll->color == 0x112233);
    CHECK(near(r.timeline->maxDurationSeconds(), 10.0));
}

// ⑤ 固定独占、滚动端点碰撞、宽文本更挡路，以及等宽短间隔可共享。
static void testLaneCollisionsAndWidths() {
    Measure m;
    BuildResult r = build({item(L"fixTop", 1, 0.0, 1), item(L"scroll", 0, 1.0, 2),
                            item(L"fixBottom", 2, 2.0, 3)}, style(1000, 300, 100.0f), m, 7);
    CHECK(r.timeline && r.accepted == 2 && r.noLane == 1);
    CHECK(findText(*r.timeline, L"fixTop")->lane == 0);
    CHECK(findText(*r.timeline, L"scroll")->lane == 1);
    CHECK(findText(*r.timeline, L"fixBottom") == nullptr);
    std::vector<const PlannedComment*> out;
    r.timeline->active(2.5, out);
    CHECK(out.size() == 2);
    for (auto* p : out) CHECK(p->text != L"fixBottom");

    TimelineStyle single = style(1000, 100, 100.0f); // lanes = clamp(floor(100/114.5),1,64)=1
    Measure m1;
    m1.widths[L"lead"] = 400.0f;
    m1.widths[L"tooSoon"] = 400.0f;
    BuildResult a = build({item(L"lead", 0, 0.0, 1), item(L"tooSoon", 0, 1.0, 2)}, single, m1, 8);
    CHECK(a.timeline && a.accepted == 1 && a.noLane == 1);
    CHECK(findText(*a.timeline, L"lead")->lane == 0);
    CHECK(findText(*a.timeline, L"tooSoon") == nullptr);

    Measure m2;
    m2.widths[L"lead2"] = 100.0f;
    m2.widths[L"fit"] = 100.0f;
    BuildResult b = build({item(L"lead2", 0, 0.0, 1), item(L"fit", 0, 1.0, 2)}, single, m2, 9);
    CHECK(b.timeline && b.accepted == 2 && b.noLane == 0);
    CHECK(findText(*b.timeline, L"lead2")->lane == 0);
    CHECK(findText(*b.timeline, L"fit")->lane == 0);

    Measure m3;
    m3.widths[L"wideLead"] = 900.0f;
    m3.widths[L"follow"] = 100.0f;
    BuildResult c = build({item(L"wideLead", 0, 0.0, 1), item(L"follow", 0, 1.0, 2)}, single, m3, 10);
    CHECK(c.timeline && c.accepted == 1 && c.noLane == 1);
    CHECK(findText(*c.timeline, L"wideLead") != nullptr);
    CHECK(findText(*c.timeline, L"follow") == nullptr);
    // 同一入场间隔下窄前导可共享，说明宽度/速度参与了判定而不是固定时间阈值。
    CHECK(b.accepted == 2 && c.accepted == 1);
}

// ⑥ antiOverlap=false 保留现有轮转语义（含固定/底部），而不是新造一种排布。
static void testAntiOverlapFalseRoundRobin() {
    Measure m;
    std::vector<TimelineInput> in = {
        item(L"r0", 0, 0.0, 1), item(L"r1", 1, 0.0, 2),
        item(L"r2", 2, 0.0, 3), item(L"r3", 0, 0.0, 4),
    };
    BuildResult r = build(in, style(1000, 300, 100.0f, 10.0f, 0.0f, 0.0f, false), m, 11);
    CHECK(r.timeline && r.accepted == 4 && r.noLane == 0);
    const auto& items = r.timeline->items();
    CHECK(items[0].lane == 0);
    CHECK(items[1].lane == 1);
    CHECK(items[2].lane == 0);
    CHECK(items[3].lane == 1);
}

// ⑦ 随机 1000 次过去/未来查询与线性扫描一致；查询顺序不改变结果。
static void testRandomQueriesReadOnly() {
    std::mt19937 rng(20261224u);
    std::uniform_real_distribution<double> startDist(0.0, 120.0);
    Measure m;
    std::vector<TimelineInput> in;
    const float ws[] = {40.0f, 120.0f, 400.0f, 800.0f, 1500.0f};
    for (int i = 0; i < 180; ++i) {
        std::wstring text = L"r" + std::to_wstring(i);
        double start = std::round(startDist(rng) * 100.0) / 100.0;
        m.widths[text] = ws[rng() % 5];
        in.push_back(item(text.c_str(), rng() % 3, start, 1000 + static_cast<size_t>(i),
                          static_cast<uint32_t>(rng() & 0xFFFFFF)));
    }
    std::shuffle(in.begin(), in.end(), rng);
    BuildResult r = build(in, style(1000, 600, 100.0f), m, 12);
    CHECK(r.timeline != nullptr);
    CHECK(r.accepted + r.noLane + r.invalid + r.tooWide == in.size());
    CHECK(r.accepted > 30);
    const Timeline& tl = *r.timeline;
    const auto& items = tl.items();
    for (size_t i = 1; i < items.size(); ++i) {
        CHECK(items[i - 1].startSeconds < items[i].startSeconds ||
              (items[i - 1].startSeconds == items[i].startSeconds &&
               items[i - 1].sourceIndex <= items[i].sourceIndex));
    }
    std::vector<const PlannedComment*> out;
    out.reserve(128);
    std::uniform_real_distribution<double> qDist(-20.0, 150.0);
    for (int k = 0; k < 1000; ++k) {
        double t = (k % 37 == 0) ? (items[rng() % items.size()].endSeconds) : qDist(rng);
        tl.active(t, out);
        std::vector<const PlannedComment*> expected;
        for (const auto& p : items) {
            if (p.startSeconds <= t && t < p.endSeconds) expected.push_back(&p);
        }
        CHECK(out == expected);
        CHECK(out.size() <= items.size());
    }
    // 先查未来再查过去，结果仍由媒体时间唯一决定。
    tl.active(1e6, out);
    CHECK(out.empty());
    tl.active(0.0, out);
    std::vector<const PlannedComment*> expected0;
    for (const auto& p : items) if (p.startSeconds <= 0.0 && 0.0 < p.endSeconds) expected0.push_back(&p);
    CHECK(out == expected0);
    CHECK(items.size() == r.accepted);
    for (const auto& p : items) {
        CHECK(p.startSeconds >= 0.0 && std::isfinite(p.startSeconds));
        CHECK(p.lane >= 0 && p.lane < 64);
        CHECK(std::isfinite(p.xAtStartPx) && std::isfinite(p.widthPx) && std::isfinite(p.heightPx));
        CHECK(std::isfinite(p.centerYPx));
    }
}

static void compareFields(const Timeline& a, const Timeline& b) {
    CHECK(a.generation() == b.generation());
    CHECK(a.maxDurationSeconds() == b.maxDurationSeconds());
    CHECK(a.items().size() == b.items().size());
    for (size_t i = 0; i < a.items().size(); ++i) {
        const auto& x = a.items()[i];
        const auto& y = b.items()[i];
        CHECK(x.text == y.text);
        CHECK(x.color == y.color && x.mode == y.mode && x.sourceIndex == y.sourceIndex);
        CHECK(x.startSeconds == y.startSeconds && x.endSeconds == y.endSeconds);
        CHECK(x.xAtStartPx == y.xAtStartPx && x.widthPx == y.widthPx && x.heightPx == y.heightPx);
        CHECK(x.centerYPx == y.centerYPx && x.lane == y.lane);
        CHECK(x.xAt(3.25) == y.xAt(3.25));
    }
}

// ⑧ 重复构建同输入字节级字段一致。
static void testDeterministicRebuild() {
    std::vector<TimelineInput> in = {
        item(L"z", 0, 2.0, 9, 0x10), item(L"a", 0, 2.0, 2, 0x20),
        item(L"top", 1, 1.5, 4, 0x30), item(L"long-long-text", 0, 2.2, 7, 0x40),
        item(L"bottom", 2, 1.0, 1, 0x50),
    };
    Measure m1, m2;
    m1.widths[L"long-long-text"] = 350.0f;
    m2.widths[L"long-long-text"] = 350.0f;
    BuildResult a = build(in, style(), m1, 77);
    std::reverse(in.begin(), in.end());
    BuildResult b = build(in, style(), m2, 77);
    CHECK(a.timeline && b.timeline && a.timeline->items().size() == 5);
    compareFields(*a.timeline, *b.timeline);
    CHECK(a.accepted == b.accepted && a.noLane == b.noLane);
}

// ⑨ 取消（开始前或测宽途中）返回空时间轴与 cancelled，不发布半成品；空列表合法。
static void testCancellationAndEmpty() {
    Measure m;
    std::atomic<bool> cancel{false};
    BuildResult empty = buildTimeline({}, style(), m.fn(), 9, cancel);
    CHECK(empty.timeline != nullptr);
    CHECK(!empty.cancelled);
    CHECK(empty.timeline->items().empty());
    CHECK(empty.timeline->maxDurationSeconds() == 0.0);
    CHECK(empty.timeline->generation() == 9);
    CHECK(empty.accepted == 0);

    cancel.store(true);
    BuildResult pre = buildTimeline({item(L"x", 0, 0.0, 1)}, style(), m.fn(), 10, cancel);
    CHECK(pre.timeline == nullptr);
    CHECK(pre.cancelled);
    CHECK(pre.accepted == 0);

    cancel.store(false);
    int calls = 0;
    TextMeasure cancelling = [&](const std::wstring&, float) -> TextExtent {
        ++calls;
        if (calls == 3) cancel.store(true);
        return TextExtent{100.0f, 50.0f};
    };
    std::vector<TimelineInput> many;
    for (int i = 0; i < 12; ++i) {
        std::wstring t = L"cancel" + std::to_wstring(i);
        many.push_back(item(t.c_str(), 0, i * 0.1, static_cast<size_t>(i)));
    }
    BuildResult during = buildTimeline(many, style(), cancelling, 11, cancel);
    CHECK(during.timeline == nullptr);
    CHECK(during.cancelled);
    CHECK(during.accepted == 0);
    CHECK(calls >= 3);
}

// 可选回归基线（--bench）：不是单元断言，不同机器不设毫秒硬门槛。
static void runBench() {
    using Clock = std::chrono::steady_clock;
    constexpr size_t kItems = 65000;
    std::vector<TimelineInput> in;
    in.reserve(kItems);
    for (size_t i = 0; i < kItems; ++i) {
        // 主密集区 128 条/秒，覆盖约 508 秒；文本长度变化以近似真实测宽成本。
        std::wstring text = L"bench-" + std::to_wstring(i % 997) + L"-滚动弹幕";
        if (i % 17 == 0) text += L"-longer-line-to-measure";
        in.push_back(item(text.c_str(), i % 11 == 0 ? 1u : (i % 29 == 0 ? 2u : 0u),
                          static_cast<double>(i) / 128.0, i, 0xFFFFFF));
    }
    // 故意倒序输入，逼出稳定排序负担；测量回调按文本长度给出不同有效宽度。
    std::reverse(in.begin(), in.end());
    std::atomic<bool> cancel{false};
    TextMeasure measure = [](const std::wstring& text, float fontSize) -> TextExtent {
        return TextExtent{static_cast<float>(text.size()) * fontSize * 0.82f, fontSize * 1.32f};
    };
    const auto t0 = Clock::now();
    BuildResult result = buildTimeline(std::move(in), style(1920, 1080, 32.0f, 8.0f), measure, 1, cancel);
    const auto t1 = Clock::now();
    CHECK(result.timeline != nullptr);
    CHECK(result.accepted + result.invalid + result.tooWide + result.noLane == kItems);
    std::vector<const PlannedComment*> out;
    out.reserve(2048);
    double sink = 0.0;
    // 先预热一次，再统计固定 1,000,000 次时间查询；查询顺序刻意交错过去/未来。
    result.timeline->active(10.0, out);
    const auto capBefore = out.capacity();
    constexpr size_t kQueries = 1000000;
    const auto q0 = Clock::now();
    for (size_t i = 0; i < kQueries; ++i) {
        const double t = static_cast<double>((i * 2654435761ull) % 520000000ull) / 1000000.0;
        result.timeline->active(t, out);
        sink += out.size();
    }
    const auto q1 = Clock::now();
    CHECK(out.capacity() == capBefore);
    const double buildMs = std::chrono::duration<double, std::milli>(t1 - t0).count();
    const double queryMs = std::chrono::duration<double, std::milli>(q1 - q0).count();
    std::printf("native timeline bench: items=%zu accepted=%zu rejected(noLane=%zu invalid=%zu tooWide=%zu) measure=%.3fms queries=%zu queryTotal=%.3fms activeCapacity=%zu sink=%.0f\n",
                kItems, result.accepted, result.noLane, result.invalid, result.tooWide, buildMs,
                kQueries, queryMs, out.capacity(), sink);
}

int main(int argc, char** argv) {
    if (argc > 1 && std::string(argv[1]) == "--bench") {
        runBench();
        return 0;
    }
    testStableOrder();
    testMeasureDedup();
    testInvalidAndBoundaries();
    testTooWideAndModesMask();
    testCoordinatesAndGeometry();
    testLaneCollisionsAndWidths();
    testAntiOverlapFalseRoundRobin();
    testRandomQueriesReadOnly();
    testDeterministicRebuild();
    testCancellationAndEmpty();
    std::printf("native timeline cases: PASS (%d checks)\n", g_checks);
    return 0;
}
