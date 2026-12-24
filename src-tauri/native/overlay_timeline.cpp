#include "overlay_timeline.h"

#include "overlay_lanes.h"

#include <algorithm>
#include <cmath>
#include <cwctype>
#include <unordered_map>
#include <utility>

namespace bplayer {

void Timeline::active(double mediaSeconds, std::vector<const PlannedComment*>& out) const {
    out.clear();
    if (items_.empty() || !std::isfinite(mediaSeconds)) return;
    const double beginTime = mediaSeconds - maxDurationSeconds_;
    auto beginIt = std::lower_bound(
        items_.begin(), items_.end(), beginTime,
        [](const PlannedComment& p, double t) { return p.startSeconds < t; });
    auto endIt = std::upper_bound(
        items_.begin(), items_.end(), mediaSeconds,
        [](double t, const PlannedComment& p) { return t < p.startSeconds; });
    if (beginIt >= endIt) return;
    // 只在可能相交的时间范围内筛选；输出复用调用方 vector 容量，不持有其所有权。
    for (auto it = beginIt; it != endIt; ++it) {
        if (it->endSeconds > mediaSeconds) out.push_back(&*it);
    }
}

namespace {

bool isBlankText(const std::wstring& text) {
    if (text.empty()) return true;
    for (wchar_t ch : text) {
        const unsigned int c = static_cast<unsigned int>(ch);
        if (c == 0x20 || (c >= 0x09 && c <= 0x0D) || c == 0x85 || c == 0xA0 ||
            c == 0x1680 || (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 ||
            c == 0x202F || c == 0x205F || c == 0x3000) {
            continue;
        }
        if (std::iswspace(static_cast<wint_t>(ch))) continue;
        return false;
    }
    return true;
}

float clampFloatLocal(float v, float lo, float hi) {
    if (!std::isfinite(v)) return lo;
    return std::max(lo, std::min(hi, v));
}

bool laneGeometry(const TimelineStyle& style, float& usableTop, float& usableBottom,
                  int& lanes, float& laneHeight) {
    if (style.viewportWidth <= 0 || style.viewportHeight <= 0) return false;
    if (!std::isfinite(style.fontSize) || style.fontSize <= 0.0f) return false;
    if (!std::isfinite(style.speedSeconds) || style.speedSeconds <= 0.0f) return false;
    const float H = static_cast<float>(style.viewportHeight);
    usableTop = clampFloatLocal(style.marginTopFraction, 0.0f, 0.9f) * H;
    usableBottom = H - clampFloatLocal(style.marginBottomFraction, 0.0f, 0.9f) * H;
    if (usableBottom - usableTop < 2.0f) return false;
    // 与旧 overlay_core.cpp 的 laneGeometry 完全同式。
    const float nominalLane = std::max(4.0f, style.fontSize * 1.125f + 2.0f);
    lanes = static_cast<int>((usableBottom - usableTop) / nominalLane);
    lanes = std::max(1, std::min(64, lanes));
    laneHeight = (usableBottom - usableTop) / static_cast<float>(lanes);
    return std::isfinite(laneHeight) && laneHeight > 0.0f;
}

BuildResult cancelledResult() {
    BuildResult r;
    r.cancelled = true;
    return r;
}

struct Candidate {
    size_t sortedIndex = 0;
    float width = 0.0f;
    float height = 0.0f;
};

}  // namespace

struct TimelineBuilderAccess {
    static BuildResult finish(const TimelineStyle& style, std::vector<TimelineInput>& sorted,
                              std::vector<Candidate>& candidates,
                              const std::vector<int>& planned, uint64_t generation,
                              size_t invalid, size_t tooWide) {
        BuildResult result;
        result.invalid = invalid;
        result.tooWide = tooWide;
        auto timeline = std::make_shared<Timeline>();
        timeline->generation_ = generation;
        const float W = static_cast<float>(style.viewportWidth);
        float usableTop = 0.0f, usableBottom = 0.0f, laneHeight = 0.0f;
        int lanes = 0;
        const bool geometry = laneGeometry(style, usableTop, usableBottom, lanes, laneHeight);
        if (geometry) {
            timeline->items_.reserve(candidates.size());
            for (size_t k = 0; k < candidates.size(); ++k) {
                const int lane = planned[k];
                if (lane < 0 || lane >= lanes) {
                    ++result.noLane;
                    continue;
                }
                TimelineInput& in = sorted[candidates[k].sortedIndex];
                PlannedComment p;
                p.text = std::move(in.text);
                p.color = in.color & 0xFFFFFFu;
                p.mode = in.mode;
                p.sourceIndex = in.sourceIndex;
                p.startSeconds = in.startSeconds;
                p.endSeconds = in.startSeconds + static_cast<double>(style.speedSeconds);
                p.widthPx = candidates[k].width;
                p.heightPx = candidates[k].height;
                p.lane = lane;
                if (p.mode == 0) {
                    p.xAtStartPx = W;
                    p.travelPx = W + p.widthPx;
                } else {
                    p.xAtStartPx = (W - p.widthPx) * 0.5f;
                    p.travelPx = 0.0f;
                }
                p.centerYPx = usableTop + static_cast<float>(lane) * laneHeight + laneHeight * 0.5f;
                timeline->maxDurationSeconds_ =
                    std::max(timeline->maxDurationSeconds_, p.endSeconds - p.startSeconds);
                timeline->items_.push_back(std::move(p));
                ++result.accepted;
            }
            // planDanmakuLanes 按候选顺序返回车道；已丢弃项不再出现在时间轴。
        } else {
            // 视口/字号/时长无效时安全拒绝所有已测宽候选，不创建半截记录。
            result.noLane = candidates.size();
        }
        result.timeline = std::move(timeline);
        return result;
    }
};

BuildResult buildTimeline(std::vector<TimelineInput> items,
                          const TimelineStyle& style,
                          const TextMeasure& measure,
                          uint64_t generation,
                          const std::atomic<bool>& cancel) {
    if (cancel.load(std::memory_order_relaxed)) return cancelledResult();

    // 稳定排序：开始时间升序，同开始时间按全局 sourceIndex；同源序保持输入顺序。
    std::stable_sort(items.begin(), items.end(), [](const TimelineInput& a, const TimelineInput& b) {
        if (a.startSeconds != b.startSeconds) return a.startSeconds < b.startSeconds;
        return a.sourceIndex < b.sourceIndex;
    });
    if (cancel.load(std::memory_order_relaxed)) return cancelledResult();

    const bool fontValid = std::isfinite(style.fontSize) && style.fontSize > 0.0f;
    const bool viewportValid = style.viewportWidth > 0 && style.viewportHeight > 0;
    const float W = static_cast<float>(style.viewportWidth);
    size_t invalid = 0, tooWide = 0;
    std::vector<Candidate> candidates;
    candidates.reserve(items.size());
    std::unordered_map<std::wstring, TextExtent> measured;

    for (size_t i = 0; i < items.size(); ++i) {
        if (cancel.load(std::memory_order_relaxed)) return cancelledResult();
        TimelineInput& in = items[i];
        if (!fontValid || !std::isfinite(in.startSeconds) || in.startSeconds < 0.0 ||
            in.mode > 2 || (style.modesMask & (1u << in.mode)) == 0 || isBlankText(in.text)) {
            ++invalid;
            continue;
        }
        auto hit = measured.find(in.text);
        TextExtent ext;
        if (hit == measured.end()) {
            ext = measure(in.text, style.fontSize);
            if (cancel.load(std::memory_order_relaxed)) return cancelledResult();
            measured.emplace(in.text, ext);
        } else {
            ext = hit->second;
        }
        if (!std::isfinite(ext.width) || !std::isfinite(ext.height) ||
            !(ext.width > 0.0f) || !(ext.height > 0.0f)) {
            ++invalid;
            continue;
        }
        if (viewportValid) {
            const bool tooWideFixed = in.mode != 0 && ext.width > W;
            const bool tooWideScroll = in.mode == 0 && ext.width > 2.0f * W;
            if (tooWideFixed || tooWideScroll) {
                ++tooWide;
                continue;
            }
        }
        candidates.push_back(Candidate{i, ext.width, ext.height});
    }
    if (cancel.load(std::memory_order_relaxed)) return cancelledResult();

    if (candidates.empty()) {
        return TimelineBuilderAccess::finish(style, items, candidates, {}, generation, invalid, tooWide);
    }

    float usableTop = 0.0f, usableBottom = 0.0f, laneHeight = 0.0f;
    int lanes = 0;
    const bool geometry = laneGeometry(style, usableTop, usableBottom, lanes, laneHeight);
    if (!geometry) {
        BuildResult result = TimelineBuilderAccess::finish(style, items, candidates, {}, generation, invalid, tooWide);
        return result;
    }

    std::vector<LaneInput> laneInputs;
    laneInputs.reserve(candidates.size());
    for (const Candidate& c : candidates) {
        const TimelineInput& in = items[c.sortedIndex];
        LaneInput li;
        li.start = in.startSeconds;
        li.mode = static_cast<int>(in.mode);
        li.width = c.width;
        li.eligible = true; // 已通过模式/测宽/过宽筛选
        li.fixedLane = -2;
        laneInputs.push_back(li);
    }
    std::vector<int> planned = planDanmakuLanes(
        laneInputs, lanes, static_cast<double>(style.speedSeconds), W, style.antiOverlap);
    if (cancel.load(std::memory_order_relaxed)) return cancelledResult();
    return TimelineBuilderAccess::finish(style, items, candidates, planned, generation, invalid, tooWide);
}

}  // namespace bplayer
