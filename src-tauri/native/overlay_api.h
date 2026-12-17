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

#ifdef __cplusplus
extern "C" {
#endif

__declspec(dllexport) void* bplayer_overlay_create(uintptr_t hwnd, char* errbuf, int errlen);
__declspec(dllexport) void bplayer_overlay_destroy(void* handle);
__declspec(dllexport) void bplayer_overlay_set_queue(void* handle, const BplayerOverlayItem* items, uint32_t count);
__declspec(dllexport) void bplayer_overlay_set_style(
    void* handle,
    float font_size,
    float opacity,
    float speed_seconds,
    float margin_top,
    float margin_bottom,
    uint32_t modes_mask,
    int anti_overlap);
__declspec(dllexport) void bplayer_overlay_resize(void* handle, int width, int height);
__declspec(dllexport) void bplayer_overlay_sync(
    void* handle,
    double time,
    int playing,
    double rate,
    int active);

#ifdef __cplusplus
}
#endif
