#pragma once

// 原生弹幕图形故障的纯分类/退避规则（不依赖 Windows 头，可离线测试）。
// 只有驱动重置/移除、D2D 目标丢弃属于可恢复设备错误；参数/内存/逻辑错误不吞。

#include <cstdint>

namespace bplayer {

enum class HResultKind {
    Ok = 0,
    Recoverable = 1,
    Failed = 2,
};

constexpr unsigned kMaxDeviceRebuildAttempts = 3;

inline HResultKind classifyHresult(long hr) {
    if (hr >= 0) return HResultKind::Ok;
    const std::uint32_t u = static_cast<std::uint32_t>(hr);
    switch (u) {
        case 0x887A0005u: // DXGI_ERROR_DEVICE_REMOVED
        case 0x887A0007u: // DXGI_ERROR_DEVICE_RESET
        case 0x8899000Cu: // D2DERR_RECREATE_TARGET
            return HResultKind::Recoverable;
        default:
            return HResultKind::Failed;
    }
}

// 首次故障后依次等待 100/250/500 ms；有界，不无限重建。
inline unsigned recoveryBackoffMs(unsigned attemptIndex) {
    static constexpr unsigned schedule[kMaxDeviceRebuildAttempts] = {100u, 250u, 500u};
    if (attemptIndex >= kMaxDeviceRebuildAttempts) attemptIndex = kMaxDeviceRebuildAttempts - 1;
    return schedule[attemptIndex];
}

}  // namespace bplayer
