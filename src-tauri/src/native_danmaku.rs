//! 原生弹幕覆盖层（DirectComposition + Direct2D + DirectWrite）。
//!
//! 前端负责屏蔽/同文去重/每秒密度并把整份已过滤列表、样式与 mpv 媒体时钟样本交给原生层。
//! 后台线程测量并生成不可变时间轴；渲染线程用平滑时钟按显示器刷新提交，暂停冻结、真实 seek 才跳转。
//! 这样弹幕不再经过透明 WebView2 的合成路径，也不再依赖 Web 动画时钟。

use std::ffi::{c_char, c_int, c_void, CStr};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeItem {
    pub text: String,
    pub start: f64,
    #[serde(default)]
    pub mode: u32,
    #[serde(default = "default_color")]
    pub color: u32,
}

fn default_color() -> u32 {
    0xFFFFFF
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStyle {
    #[serde(default = "default_font_size")]
    pub font_size: f32,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default = "default_speed")]
    pub speed: f32,
    #[serde(default = "default_margin_top")]
    pub margin_top: f32,
    #[serde(default = "default_margin_bottom")]
    pub margin_bottom: f32,
    #[serde(default = "default_modes")]
    pub modes: Vec<u32>,
    #[serde(default = "default_true")]
    pub anti_overlap: bool,
    #[serde(default = "default_true")]
    pub outline_enabled: bool,
    #[serde(default = "default_outline_strength")]
    pub outline_strength: f32,
    /// 斜45度硬投影；与描边互斥，开启时 C++ 忽略 outline_enabled/outline_strength。
    #[serde(default)]
    pub projection45: bool,
}

