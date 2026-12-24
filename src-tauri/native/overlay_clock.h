#pragma once

// 原生弹幕的平滑媒体时钟（纯算法，不依赖 Win32/D3D）。
//
// 设计边界：
// - 输入是异步到达的 mpv 媒体位置样本；显示节拍由渲染线程的 read(now) 决定。
// - 连续播放用上一次实际显示的位置为锚，按有效速率外推；样本残差只改变未来斜率，
//   不直接改写已经画过的位置。有效速率限制在基准速率 ±12%，所以仍单调前进。
// - 暂停冻结在最后一次 read 返回的位置；暂停初期的缓存补报/略滞后样本只吸收，
//   不会把画面弹回或推走。真实拖动的变化才重建暂停位置。
// - 没有新进度超过 extrapolationLimitSeconds 后冻结；mpv 250ms 样本 + 抖动在默认
//   0.75s 限制内，不会周期性停顿。停滞/长时间断样恢复时直接重同步并计一次不连续。
// - 一个实例只给一个消费者（渲染线程）调用 read()；reset() 仅在隐藏/停止后的新会话使用。

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace bplayer {

struct PlaybackSample {
    double positionSeconds;
    double observedSeconds; // 单调时钟；同一 origin 的到达时间
    double rate;            // > 0
    bool playing;
    double durationSeconds; // 0 表示未知
};

struct ClockUpdate {
    bool discontinuity = false;
    bool stalled = false;
};

class PlaybackClock {
public:
    explicit PlaybackClock(double extrapolationLimitSeconds = 0.75)
        : extrapolationLimit_(extrapolationLimitSeconds > 0.0 ? extrapolationLimitSeconds : 0.75) {}

    void reset() {
        hasSample_ = false;
        playing_ = false;
        stalled_ = false;
        discontinuities_ = 0;
        lastObserved_ = 0.0;
        lastProgressObserved_ = 0.0;
        lastRawPos_ = 0.0;
        baseRate_ = 1.0;
        effectiveRate_ = 0.0;
        modelPos_ = 0.0;
        modelTime_ = 0.0;
        hasReturned_ = false;
        lastReturned_ = 0.0;
        lastReturnTime_ = 0.0;
        pauseOriginObserved_ = 0.0;
        pauseOriginRaw_ = 0.0;
        pauseAnchorPos_ = 0.0;
        duration_ = 0.0;
    }

    ClockUpdate update(const PlaybackSample& s) {
        if (!std::isfinite(s.observedSeconds) || !std::isfinite(s.positionSeconds) ||
            !std::isfinite(s.rate) || s.rate <= 0.0) {
            return {false, stalled_};
        }
        if (!hasSample_) return startSession(s);
        if (!(s.observedSeconds > lastObserved_)) {
            // 旧/重复时间戳样本不能覆盖新位置；迟到排队样本也不是 seek。
            return {false, stalled_};
        }

        const double observed = s.observedSeconds;
        const double prevObserved = lastObserved_;
        const bool wasPlaying = playing_;
        const bool wasStalled = stalled_;
        const double prevProgress = lastProgressObserved_;
        const double prevRaw = lastRawPos_;
        const double prevRate = baseRate_;

        if (s.durationSeconds > 0.0 && std::isfinite(s.durationSeconds)) duration_ = s.durationSeconds;
        else if (s.durationSeconds == 0.0) duration_ = 0.0;

        if (!s.playing) {
            if (!wasPlaying) return pausedSample(s);
            return enterPause(s);
        }

        if (!wasPlaying) return resumeSample(s);

        // 旧的预测只推进到本次样本到达时刻；之后的有效斜率只影响未来。
        advanceModel(observed);
        double predicted = modelPos_;

        const bool rateChanged = std::fabs(s.rate - prevRate) > 1e-9;
        const bool sameRaw = std::fabs(s.positionSeconds - prevRaw) <= 1e-9;
        if (sameRaw && !rateChanged) {
            // mpv 的重复原始位置可能只是本拍没更新；不要拿它当残差纠偏。
            lastObserved_ = observed;
            lastRawPos_ = s.positionSeconds;
            if (observed - prevProgress > extrapolationLimit_ + 1e-9) {
                stalled_ = true;
                effectiveRate_ = 0.0;
            }
            return {false, stalled_};
        }

        const bool gapExpired = (observed - prevObserved) > extrapolationLimit_ + 1e-9;
        if (wasStalled || gapExpired) {
            // 断样恢复：从真实新位置重同步，不把断档期间误当连续漂移慢慢追。
            return resyncPlaying(s);
        }

        if (rateChanged && hasReturned_ && lastReturnTime_ <= observed + 1e-9) {
            // 新斜率从最近一次实际读取锚点生效；不追溯已经显示的更早区间。
            const double elapsed = std::max(0.0, observed - lastReturnTime_);
            modelPos_ = lastReturned_ + s.rate * elapsed;
            clampToDuration();
            modelTime_ = observed;
            predicted = modelPos_;
        }

        const double residual = s.positionSeconds - predicted;
        const double tolerance = std::max(0.20, 0.18 * std::max(prevRate, s.rate));
        if (std::fabs(residual) > tolerance) return resyncPlaying(s);

        playing_ = true;
        stalled_ = false;
        baseRate_ = s.rate;
        // 每 0.5 秒纠完当前残差；只允许 ±12% 基准速率的斜率修正，单步仍向前。
        const double horizon = 0.50;
        const double maxCorrection = 0.12 * s.rate;
        const double correction = std::max(-maxCorrection, std::min(maxCorrection, residual / horizon));
        effectiveRate_ = std::max(0.05 * s.rate, s.rate + correction);
        modelPos_ = predicted;
        modelTime_ = observed;
        lastObserved_ = observed;
        lastProgressObserved_ = observed;
        lastRawPos_ = s.positionSeconds;
        return {false, false};
    }

    double read(double nowSeconds) {
        if (!hasSample_ || !std::isfinite(nowSeconds)) return hasReturned_ ? lastReturned_ : modelPos_;
        if (nowSeconds > modelTime_) {
            const double deadline = lastProgressObserved_ + extrapolationLimit_;
            if (playing_ && !stalled_ && nowSeconds > deadline + 1e-12) {
                // 到 deadline 为止仍可外推；超过后停在有界位置并标停滞。
                stalled_ = true;
                effectiveRate_ = 0.0;
            }
            advanceModel(nowSeconds);
            lastReturned_ = modelPos_;
            lastReturnTime_ = nowSeconds;
            hasReturned_ = true;
            return lastReturned_;
        }
        if (nowSeconds >= modelTime_ - 1e-12) {
            lastReturned_ = modelPos_;
            lastReturnTime_ = nowSeconds;
            hasReturned_ = true;
        }
        return hasReturned_ ? lastReturned_ : modelPos_;
    }

    bool hasSample() const { return hasSample_; }
    bool isStalled() const { return stalled_; }
    unsigned long long discontinuities() const { return discontinuities_; }

private:
    ClockUpdate startSession(const PlaybackSample& s) {
        hasSample_ = true;
        playing_ = s.playing;
        stalled_ = false;
        lastObserved_ = s.observedSeconds;
        lastProgressObserved_ = s.observedSeconds;
        lastRawPos_ = s.positionSeconds;
        baseRate_ = s.rate;
        effectiveRate_ = s.playing ? s.rate : 0.0;
        modelPos_ = s.positionSeconds;
        modelTime_ = s.observedSeconds;
        hasReturned_ = true;
        lastReturned_ = s.positionSeconds;
        lastReturnTime_ = s.observedSeconds;
        pauseOriginObserved_ = s.observedSeconds;
        pauseOriginRaw_ = s.positionSeconds;
        pauseAnchorPos_ = s.positionSeconds;
        duration_ = (s.durationSeconds > 0.0 && std::isfinite(s.durationSeconds)) ? s.durationSeconds : 0.0;
        clampToDuration();
        return {false, false};
    }

    void clampToDuration() {
        if (duration_ > 0.0 && modelPos_ > duration_) modelPos_ = duration_;
        if (modelPos_ < 0.0) modelPos_ = 0.0;
    }

    void advanceModel(double t) {
        if (!hasSample_ || t <= modelTime_) return;
        if (playing_ && !stalled_ && effectiveRate_ > 0.0) {
            const double deadline = lastProgressObserved_ + extrapolationLimit_;
            const double end = std::min(t, deadline);
            if (end > modelTime_) {
                modelPos_ += effectiveRate_ * (end - modelTime_);
                clampToDuration();
            }
        }
        modelTime_ = t;
    }

    ClockUpdate enterPause(const PlaybackSample& s) {
        const double predicted = modelPos_;
        const double frozenCandidate = hasReturned_ ? lastReturned_ : predicted;
        const double rawResidual = s.positionSeconds - predicted;
        const double tolerance = std::max(0.20, 0.18 * baseRate_);
        const bool pauseCarriesSeek = std::fabs(rawResidual) > tolerance;
        playing_ = false;
        stalled_ = false;
        baseRate_ = s.rate;
        effectiveRate_ = 0.0;
        const double frozen = pauseCarriesSeek ? s.positionSeconds : frozenCandidate;
        modelPos_ = frozen;
        clampToDuration();
        modelTime_ = s.observedSeconds;
        lastReturned_ = frozen;
        lastReturnTime_ = s.observedSeconds;
        hasReturned_ = true;
        pauseOriginObserved_ = s.observedSeconds;
        pauseOriginRaw_ = s.positionSeconds;
        pauseAnchorPos_ = frozen;
        lastObserved_ = s.observedSeconds;
        lastRawPos_ = s.positionSeconds;
        lastProgressObserved_ = s.observedSeconds;
        if (pauseCarriesSeek) ++discontinuities_;
        return {pauseCarriesSeek, false};
    }

    ClockUpdate pausedSample(const PlaybackSample& s) {
        const double observed = s.observedSeconds;
        lastObserved_ = observed;
        lastRawPos_ = s.positionSeconds;
        const double delta = s.positionSeconds - pauseOriginRaw_;
        const double elapsed = observed - pauseOriginObserved_;
        // 一个缓存刷新窗内：前向有界补报与略滞后的旧样本都只吸收，不推动冻结画面。
        const double forwardBound = extrapolationLimit_ * baseRate_;
        const double backwardBound = std::max(0.15, 0.25 * baseRate_);
        const bool inWindow = elapsed <= extrapolationLimit_ + 1e-9;
        if (inWindow && delta <= forwardBound + 1e-9 && delta >= -backwardBound - 1e-9) {
            return {false, false};
        }
        // 暂停期间真实拖动：立即成为新的冻结位置，并从新位置重新计算缓存吸收窗。
        ++discontinuities_;
        modelPos_ = s.positionSeconds;
        clampToDuration();
        modelTime_ = observed;
        lastReturned_ = modelPos_;
        lastReturnTime_ = observed;
        hasReturned_ = true;
        pauseAnchorPos_ = modelPos_;
        pauseOriginObserved_ = observed;
        pauseOriginRaw_ = s.positionSeconds;
        lastProgressObserved_ = observed;
        stalled_ = false;
        effectiveRate_ = 0.0;
        baseRate_ = s.rate;
        return {true, false};
    }

    ClockUpdate resumeSample(const PlaybackSample& s) {
        const double observed = s.observedSeconds;
        const double frozen = pauseAnchorPos_;
        const double tolerance = std::max(0.25, 0.20 * s.rate);
        if (std::fabs(s.positionSeconds - frozen) > tolerance) {
            // 暂停时未收到、恢复时直接跳到远处的真实位置（如重播回 0）。
            return resyncPlaying(s);
        }
        // 正常恢复：从最后显示位置按新速率继续；忽略等待期间，也不因原始值略滞后回拉。
        playing_ = true;
        stalled_ = false;
        baseRate_ = s.rate;
        effectiveRate_ = s.rate;
        modelPos_ = frozen;
        clampToDuration();
        modelTime_ = observed;
        lastReturned_ = modelPos_;
        lastReturnTime_ = observed;
        hasReturned_ = true;
        lastObserved_ = observed;
        lastProgressObserved_ = observed;
        lastRawPos_ = s.positionSeconds;
        return {false, false};
    }

    ClockUpdate resyncPlaying(const PlaybackSample& s) {
        ++discontinuities_;
        playing_ = true;
        stalled_ = false;
        baseRate_ = s.rate;
        effectiveRate_ = s.rate;
        modelPos_ = s.positionSeconds;
        clampToDuration();
        modelTime_ = s.observedSeconds;
        lastReturned_ = modelPos_;
        lastReturnTime_ = s.observedSeconds;
        hasReturned_ = true;
        lastObserved_ = s.observedSeconds;
        lastProgressObserved_ = s.observedSeconds;
        lastRawPos_ = s.positionSeconds;
        return {true, false};
    }

    double extrapolationLimit_ = 0.75;
    bool hasSample_ = false;
    bool playing_ = false;
    bool stalled_ = false;
    unsigned long long discontinuities_ = 0;
    double lastObserved_ = 0.0;
    double lastProgressObserved_ = 0.0;
    double lastRawPos_ = 0.0;
    double baseRate_ = 1.0;
    double effectiveRate_ = 0.0;
    double modelPos_ = 0.0;
    double modelTime_ = 0.0;
    bool hasReturned_ = false;
    double lastReturned_ = 0.0;
    double lastReturnTime_ = 0.0;
    double pauseOriginObserved_ = 0.0;
    double pauseOriginRaw_ = 0.0;
    double pauseAnchorPos_ = 0.0;
    double duration_ = 0.0;
};

}  // namespace bplayer
