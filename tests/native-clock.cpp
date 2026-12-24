// 纯算法回归：原生媒体时钟的抖动吸收、暂停冻结、恢复、倍速、真实跳转与停滞保护。
// 不依赖 Win32/D3D；MSVC 只编译普通 C++17。
#include "overlay_clock.h"
#include "overlay_recovery.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

using bplayer::ClockUpdate;
using bplayer::PlaybackClock;
using bplayer::PlaybackSample;

static int g_checks = 0;

static void check(bool ok, const char* what, int line) {
    ++g_checks;
    if (!ok) {
        std::fprintf(stderr, "FAIL line %d: %s\n", line, what);
        std::exit(1);
    }
}
#define CHECK(expr) check((expr), #expr, __LINE__)

static bool near(double a, double b, double tol = 1e-6) {
    return std::fabs(a - b) <= tol;
}

static PlaybackSample sample(double pos, double obs, double rate, bool playing) {
    return PlaybackSample{pos, obs, rate, playing, 0.0};
}

// ①/②：1x/0.5x/2x/3x 每 250ms 样本、到达抖动 0–40ms；以 240Hz 读取。
// 位置对应名义采样时刻，到达时刻带抖动：迟到样本会产生负残差，应被渐进吸收。
static void testRatesAndJitter(double rate, int count, double period, int jitterPattern,
                               double maxSteadyDeviation, double* outMaxDeviation) {
    struct Arrival {
        double obs;
        double pos;
    };
    std::vector<Arrival> arrivals;
    const double jitter[] = {0.0, 0.04, 0.01, 0.025, 0.0, 0.015, 0.035, 0.005, 0.02, 0.03};
    for (int i = 0; i < count; ++i) {
        double nominal = i * period;
        double jitterValue = jitterPattern ? jitter[i % 10] * (period < 0.1 ? 0.2 : 1.0) : 0.0;
        if (i == 0) jitterValue = 0.0;
        arrivals.push_back({nominal + jitterValue, nominal * rate});
    }
    PlaybackClock clock;
    const double readDt = 1.0 / 240.0;
    const double endTime = arrivals.back().obs + 0.5;
    double now = 0.0;
    double prevValue = 0.0, prevNow = 0.0;
    bool havePrev = false;
    size_t next = 0;
    double maxDev = 0.0;
    int monotonicChecked = 0;
    double valueAtLastArrival = 0.0;
    bool capturedLast = false;
    while (now <= endTime + 1e-12) {
        while (next < arrivals.size() && arrivals[next].obs <= now + 1e-12) {
            ClockUpdate u = clock.update(sample(arrivals[next].pos, arrivals[next].obs, rate, true));
            CHECK(!u.discontinuity);
            CHECK(!u.stalled);
            ++next;
        }
        double value = clock.read(now);
        CHECK(std::isfinite(value));
        if (next == arrivals.size() && !capturedLast) {
            valueAtLastArrival = value;
            capturedLast = true;
        }
        if (havePrev) {
            double inc = value - prevValue;
            double nominalInc = rate * (now - prevNow);
            CHECK(inc >= -1e-9); // 不倒退
            CHECK(inc > 0.0);    // 播放中不冻结
            if (now > 0.8 && now < endTime - 0.75) {
                CHECK(!clock.isStalled());
                double dev = std::fabs(inc / nominalInc - 1.0);
                maxDev = std::max(maxDev, dev);
                CHECK(dev <= maxSteadyDeviation);
                ++monotonicChecked;
            }
        }
        prevValue = value;
        prevNow = now;
        havePrev = true;
        now += readDt;
    }
    CHECK(next == arrivals.size());
    CHECK(monotonicChecked > 500);
    CHECK(capturedLast);
    CHECK(std::fabs(valueAtLastArrival - arrivals.back().pos) < std::max(0.12, rate * 0.06));
    CHECK(clock.discontinuities() == 0);
    if (outMaxDeviation) *outMaxDeviation = maxDev;
}

static void testRatesAndHighFrequency() {
    double lowDev = 0.0;
    testRatesAndJitter(1.0, 121, 0.25, 1, 0.20, &lowDev);
    testRatesAndJitter(0.5, 121, 0.25, 1, 0.20, nullptr);
    testRatesAndJitter(2.0, 121, 0.25, 1, 0.20, nullptr);
    testRatesAndJitter(3.0, 121, 0.25, 1, 0.20, nullptr);
    double highDev = 1.0;
    testRatesAndJitter(1.0, 601, 0.05, 1, 0.06, &highDev);
    CHECK(highDev < lowDev);
    CHECK(highDev < 0.06);
}

