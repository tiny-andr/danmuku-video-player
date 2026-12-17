#include "overlay_lanes.h"
#include <cassert>
#include <cstdio>

using namespace bplayer;

static LaneInput Scrolling(double start, float width) {
    LaneInput x;
    x.start = start;
    x.mode = 0;
    x.width = width;
    x.eligible = true;
    return x;
}

int main() {
    const float W = 1000.0f;
    const double D = 9.0;

    // 1) 入场一次性分配：三条约 1 秒间隔、宽 300 的滚动弹幕分别占 0/1/2 道。
    std::vector<LaneInput> epoch1 = {
        Scrolling(0.0, 300.0f), Scrolling(1.0, 300.0f), Scrolling(2.0, 300.0f),
    };
    std::vector<int> first = planDanmakuLanes(epoch1, 20, D, W, true);
    assert(first[0] == 0 && first[1] == 1 && first[2] == 2);

    // 2) 旧队列滚动到只剩后两条 + 新入场：旧条目必须带原车道，不能整体上移。
    std::vector<LaneInput> epoch2 = {
        Scrolling(1.0, 300.0f), Scrolling(2.0, 300.0f), Scrolling(10.0, 300.0f),
    };
    epoch2[0].fixedLane = first[1];
    epoch2[1].fixedLane = first[2];
    std::vector<int> second = planDanmakuLanes(epoch2, 20, D, W, true);
    assert(second[0] == 1 && second[1] == 2);
    assert(second[2] >= 0 && second[2] != 1 && second[2] != 2);

    // 3) 上次已丢弃（-1）的条目在窗口替换后即使空出道也不能中途冒出来。
    std::vector<LaneInput> dropped = {
        Scrolling(0.0, 300.0f), Scrolling(0.0, 300.0f), Scrolling(0.0, 300.0f),
    };
    std::vector<int> d = planDanmakuLanes(dropped, 2, D, W, true);
    assert(d[0] == 0 && d[1] == 1 && d[2] == -1);
    dropped[0].fixedLane = d[0];
    dropped[1].fixedLane = d[1];
    dropped[2].fixedLane = d[2];
    std::vector<int> d2 = planDanmakuLanes(dropped, 20, D, W, true);
    assert(d2[0] == 0 && d2[1] == 1 && d2[2] == -1);

    // 4) 固定弹幕独占整个显示时长内的车道；滚动条目也不能挤进固定条目占用的车道。
    std::vector<LaneInput> mixed;
    LaneInput top;
    top.start = 0.0;
    top.mode = 1;
    top.width = 100.0f;
    top.eligible = true;
    LaneInput bottom = top;
    bottom.mode = 2;
    mixed = {top, top, bottom, Scrolling(0.0, 100.0f)};
    std::vector<int> m = planDanmakuLanes(mixed, 6, D, W, true);
    assert(m[0] == 0);
    assert(m[1] == 1);
    assert(m[2] == 5);
    assert(m[3] == 2);

    // 5) 同一 key 的重复条目在窗口替换后按出现顺序各自沿用原车道。
    std::vector<LaneInput> dup = {Scrolling(0.0, 300.0f), Scrolling(0.0, 300.0f)};
    std::vector<int> l1 = planDanmakuLanes(dup, 6, D, W, true);
    assert(l1[0] == 0 && l1[1] == 1);
    std::vector<LaneInput> dup2 = {
        Scrolling(0.0, 300.0f), Scrolling(0.0, 300.0f), Scrolling(0.0, 300.0f),
    };
    dup2[0].fixedLane = l1[0];
    dup2[1].fixedLane = l1[1];
    std::vector<int> l2 = planDanmakuLanes(dup2, 6, D, W, true);
    assert(l2[0] == 0 && l2[1] == 1 && l2[2] == 2);

    // 6) 不防重叠的轮转模式与旧行为一致，-1 不占轮转序号。
    std::vector<LaneInput> rr = {
        Scrolling(0.0, 20.0f), Scrolling(0.1, 20.0f), Scrolling(0.2, 20.0f),
    };
    std::vector<int> r = planDanmakuLanes(rr, 2, D, W, false);
    assert(r[0] == 0 && r[1] == 1 && r[2] == 0);
    std::vector<LaneInput> rrFixed = {
        Scrolling(0.0, 20.0f), Scrolling(0.1, 20.0f), Scrolling(0.2, 20.0f),
        Scrolling(0.3, 20.0f),
    };
    rrFixed[0].fixedLane = 1;   // 旧条目仍占 1 道，轮转从下一位继续
    rrFixed[1].fixedLane = -1;  // 旧条目已丢弃，不占轮转序号
    std::vector<int> rf = planDanmakuLanes(rrFixed, 2, D, W, false);
    assert(rf[0] == 1 && rf[1] == -1 && rf[2] == 1 && rf[3] == 0);

    std::puts("native lanes: PASS");
    return 0;
}
