#pragma once

// 完整弹幕时间轴（纯算法）。后台线程一次测量/排布整份已过滤列表；渲染线程只按媒体时间
// 读取在屏记录。Timeline 构建完成后不可变，可被多帧/乱序时间安全查询。

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace bplayer {

struct TimelineInput {
    std::wstring text;
    uint32_t mode = 0;          // 0 滚动 / 1 顶部 / 2 底部
    uint32_t color = 0xFFFFFF;  // 0xRRGGBB
    double startSeconds = 0.0;
    size_t sourceIndex = 0;     // 全局源序；不使用窗口内下标
};

struct TimelineStyle { // 由原生 Style + 实际视口/字号换算；长度/字号为物理像素
    float fontSize = 25.0f;
    float strokeWidth = 1.625f;
    float marginTopFraction = 0.0f;
    float marginBottomFraction = 0.25f;
    float speedSeconds = 20.0f;
    uint32_t modesMask = 0x7;
    bool antiOverlap = true;
    int viewportWidth = 0;
    int viewportHeight = 0;
};

struct TextExtent {
    float width = 0.0f;
    float height = 0.0f;
};

using TextMeasure = std::function<TextExtent(const std::wstring& text, float fontSize)>;

struct PlannedComment {
    std::wstring text;
    uint32_t color = 0xFFFFFF;
    uint32_t mode = 0;
    size_t sourceIndex = 0;
    double startSeconds = 0.0;
    double endSeconds = 0.0;
    float xAtStartPx = 0.0f;
    float widthPx = 0.0f;
    float heightPx = 0.0f;
    float centerYPx = 0.0f;
    int lane = -1;
    float travelPx = 0.0f; // 滚动总位移（视口宽+文本宽）；固定弹幕为 0

    // 滚动线性轨迹；顶部/底部固定居中。仅返回位置，不修改任何状态。
    float xAt(double mediaSeconds) const {
        if (mode != 0) return xAtStartPx;
        const double duration = endSeconds - startSeconds;
        if (!(duration > 0.0) || !(mediaSeconds == mediaSeconds)) return xAtStartPx;
        const double fraction = (mediaSeconds - startSeconds) / duration;
        return xAtStartPx - static_cast<float>(fraction * static_cast<double>(travelPx));
    }
};

class Timeline {
public:
    const std::vector<PlannedComment>& items() const { return items_; }
    void active(double mediaSeconds, std::vector<const PlannedComment*>& out) const;
    double maxDurationSeconds() const { return maxDurationSeconds_; }
    uint64_t generation() const { return generation_; }

private:
    friend struct TimelineBuilderAccess;
    std::vector<PlannedComment> items_;
    double maxDurationSeconds_ = 0.0;
    uint64_t generation_ = 0;
};

struct BuildResult {
    std::shared_ptr<const Timeline> timeline;
    size_t accepted = 0;
    size_t noLane = 0;
    size_t invalid = 0;
    size_t tooWide = 0;
    bool cancelled = false;
};

// 输入 items 会被消费（排序/复用文本存储）。取消时返回 timeline=null、cancelled=true；
// 成功（包括合法空列表）返回完整不可变 Timeline，generation 写在快照里供迟到结果丢弃。
BuildResult buildTimeline(std::vector<TimelineInput> items,
                          const TimelineStyle& style,
                          const TextMeasure& measure,
                          uint64_t generation,
                          const std::atomic<bool>& cancel);

}  // namespace bplayer