// ③：observed 非递增（乱序/同时间戳）整条忽略；重复原始位置不是新的进度。
static void testStaleAndReorderedIgnored() {
    PlaybackClock c;
    CHECK(!c.update(sample(5.0, 1.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(1.0), 5.0));
    ClockUpdate stale = c.update(sample(100.0, 0.9, 1.0, true));
    CHECK(!stale.discontinuity);
    CHECK(!stale.stalled);
    CHECK(near(c.read(1.0), 5.0));
    ClockUpdate sameStamp = c.update(sample(120.0, 1.0, 1.0, true));
    CHECK(!sameStamp.discontinuity);
    CHECK(near(c.read(1.1), 5.1, 1e-5));
    ClockUpdate older = c.update(sample(-50.0, 0.5, 3.0, false));
    CHECK(!older.discontinuity);
    CHECK(near(c.read(1.2), 5.2, 1e-5));
    ClockUpdate fresh = c.update(sample(5.6, 1.5, 1.0, true));
    CHECK(!fresh.discontinuity);
    CHECK(near(c.read(1.5), 5.5, 1e-4));
    CHECK(c.discontinuities() == 0);
}

// ④/⑤：播放中暂停冻结在最后 read；暂停后缓存补报（小幅前向、略微滞后）不得推动画面。
static void testPauseFreezesLastReadAndIgnoresCacheReports() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.1), 0.1));
    CHECK(!c.update(sample(0.25, 0.25, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.28), 0.28));
    const double lastShown = c.read(0.28);
    ClockUpdate paused = c.update(sample(0.32, 0.30, 1.0, false));
    CHECK(!paused.discontinuity);
    CHECK(near(c.read(0.30), lastShown));
    CHECK(near(c.read(0.50), lastShown));
    // 暂停后 mpv 仍可能送出一拍缓存进度：前向小补报只更新内部参考。
    CHECK(!c.update(sample(0.40, 0.35, 1.0, false)).discontinuity);
    CHECK(near(c.read(0.40), lastShown));
    CHECK(!c.update(sample(0.45, 0.55, 1.0, false)).discontinuity);
    CHECK(near(c.read(0.56), lastShown));
    // 比最后画面略滞后的旧样本也不能把冻结画面拉回去。
    CHECK(!c.update(sample(0.20, 0.60, 1.0, false)).discontinuity);
    CHECK(near(c.read(0.70), lastShown));
    CHECK(c.discontinuities() == 0);
}

// ⑥：暂停期间真实向后/大幅向前拖动立即成为新的冻结位置。
static void testPauseSeekIsImmediate() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.28), 0.28));
    CHECK(!c.update(sample(0.32, 0.30, 1.0, false)).discontinuity);
    CHECK(near(c.read(0.50), 0.28));
    ClockUpdate forward = c.update(sample(2.0, 0.55, 1.0, false));
    CHECK(forward.discontinuity);
    CHECK(near(c.read(0.60), 2.0));
    ClockUpdate backward = c.update(sample(0.5, 0.70, 1.0, false));
    CHECK(backward.discontinuity);
    CHECK(near(c.read(0.75), 0.5));
    ClockUpdate largeForward = c.update(sample(50.0, 0.85, 1.0, false));
    CHECK(largeForward.discontinuity);
    CHECK(near(c.read(1.0), 50.0));
    CHECK(c.discontinuities() == 3);
}

// ⑦：恢复首帧从冻结位置继续，不倒退也不补算等待期间；原始值略偏后也不能拉回。
static void testResumeFromFrozenWithoutReplay() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.28), 0.28));
    CHECK(!c.update(sample(0.32, 0.30, 1.0, false)).discontinuity);
    const double frozen = c.read(0.50);
    CHECK(near(frozen, 0.28));
    // 暂停两秒期间不调用 read。恢复样本原始值稍微落后于冻结值。
    ClockUpdate resumed = c.update(sample(0.24, 2.0, 1.0, true));
    CHECK(!resumed.discontinuity);
    double first = c.read(2.0);
    CHECK(first >= frozen - 1e-9);
    CHECK(near(first, frozen));
    double second = c.read(2.01);
    CHECK(second >= first - 1e-9);
    CHECK(second - frozen <= 1.5 * 0.01 + 1e-9);
    double prev = second;
    // 后续样本体现真实媒体恢复推进（从 0.24 起向前），仍不得回退。
    for (int i = 1; i <= 12; ++i) {
        double obs = 2.0 + i * 0.25;
        double pos = 0.24 + i * 0.25;
        ClockUpdate u = c.update(sample(pos, obs, 1.0, true));
        CHECK(!u.discontinuity);
        double v = c.read(obs);
        CHECK(v >= prev - 1e-9);
        CHECK(v > prev);
        prev = v;
    }
    CHECK(prev > frozen + 1.5);
}

