#pragma once

// 纯布局计算：把“入场时选一次车道”的规则从每帧绘制里拆出来，便于单测和复用。
// 车道一旦选定在弹幕生命周期内不能改变，否则前面的弹幕离场后后面的弹幕会整条跳行。

#include <algorithm>
#include <cmath>
#include <vector>

namespace bplayer {

struct LaneInput {
    double start = 0.0;
    int mode = 0;           // 0 滚动，1 顶部固定，2 底部固定
    float width = 0.0f;     // 字形轮廓宽度
    bool eligible = false;  // 模式/显示开关/字体布局均可用
    int fixedLane = -2;     // -2 新入场待分配；-1 上次已丢弃；>=0 沿用旧车道
};

inline bool canShareLanePair(const LaneInput& a, const LaneInput& b,
                             double t, double duration, float viewportWidth) {
    if (a.mode != 0 || b.mode != 0) return false;
    // 两条滚动弹幕轨迹的相对位置是线性的：只需检查入场时刻与较早结束时刻。
    auto gapAt = [&](double tt) {
        double xa = viewportWidth - (tt - a.start) / duration * (viewportWidth + a.width);
        double xb = viewportWidth - (tt - b.start) / duration * (viewportWidth + b.width);
        return xb - (xa + a.width);
    };
    double endT = std::min(a.start + duration, b.start + duration);
    return gapAt(t) >= -0.5 && gapAt(endT) >= -0.5;
}

// items 必须按 start 升序（同一 start 保持稳定顺序）。fixedLane 用于窗口滚动替换时
// 保留仍在屏上的条目；上一轮已丢弃（-1）的条目必须继续丢弃，不能因车道空出而中途冒出。
inline std::vector<int> planDanmakuLanes(const std::vector<LaneInput>& items,
                                         int laneCount, double duration,
                                         float viewportWidth, bool antiOverlap) {
    std::vector<int> result(items.size(), -1);
    if (laneCount <= 0 || duration <= 0.0) return result;
    std::vector<std::vector<int>> occupants(static_cast<size_t>(laneCount));
    int roundRobin = 0;
    for (size_t i = 0; i < items.size(); ++i) {
        const LaneInput& item = items[i];
        if (!item.eligible || item.width <= 0.0f) continue;
        int chosen = -1;
        if (item.fixedLane != -2) {
            if (item.fixedLane >= 0 && item.fixedLane < laneCount) chosen = item.fixedLane;
            // 沿用旧车道的条目仍占轮转序号；上一轮已丢弃的 -1 不占，避免让轮转莫名跳档。
            if (!antiOverlap && chosen >= 0) ++roundRobin;
        } else if (!antiOverlap) {
            chosen = roundRobin % laneCount;
            ++roundRobin;
        } else if (item.mode == 2) {
            for (int lane = laneCount - 1; lane >= 0; --lane) {
                bool ok = true;
                for (int oi : occupants[static_cast<size_t>(lane)]) {
                    const LaneInput& a = items[static_cast<size_t>(oi)];
                    if (a.start + duration <= item.start) continue;
                    if (!canShareLanePair(a, item, item.start, duration, viewportWidth)) {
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
            for (int lane = 0; lane < laneCount; ++lane) {
                bool ok = true;
                for (int oi : occupants[static_cast<size_t>(lane)]) {
                    const LaneInput& a = items[static_cast<size_t>(oi)];
                    if (a.start + duration <= item.start) continue;
                    if (!canShareLanePair(a, item, item.start, duration, viewportWidth)) {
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
        result[i] = chosen;
        if (chosen >= 0) occupants[static_cast<size_t>(chosen)].push_back(static_cast<int>(i));
    }
    return result;
}

}  // namespace bplayer
