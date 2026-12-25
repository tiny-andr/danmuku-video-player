#pragma once

#include <stdint.h>

// 原生弹幕覆盖层的 C ABI。C++ 实现与 Rust 侧 native_danmaku.rs 共用这份布局。
// text 是 UTF-16 代码单元，不要求以 0 结尾（text_len 为准）；调用返回后即可释放。
typedef struct BplayerOverlayItem {
    const uint16_t* text;
    uint32_t text_len;
    uint32_t mode;       // 0 滚动 / 1 顶部 / 2 底部
    uint32_t color;      // 0xRRGGBB
    uint32_t reserved;
    double start;        // 媒体时间，秒
} BplayerOverlayItem;

// 与 Rust MAX_ITEMS / MAX_TEXT_UNITS / MAX_TOTAL_UNITS 保持一致；超限有界拒绝，不截尾冒充完整。
#define BPLAYER_OVERLAY_MAX_ITEMS 200000u
#define BPLAYER_OVERLAY_MAX_TEXT_UNITS 512u
#define BPLAYER_OVERLAY_MAX_TOTAL_UNITS 8000000u

// 轻量健康统计（固定大小 POD）。通过 bplayer_overlay_get_stats 按需读取，渲染循环不调用 IPC。
// status: 0 正常 / 1 设备恢复中 / 2 恢复耗尽后的错误（需新的样式/队列/尺寸刺激再试）。
typedef struct BplayerOverlayStats {
    uint32_t struct_size;
    uint32_t status;
    uint32_t frame_limit_fps; // 0 = 跟随显示器
    uint32_t reserved;
    uint64_t frames;              // 已尝试提交的帧数（含呈现失败）
    uint64_t frames_with_content;
    uint64_t last_active;         // 最近一帧在屏候选条数
    double interval_p50_ms;
    double interval_p95_ms;
    uint64_t queue_generation;
    uint64_t layout_generation;
    uint64_t layout_builds;
    uint64_t layout_cancelled;
    uint64_t device_rebuilds;     // 成功重建次数
    uint64_t dropped_samples;     // 同步样本队列满时丢弃的最旧样本数
    int32_t last_hr;
    uint32_t accepted_items;      // 当前/最近已发布时间轴接受的条数
    uint64_t rejected_no_lane;
    uint64_t rejected_invalid;
    uint64_t rejected_too_wide;
    uint64_t stored_items;
    uint64_t requested_items;
    uint64_t present_failures;
} BplayerOverlayStats;

#ifdef __cplusplus
extern "C" {
#endif

__declspec(dllexport) void* bplayer_overlay_create(uintptr_t hwnd, char* errbuf, int errlen);
__declspec(dllexport) void bplayer_overlay_destroy(void* handle);
// items 只在调用期间借用；实现复制文本。接受最多 BPLAYER_OVERLAY_MAX_ITEMS 条。
__declspec(dllexport) void bplayer_overlay_set_queue(void* handle, const BplayerOverlayItem* items, uint32_t count);
__declspec(dllexport) void bplayer_overlay_set_style(
    void* handle,
    float font_size,
    float opacity,
    float speed_seconds,
    float margin_top,
    float margin_bottom,
    uint32_t modes_mask,
    int anti_overlap,
    int outline_enabled,
    float outline_strength, // 物理倍率 0.375..0.75，0.75 为允许的最大强度（默认，对应界面100%）；关闭时忽略强度
    int projection45);      // 斜45度硬投影（右下），与 outline_enabled 互斥；为 1 时轮廓半径按 0 处理
__declspec(dllexport) void bplayer_overlay_resize(void* handle, int width, int height);
// time 为媒体秒；sync 进入时抓单调到达时间，不直接覆盖渲染锚点。active=false 清样本会话。
__declspec(dllexport) void bplayer_overlay_sync(
    void* handle,
    double time,
    int playing,
    double rate,
    int active);
// fps 允许 0/60/120/144/165/240；0 默认跟随显示器，其他值有界回落 0。
__declspec(dllexport) void bplayer_overlay_set_frame_limit(void* handle, uint32_t fps);
__declspec(dllexport) void bplayer_overlay_get_stats(void* handle, BplayerOverlayStats* out);

#ifdef __cplusplus
}
#endif