// ⑧：连续段小幅采样偏差只以限量斜率修正，不把位置直接跳到原始值。
static void testSmallBiasGradualCorrection() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.0), 0.0));
    ClockUpdate ahead = c.update(sample(0.30, 0.25, 1.0, true));
    CHECK(!ahead.discontinuity);
    double atArrival = c.read(0.25);
    CHECK(near(atArrival, 0.25, 1e-6)); // 不允许直接跳到 0.30
    CHECK(atArrival < 0.30 - 0.04);
    double prevValue = atArrival, prevTime = 0.25;
    double prevRaw = 0.30;
    for (int i = 2; i <= 12; ++i) {
        double obs = i * 0.25;
        double raw = 0.30 + (obs - 0.25);
        ClockUpdate u = c.update(sample(raw, obs, 1.0, true));
        CHECK(!u.discontinuity);
        double v = c.read(obs);
        double inc = v - prevValue;
        CHECK(inc > 0.0);
        // 每 250ms 输出只以有限斜率追赶，不能把残差一次跳完。
        CHECK(inc / (obs - prevTime) <= 1.125);
        CHECK(inc / (obs - prevTime) >= 0.875);
        prevValue = v;
        prevTime = obs;
        prevRaw = raw;
    }
    CHECK(std::fabs(prevRaw - prevValue) < 0.035);
    CHECK(c.discontinuities() == 0);
    CHECK(!c.isStalled());
}

// 播放中换速：在最近读取/样本时刻换斜率，不把新速率追溯应用到已经画过的区间。
static void testRateChangeAtAnchor() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    for (int i = 1; i <= 24; ++i) CHECK(near(c.read(i * 0.01), i * 0.01, 1e-9));
    // 1x -> 2x：每次读取紧贴样本到达；新速率从最近读取锚点开始生效。
    ClockUpdate faster = c.update(sample(0.25, 0.25, 2.0, true));
    CHECK(!faster.discontinuity);
    double fastStart = c.read(0.25);
    CHECK(fastStart >= 0.24 && fastStart <= 0.27);
    CHECK(fastStart < 0.30); // 没有把 2x 从旧样本 0.1 秒处追溯应用
    double at45 = c.read(0.45);
    CHECK(at45 > 0.60 && at45 < 0.70);
    for (int i = 46; i <= 74; ++i) c.read(i * 0.01);
    // 2x -> 0.5x：到 0.75 秒的原始位置符合旧的 2x 推进，之后只走新斜率。
    ClockUpdate slower = c.update(sample(1.25, 0.75, 0.5, true));
    CHECK(!slower.discontinuity);
    double slowStart = c.read(0.75);
    CHECK(slowStart > 1.15 && slowStart < 1.28);
    double before = c.read(0.75);
    double after = c.read(0.85);
    double inc = after - before;
    CHECK(inc > 0.045 && inc < 0.060); // 0.1s × 0.5x，加有界修正
    CHECK(c.discontinuities() == 0);
}

// ⑨：超出容忍的小采样误差是真实 seek：立即落到新位置并计数。
static void testRealSeeksTriggerDiscontinuity() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.1), 0.1));
    ClockUpdate fwd = c.update(sample(10.0, 0.25, 1.0, true));
    CHECK(fwd.discontinuity);
    CHECK(near(c.read(0.25), 10.0));
    ClockUpdate back = c.update(sample(2.0, 0.50, 1.0, true));
    CHECK(back.discontinuity);
    CHECK(near(c.read(0.50), 2.0));
    CHECK(c.discontinuities() == 2);
}

// ⑩：0.75 秒无新样本后冻结在封顶外推位置，不无限飞；恢复后重同步。
static void testLossFreezeAndResync() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.0), 0.0));
    CHECK(!c.update(sample(0.25, 0.25, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.25), 0.25));
    CHECK(near(c.read(0.5), 0.5));
    CHECK(near(c.read(0.75), 0.75));
    CHECK(near(c.read(1.0), 1.0));
    double capped = c.read(1.2);
    CHECK(near(capped, 1.0));
    CHECK(c.isStalled());
    CHECK(near(c.read(5.0), capped));
    ClockUpdate resync = c.update(sample(1.25, 1.25, 1.0, true));
    CHECK(resync.discontinuity);
    CHECK(!resync.stalled);
    CHECK(!c.isStalled());
    CHECK(near(c.read(1.25), 1.25));
    CHECK(c.discontinuities() == 1);
}