fn default_font_size() -> f32 { 25.0 }
fn default_opacity() -> f32 { 1.0 }
fn default_speed() -> f32 { 20.0 }
// C++ 端按窗口高度比例使用这两个值（10px/75% 对应约 0.01/0.75）。
fn default_margin_top() -> f32 { 0.01 }
fn default_margin_bottom() -> f32 { 0.25 }
fn default_modes() -> Vec<u32> { vec![0, 1, 2] }
fn default_true() -> bool { true }
fn default_outline_strength() -> f32 { 0.75 }
fn normalize_outline_strength(value: f32) -> f32 {
    if value.is_finite() { value.clamp(0.375, 0.75) } else { 0.75 }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStats {
    pub status: String, // ok / recovering / error
    pub frame_limit_fps: u32,
    pub frames: u64,
    pub frames_with_content: u64,
    pub last_active: u64,
    pub interval_p50_ms: f64,
    pub interval_p95_ms: f64,
    pub queue_generation: u64,
    pub layout_generation: u64,
    pub layout_builds: u64,
    pub layout_cancelled: u64,
    pub device_rebuilds: u64,
    pub dropped_samples: u64,
    pub last_hr: String,
    pub accepted_items: u32,
    pub rejected_no_lane: u64,
    pub rejected_invalid: u64,
    pub rejected_too_wide: u64,
    pub stored_items: u64,
    pub requested_items: u64,
    pub present_failures: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    pub available: bool,
    pub reason: Option<String>,
    pub stats: Option<NativeStats>,
}

#[repr(C)]
struct BplayerOverlayItem {
    text: *const u16,
    text_len: u32,
    mode: u32,
    color: u32,
    reserved: u32,
    start: f64,
}

/// 与 `native/overlay_api.h::BplayerOverlayStats` 逐字段一致的 POD。
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct BplayerOverlayStatsC {
    struct_size: u32,
    status: u32,
    frame_limit_fps: u32,
    reserved: u32,
    frames: u64,
    frames_with_content: u64,
    last_active: u64,
    interval_p50_ms: f64,
    interval_p95_ms: f64,
    queue_generation: u64,
    layout_generation: u64,
    layout_builds: u64,
    layout_cancelled: u64,
    device_rebuilds: u64,
    dropped_samples: u64,
    last_hr: i32,
    accepted_items: u32,
    rejected_no_lane: u64,
    rejected_invalid: u64,
    rejected_too_wide: u64,
    stored_items: u64,
    requested_items: u64,
    present_failures: u64,
}

const ALLOWED_FRAME_LIMITS: [u32; 6] = [0, 60, 120, 144, 165, 240];

extern "C" {
    fn bplayer_overlay_create(hwnd: usize, errbuf: *mut c_char, errlen: c_int) -> *mut c_void;
    fn bplayer_overlay_destroy(handle: *mut c_void);
    fn bplayer_overlay_set_queue(handle: *mut c_void, items: *const BplayerOverlayItem, count: u32);
    fn bplayer_overlay_set_style(
        handle: *mut c_void,
        font_size: f32,
        opacity: f32,
        speed_seconds: f32,
        margin_top: f32,
        margin_bottom: f32,
        modes_mask: u32,
        anti_overlap: c_int,
        outline_enabled: c_int,
        outline_strength: f32,
        projection45: c_int,
    );
    fn bplayer_overlay_resize(handle: *mut c_void, width: c_int, height: c_int);
    fn bplayer_overlay_sync(
        handle: *mut c_void,
        time: f64,
        playing: c_int,
        rate: f64,
        active: c_int,
    );
    fn bplayer_overlay_set_frame_limit(handle: *mut c_void, fps: u32);
    fn bplayer_overlay_get_stats(handle: *mut c_void, out: *mut BplayerOverlayStatsC);
}

/// C++ 端对象由 `bplayer_overlay_destroy` 回收；Rust 只持有句柄。
pub struct Overlay {
    handle: *mut c_void,
}

// 句柄本身不访问 Rust 数据；C++ 内部所有跨线程状态都由自己的互斥量保护。
unsafe impl Send for Overlay {}

impl Overlay {
    pub fn create(hwnd: isize) -> Result<Self, String> {
        let mut err = [0i8; 512];
        let handle = unsafe {
            bplayer_overlay_create(hwnd as usize, err.as_mut_ptr(), err.len() as c_int)
        };
        if handle.is_null() {
            let message = unsafe { CStr::from_ptr(err.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            return Err(if message.is_empty() {
                "原生弹幕层初始化失败".to_string()
            } else {
                message
            });
        }
        Ok(Self { handle })
    }

    pub fn set_queue(&self, items: &[NativeItem]) {
        let prepared = prepare_items(items);
        let mut ffi: Vec<BplayerOverlayItem> = Vec::with_capacity(prepared.items.len());
        for &(start, len, mode, color, start_time) in &prepared.items {
            ffi.push(BplayerOverlayItem {
                text: unsafe { prepared.text.as_ptr().add(start) },
                text_len: len as u32,
                mode,
                color,
                reserved: 0,
                start: start_time,
            });
        }
        unsafe {
            bplayer_overlay_set_queue(
                self.handle,
                if ffi.is_empty() { std::ptr::null() } else { ffi.as_ptr() },
                ffi.len() as u32,
            );
        }
        // ffi 与 prepared 在调用返回后才释放：C++ 端在返回前已把文本拷贝走。
    }

    pub fn set_style(&self, style: &NativeStyle) {
        let mask = style_mask(&style.modes);
        unsafe {
            bplayer_overlay_set_style(
                self.handle,
                style.font_size,
                style.opacity,
                style.speed,
                style.margin_top,
                style.margin_bottom,
                mask,
                if style.anti_overlap { 1 } else { 0 },
                if style.outline_enabled { 1 } else { 0 },
                normalize_outline_strength(style.outline_strength),
                if style.projection45 { 1 } else { 0 },
            );
        }
    }

    pub fn resize(&self, width: i32, height: i32) {
        unsafe { bplayer_overlay_resize(self.handle, width.max(0), height.max(0)) };
    }

    pub fn sync(&self, time: f64, playing: bool, rate: f64, active: bool) {
        unsafe {
            bplayer_overlay_sync(
                self.handle,
                time,
                if playing { 1 } else { 0 },
                rate,
                if active { 1 } else { 0 },
            );
        }
    }

    /// 0 = 跟随显示器；有限帧上限由调用方先校验白名单。
    pub fn set_frame_limit(&self, fps: u32) {
        unsafe { bplayer_overlay_set_frame_limit(self.handle, fps) };
    }

    /// 读取固定大小健康 POD；不包含文本/路径，不触发渲染线程同步。
    pub fn stats(&self) -> NativeStats {
        let mut raw = BplayerOverlayStatsC::default();
        unsafe { bplayer_overlay_get_stats(self.handle, &mut raw) };
        let status = match raw.status {
            0 => "ok",
            1 => "recovering",
            2 => "error",
            _ => "unknown",
        };
        NativeStats {
            status: status.to_string(),
            frame_limit_fps: raw.frame_limit_fps,
            frames: raw.frames,
            frames_with_content: raw.frames_with_content,
            last_active: raw.last_active,
            interval_p50_ms: raw.interval_p50_ms,
            interval_p95_ms: raw.interval_p95_ms,
            queue_generation: raw.queue_generation,
            layout_generation: raw.layout_generation,
            layout_builds: raw.layout_builds,
            layout_cancelled: raw.layout_cancelled,
            device_rebuilds: raw.device_rebuilds,
            dropped_samples: raw.dropped_samples,
            last_hr: format!("0x{:08X}", raw.last_hr as u32),
            accepted_items: raw.accepted_items,
            rejected_no_lane: raw.rejected_no_lane,
            rejected_invalid: raw.rejected_invalid,
            rejected_too_wide: raw.rejected_too_wide,
            stored_items: raw.stored_items,
            requested_items: raw.requested_items,
            present_failures: raw.present_failures,
        }
    }
}

impl Drop for Overlay {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe { bplayer_overlay_destroy(self.handle) };
            self.handle = std::ptr::null_mut();
        }
    }
}

// 与 native/overlay_api.h 的 BPLAYER_OVERLAY_MAX_* 一致；单测锁住两端不漂移。
const MAX_ITEMS: usize = 200_000;
const MAX_TEXT_UNITS: usize = 512;
const MAX_TOTAL_UNITS: usize = 8_000_000;

struct PreparedQueue {
    /// UTF-16 单元连续存储；items 里的 start 是相对 text 的偏移。
    text: Vec<u16>,
    /// (start_offset, len, mode, color, start_time)
    items: Vec<(usize, usize, u32, u32, f64)>,
    /// 超出条数/总 UTF-16 预算而为保护内存丢弃的计数；正常 61k 片源恒为 0。
    truncated_items: usize,
    truncated_budget: usize,
}

fn flag_enabled(value: Option<&str>) -> bool {
    match value.map(|v| v.trim().to_ascii_lowercase()) {
        Some(v) if matches!(v.as_str(), "0" | "false" | "off" | "no") => false,
        _ => true,
    }
}

/// 默认开启；只有显式设置 `BPLAYER_NATIVE_DANMAKU=0/false/off/no` 才关闭（用于回退对照）。
pub fn enabled() -> bool {
    flag_enabled(std::env::var("BPLAYER_NATIVE_DANMAKU").ok().as_deref())
}

fn style_mask(modes: &[u32]) -> u32 {
    let mut mask = 0u32;
    for mode in modes {
        if *mode <= 2 {
            mask |= 1 << *mode;
        }
    }
    mask & 0x7
}

fn prepare_items(items: &[NativeItem]) -> PreparedQueue {
    let mut prepared = PreparedQueue {
        text: Vec::new(),
        items: Vec::new(),
        truncated_items: 0,
        truncated_budget: 0,
    };
    let keep = items.len().min(MAX_ITEMS);
    prepared.truncated_items = items.len().saturating_sub(MAX_ITEMS);
    for (idx, item) in items.iter().enumerate().take(keep) {
        if !item.start.is_finite() {
            continue;
        }
        // 与插件一致：只接受 0/1/2 三种弹幕模式，未知模式不会被画出来。
        if item.mode > 2 {
            continue;
        }
        let mut chars: Vec<u16> = Vec::new();
        for ch in item.text.chars() {
            if matches!(ch, '\n' | '\r' | '\t') {
                // 弹幕是单行文本；控制字符不能变成 DWrite 的多行换行。
                chars.push(' ' as u16);
                continue;
            }
            if ch.is_control() {
                continue;
            }
            let mut buf = [0u16; 2];
            let encoded = ch.encode_utf16(&mut buf);
            if chars.len() + encoded.len() > MAX_TEXT_UNITS {
                break;
            }
            chars.extend_from_slice(encoded);
        }
        while chars.last() == Some(&(' ' as u16)) {
            chars.pop();
        }
        if chars.is_empty() {
            continue;
        }
        if prepared.text.len() + chars.len() > MAX_TOTAL_UNITS {
            prepared.truncated_budget = keep.saturating_sub(idx);
            break;
        }
        let start = prepared.text.len();
        let len = chars.len();
        prepared.text.extend_from_slice(&chars);
        prepared.items.push((start, len, item.mode, item.color & 0xFFFFFF, item.start));
    }
    prepared.items.sort_by(|a, b| a.4.partial_cmp(&b.4).unwrap_or(std::cmp::Ordering::Equal));
    prepared
}

fn mpv_native_status_impl(app: &tauri::AppHandle) -> NativeStatus {
    let inner = crate::mpv_inner(app);
    let st = crate::lock_inner(&inner);
    NativeStatus {
        available: st.overlay.is_some(),
        reason: if st.overlay.is_some() {
            None
        } else if let Some(err) = &st.overlay_error {
            Some(err.clone())
        } else if !enabled() {
            Some("原生弹幕层已通过 BPLAYER_NATIVE_DANMAKU 禁用".to_string())
        } else {
            Some("mpv 尚未初始化，原生弹幕层未就绪".to_string())
        },
        stats: st.overlay.as_ref().map(|overlay| overlay.stats()),
    }
}

fn with_overlay(app: &tauri::AppHandle, f: impl FnOnce(&Overlay)) -> NativeStatus {
    let inner = crate::mpv_inner(app);
    let st = crate::lock_inner(&inner);
    if let Some(overlay) = &st.overlay {
        f(overlay);
    }
    drop(st);
    mpv_native_status_impl(app)
}

/// 原生弹幕层状态。前端据此决定是否关闭 Web 层弹幕渲染。
#[tauri::command]
pub async fn mpv_native_status(app: tauri::AppHandle) -> Result<NativeStatus, String> {
    crate::blocking::blocking(move || mpv_native_status_impl(&app)).await
}

/// 替换原生层持有的当前时间窗口（按媒体时间升序的弹幕数组）。
#[tauri::command]
pub async fn mpv_native_queue(
    app: tauri::AppHandle,
    items: Vec<NativeItem>,
) -> Result<NativeStatus, String> {
    crate::blocking::blocking(move || {
        with_overlay(&app, |overlay| overlay.set_queue(&items))
    })
    .await
}

/// 下发弹幕样式；`speed` 是这条弹幕在媒体时间轴上从右走到左的秒数。
#[tauri::command]
pub async fn mpv_native_style(
    app: tauri::AppHandle,
    style: NativeStyle,
) -> Result<NativeStatus, String> {
    crate::blocking::blocking(move || {
        with_overlay(&app, |overlay| overlay.set_style(&style))
    })
    .await
}

/// 同步播放时钟。每 250ms 状态推送调用一次，原生线程在两次之间按 rate 外推。
#[tauri::command]
pub async fn mpv_native_sync(
    app: tauri::AppHandle,
    time: f64,
    playing: bool,
    rate: f64,
    active: bool,
) -> Result<NativeStatus, String> {
    crate::blocking::blocking(move || {
        with_overlay(&app, |overlay| overlay.sync(time, playing, rate, active))
    })
    .await
}

/// 可选软件限帧（默认 0 跟随显示器）；只接受 0/60/120/144/165/240。
#[tauri::command]
pub async fn mpv_native_frame_limit(
    app: tauri::AppHandle,
    fps: u32,
) -> Result<NativeStatus, String> {
    if !ALLOWED_FRAME_LIMITS.contains(&fps) {
        return Err(format!("不支持的弹幕帧率上限 {fps}，允许 0/60/120/144/165/240"));
    }
    crate::blocking::blocking(move || {
        with_overlay(&app, |overlay| overlay.set_frame_limit(fps))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(text: &str, start: f64, mode: u32, color: u32) -> NativeItem {
        NativeItem {
            text: text.to_string(),
            start,
            mode,
            color,
        }
    }

    #[test]
    fn flag_defaults_to_enabled_and_accepts_explicit_off() {
        assert!(flag_enabled(None));
        assert!(flag_enabled(Some("")));
        assert!(flag_enabled(Some("1")));
        assert!(flag_enabled(Some("on")));
        assert!(!flag_enabled(Some("0")));
        assert!(!flag_enabled(Some("FALSE")));
        assert!(!flag_enabled(Some(" off ")));
        assert!(!flag_enabled(Some("no")));
    }

    #[test]
    fn style_mask_only_keeps_modes_zero_to_two() {
        assert_eq!(style_mask(&[0, 1, 2]), 0x7);
        assert_eq!(style_mask(&[0, 9, 2, 2]), 0x5);
        assert_eq!(style_mask(&[]), 0);
        assert_eq!(style_mask(&[3, 99]), 0);
    }

    #[test]
    fn outline_style_defaults_on_and_clamps_strength() {
        // 原生收到的是物理倍率：界面50%..100%经前端乘0.75后为0.375..0.75，默认/上限0.75（即界面100%）。
        let legacy: NativeStyle = serde_json::from_str("{}").unwrap();
        assert!(legacy.outline_enabled);
        assert_eq!(legacy.outline_strength, 0.75);
        let custom: NativeStyle = serde_json::from_str(
            r#"{"outlineEnabled":false,"outlineStrength":0.45,"projection45":true}"#,
        ).unwrap();
        assert!(!legacy.projection45);
        assert!(!custom.outline_enabled);
        assert!(custom.projection45);
        assert_eq!(normalize_outline_strength(custom.outline_strength), 0.45);
        assert_eq!(normalize_outline_strength(-2.0), 0.375);
        assert_eq!(normalize_outline_strength(0.5), 0.5);
        assert_eq!(normalize_outline_strength(0.8), 0.75);
        assert_eq!(normalize_outline_strength(99.0), 0.75);
        assert_eq!(normalize_outline_strength(f32::NAN), 0.75);
    }

    #[test]
    fn prepare_items_sorts_filters_masks_and_encodes_utf16() {
        let raw = vec![
            item("后 弹幕", 9.0, 0, 0x12ABCDEF),
            item("坏时间", f64::NAN, 0, 0xFFFFFF),
            item("坏模式", 3.0, 7, 0xFFFFFF),
            item("  先弹幕\t换行 \n ", 1.0, 2, 0xFFFFFF),
            item("😀字", 4.0, 1, 0),
            item("   ", 5.0, 0, 0xFFFFFF),
        ];
        let p = prepare_items(&raw);
        assert_eq!(p.items.len(), 3);
        // 按开始时间排序，颜色只保留低 24 位。
        assert_eq!(p.items[0].4, 1.0);
        assert_eq!(p.items[0].2, 2);
        assert_eq!(p.items[1].4, 4.0);
        assert_eq!(p.items[2].4, 9.0);
        assert_eq!(p.items[2].3, 0xABCDEF);

        let text = |idx: usize| -> String {
            let (start, len, _, _, _) = p.items[idx];
            String::from_utf16(&p.text[start..start + len]).unwrap()
        };
        assert_eq!(text(0), "  先弹幕 换行");
        assert_eq!(text(1), "😀字");
        assert_eq!(text(2), "后 弹幕");
        // 代理对是 2 个 UTF-16 单元，不能按 char 数误裁成半个。
        let (start, len, _, _, _) = p.items[1];
        assert_eq!(len, 3);
        assert_eq!(p.text[start], 0xD83D);
    }

    #[test]
    fn prepare_items_caps_text_and_rejects_control_only() {
        let long = "a".repeat(600);
        let p = prepare_items(&[item(&long, 0.0, 0, 0xFFFFFF), item("\u{0001}\u{0002}", 1.0, 0, 0xFFFFFF)]);
        assert_eq!(p.items.len(), 1);
        assert_eq!(p.items[0].1, MAX_TEXT_UNITS);
        let p2 = prepare_items(&raw_empty());
        assert!(p2.items.is_empty());
    }

    fn raw_empty() -> Vec<NativeItem> {
        vec![]
    }

    #[test]
    fn prepare_items_keeps_all_61566_in_stable_time_order() {
        // 61,566 是用户实机 143 分钟片源的真实条数；不得再被旧 50k 上限截尾。
        let mut raw: Vec<NativeItem> = (0..61_566)
            .map(|i| item(&format!("m{i}"), (61_566 - i) as f64, (i % 3) as u32, 0xFFFFFF))
            .collect();
        let p = prepare_items(&raw);
        assert_eq!(p.items.len(), 61_566);
        assert_eq!(p.truncated_items, 0);
        assert_eq!(p.truncated_budget, 0);
        for pair in p.items.windows(2) {
            assert!(pair[0].4 <= pair[1].4);
        }
        assert_eq!(p.items[0].4, 1.0);
        let (s, n, _, _, _) = p.items[0];
        assert_eq!(String::from_utf16(&p.text[s..s + n]).unwrap(), "m61565");
        let (s, n, _, _, _) = p.items[61_565];
        assert_eq!(String::from_utf16(&p.text[s..s + n]).unwrap(), "m0");
        assert_eq!(p.items[61_565].4, 61_566.0);
        raw.clear();
    }

    #[test]
    fn prepare_items_accepts_exact_item_cap_and_bounds_excess() {
        let mut raw: Vec<NativeItem> = (0..MAX_ITEMS)
            .map(|i| item("x", i as f64, 0, 0xFFFFFF))
            .collect();
        let p = prepare_items(&raw);
        assert_eq!(p.items.len(), MAX_ITEMS);
        assert_eq!(p.truncated_items, 0);
        raw.push(item("over-cap", MAX_ITEMS as f64, 0, 0xFFFFFF));
        let p2 = prepare_items(&raw);
        assert_eq!(p2.items.len(), MAX_ITEMS);
        assert_eq!(p2.truncated_items, 1);
        assert_eq!(p2.truncated_budget, 0);
    }

    #[test]
    fn prepare_items_stops_at_total_utf16_budget_without_panicking() {
        let long = "a".repeat(MAX_TEXT_UNITS);
        let count = MAX_TOTAL_UNITS / MAX_TEXT_UNITS + 2; // 15,627：前 15,625 条填满预算
        let raw: Vec<NativeItem> = (0..count)
            .map(|i| item(&long, i as f64, 0, 0xFFFFFF))
            .collect();
        let p = prepare_items(&raw);
        assert_eq!(p.items.len(), MAX_TOTAL_UNITS / MAX_TEXT_UNITS);
        assert_eq!(p.text.len(), MAX_TOTAL_UNITS);
        assert_eq!(p.truncated_budget, 2);
        assert_eq!(p.truncated_items, 0);
        assert!(p.items.iter().all(|e| e.1 == MAX_TEXT_UNITS));
    }

    #[test]
    fn stats_pod_and_limits_match_c_api_header() {
        assert_eq!(std::mem::size_of::<BplayerOverlayStatsC>(), 160);
        assert_eq!(std::mem::align_of::<BplayerOverlayStatsC>(), 8);
        let header = include_str!("../native/overlay_api.h");
        assert!(header.contains("#define BPLAYER_OVERLAY_MAX_ITEMS 200000u"));
        assert!(header.contains("#define BPLAYER_OVERLAY_MAX_TEXT_UNITS 512u"));
        assert!(header.contains("#define BPLAYER_OVERLAY_MAX_TOTAL_UNITS 8000000u"));
        assert_eq!(MAX_ITEMS, 200_000);
        assert_eq!(MAX_TEXT_UNITS, 512);
        assert_eq!(MAX_TOTAL_UNITS, 8_000_000);
        assert_eq!(ALLOWED_FRAME_LIMITS, [0, 60, 120, 144, 165, 240]);
    }
}