// 正常每 250ms 的重复原始值不能过早判停滞；超过阈值才停，恢复更新时重建锚点。
static void testRepeatedRawDoesNotPrematurelyStall() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).stalled);
    CHECK(near(c.read(0.25), 0.25));
    CHECK(!c.update(sample(0.0, 0.25, 1.0, true)).stalled);
    CHECK(!c.isStalled());
    CHECK(near(c.read(0.50), 0.50));
    CHECK(!c.update(sample(0.0, 0.50, 1.0, true)).stalled);
    CHECK(!c.isStalled());
    CHECK(near(c.read(0.7), 0.7));
    CHECK(!c.update(sample(0.0, 0.75, 1.0, true)).stalled);
    CHECK(!c.isStalled());
    ClockUpdate stalled = c.update(sample(0.0, 0.76, 1.0, true));
    CHECK(stalled.stalled);
    CHECK(c.isStalled());
    double frozen = c.read(1.0);
    CHECK(near(frozen, c.read(2.0)));
    ClockUpdate recovered = c.update(sample(0.85, 0.80, 1.0, true));
    CHECK(recovered.discontinuity);
    CHECK(!recovered.stalled);
    CHECK(!c.isStalled());
    CHECK(c.read(0.80) > frozen);
}

// ⑪：reset 清除会话/计数/停滞状态，下一条样本像首次样本一样接受。
static void testResetClearsSession() {
    PlaybackClock c;
    CHECK(!c.update(sample(0.0, 0.0, 1.0, true)).discontinuity);
    CHECK(near(c.read(0.5), 0.5));
    CHECK(c.update(sample(100.0, 1.5, 1.0, true)).discontinuity);
    c.reset();
    CHECK(near(c.read(100.0), 0.0));
    CHECK(!c.isStalled());
    CHECK(c.discontinuities() == 0);
    ClockUpdate fresh = c.update(sample(50.0, 10.0, 2.0, true));
    CHECK(!fresh.discontinuity);
    CHECK(!fresh.stalled);
    CHECK(near(c.read(10.0), 50.0));
    CHECK(near(c.read(10.25), 50.5));
    c.reset();
    CHECK(c.discontinuities() == 0);
}

// 图形故障分类只认可恢复设备错误；退避有界。
static void testRecoveryClassificationAndBackoff() {
    using bplayer::classifyHresult;
    using bplayer::HResultKind;
    using bplayer::recoveryBackoffMs;
    CHECK(classifyHresult(0) == HResultKind::Ok);
    CHECK(classifyHresult(0x00000001L) == HResultKind::Ok);
    CHECK(classifyHresult(static_cast<long>(0x887A0005u)) == HResultKind::Recoverable);
    CHECK(classifyHresult(static_cast<long>(0x887A0007u)) == HResultKind::Recoverable);
    CHECK(classifyHresult(static_cast<long>(0x8899000Cu)) == HResultKind::Recoverable);
    CHECK(classifyHresult(static_cast<long>(0x8007000Eu)) == HResultKind::Failed);
    CHECK(classifyHresult(static_cast<long>(0x80004005u)) == HResultKind::Failed);
    CHECK(classifyHresult(static_cast<long>(0x887A0001u)) == HResultKind::Failed);
    CHECK(recoveryBackoffMs(0) == 100);
    CHECK(recoveryBackoffMs(1) == 250);
    CHECK(recoveryBackoffMs(2) == 500);
    CHECK(recoveryBackoffMs(99) == 500);
}

int main() {
    testRatesAndHighFrequency();
    testStaleAndReorderedIgnored();
    testPauseFreezesLastReadAndIgnoresCacheReports();
    testPauseSeekIsImmediate();
    testResumeFromFrozenWithoutReplay();
    testSmallBiasGradualCorrection();
    testRateChangeAtAnchor();
    testRealSeeksTriggerDiscontinuity();
    testLossFreezeAndResync();
    testRepeatedRawDoesNotPrematurelyStall();
    testResetClearsSession();
    testRecoveryClassificationAndBackoff();
    std::printf("native clock cases: PASS (%d checks)\n", g_checks);
    return 0;
}
