// Win32 宿主子窗口：mpv 的渲染表面画在这上面，WebView2 透明叠在它前面。
//
// 为什么需要这一层（P0 实测结论，research/mpv-windows-facts.md §4）：
// - mpv 拿到 `--wid=<hwnd>` 后会**建一个自己的子窗口并拉满"那个父窗口"的客户区**，
//   然后把那个父窗口当容器。直接把 Tauri 主窗口 HWND 交给 mpv，视频就会盖满整个
//   客户区，没法只占画面区（letterbox 区/上下留白/控制条位置都控制不了）。
// - 所以中间加一个应用自建的容器：我们 `MoveWindow` 控制容器矩形，mpv 铺满容器。
// - 容器还必须压在 z-order 最底：WebView2 的容器窗口要盖在它上面才看得到 UI。
//   实测「后建的子窗口默认排在已有兄弟窗口下面」，顺序会被 WebView2 重建容器之类
//   的操作改变，所以创建后与每次布局都显式 `HWND_BOTTOM` 一次（`keep_bottom`）。
//
// 黑底用窗口类的 `BLACK_BRUSH`：mpv 还没出画（idle / 换片黑屏 / 视频暂停在第一帧前）
// 时宿主是纯黑，而不是残留的上一帧像素；也不需要自己处理 WM_ERASEBKGND。
//
// 线程约束：`CreateWindowExW` 的父窗口在主线程（Tauri 事件循环）上，必须由主线程创建
// 子窗口 —— 调用方（lib.rs）负责先 `run_on_main_thread` 再调这里。

use windows_sys::Win32::Foundation::{GetLastError, HWND, HINSTANCE, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{GetStockObject, BLACK_BRUSH};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, IsWindow, MoveWindow,
    RegisterClassExW, SetWindowPos, ShowWindow, CS_HREDRAW, CS_VREDRAW, HWND_BOTTOM, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SW_HIDE, SW_SHOW, WS_CHILD, WS_CLIPCHILDREN, WS_VISIBLE, WNDCLASSEXW,
};

/// 窗口类名。注册后全局唯一，重新初始化 mpv 时复用同一个类。
const CLASS_NAME: &str = "BplayerMpvHost";

/// Win32「类已注册」错误码：第二次 `create_host`（mpv 重新初始化）必然撞到，属正常。
const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // 宿主窗口不处理任何消息：背景由 hbrBackground 擦，画面由 mpv 的子窗口画。
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// 注册窗口类（只成功注册一次；重复注册按「已存在」放过）。
fn register_class(hinst: HINSTANCE) -> Result<(), String> {
    let class = wide(CLASS_NAME);
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        // 尺寸变化时重绘，避免拖动窗口时宿主边缘留旧像素。
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinst,
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: unsafe { GetStockObject(BLACK_BRUSH) },
        lpszMenuName: std::ptr::null(),
        lpszClassName: class.as_ptr(),
        hIconSm: std::ptr::null_mut(),
    };
    let atom = unsafe { RegisterClassExW(&wc) };
    if atom == 0 {
        let err = unsafe { GetLastError() };
        if err != ERROR_CLASS_ALREADY_EXISTS {
            return Err(format!("RegisterClassExW 失败（错误码 {err}）"));
        }
    }
    Ok(())
}

/// 在 `parent_hwnd` 里建宿主子窗口，并压到 z-order 最底。返回 HWND（isize）。
pub fn create_host(parent_hwnd: isize) -> Result<isize, String> {
    if parent_hwnd == 0 {
        return Err("父窗口 HWND 为空".to_string());
    }
    let hinst = unsafe { GetModuleHandleW(std::ptr::null()) };
    if hinst.is_null() {
        return Err("GetModuleHandleW 返回空句柄".to_string());
    }
    register_class(hinst)?;

    let class = wide(CLASS_NAME);
    let title = wide("BplayerMpvHost");
    // WS_CLIPCHILDREN：宿主擦背景时跳过 mpv 的子窗口区域，否则拖动/重绘会闪一下。
    let host = unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            title.as_ptr(),
            WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN,
            0,
            0,
            1,
            1,
            parent_hwnd as HWND,
            std::ptr::null_mut(),
            hinst,
            std::ptr::null(),
        )
    };
    if host.is_null() {
        return Err(format!(
            "CreateWindowExW 创建 mpv 宿主窗口失败（错误码 {}）",
            unsafe { GetLastError() }
        ));
    }
    let host = host as isize;
    keep_bottom(host);
    Ok(host)
}

/// 宿主窗口的当前父客户端尺寸（物理像素）。创建后先铺满，前端拿到真实画面框后再覆盖。
/// 父窗口最小化时客户区是 0，这里兜到 1x1，避免建出 0 尺寸窗口。
pub fn client_size(parent_hwnd: isize) -> (i32, i32) {
    if parent_hwnd == 0 {
        return (1, 1);
    }
    let mut rc: RECT = unsafe { std::mem::zeroed() };
    if unsafe { GetClientRect(parent_hwnd as HWND, &mut rc) } == 0 {
        return (1, 1);
    }
    ((rc.right - rc.left).max(1), (rc.bottom - rc.top).max(1))
}

/// 摆放视频矩形（物理像素，父窗口客户区坐标）。宽高允许 0（前端过渡态会传 0）。
pub fn set_rect(hwnd: isize, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    if hwnd == 0 {
        return Err("宿主窗口句柄为空".to_string());
    }
    let ok = unsafe { MoveWindow(hwnd as HWND, x, y, w.max(0), h.max(0), 1) };
    if ok == 0 {
        return Err(format!(
            "MoveWindow 摆放 mpv 宿主窗口失败（错误码 {}）",
            unsafe { GetLastError() }
        ));
    }
    Ok(())
}

/// 显示 / 隐藏 mpv 画面。
///
/// 离开播放页必须能藏起来，否则 mpv 的最后一帧会一直挂在首页/设置页下面（手机仓
/// 的 `setVideoVisible` 就是干这个的）。隐藏只是 `SW_HIDE` 宿主窗口 —— mpv 进程和
/// 播放状态都不动，回到播放页 `SW_SHOW` 立刻续上。
pub fn set_visible(hwnd: isize, visible: bool) -> Result<(), String> {
    if hwnd == 0 {
        return Err("宿主窗口句柄为空".to_string());
    }
    let shown = unsafe { ShowWindow(hwnd as HWND, if visible { SW_SHOW } else { SW_HIDE }) };
    // ShowWindow 的返回值是「之前是否可见」，不表示成功失败；只要不是 0 尺寸窗口就没问题。
    if visible && !is_window(hwnd) {
        let _ = shown;
        return Err("mpv 宿主窗口已失效，需要重新初始化".to_string());
    }
    if visible {
        // 重新显示后可能排到 WebView 上面，补一次压底。
        keep_bottom(hwnd);
    }
    Ok(())
}

/// 把宿主窗口压回兄弟窗口的最底层。已经是底层时是一次无副作用的重排（不闪）。
pub fn keep_bottom(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    let _ = unsafe {
        SetWindowPos(
            hwnd as HWND,
            HWND_BOTTOM,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    };
}

/// 句柄是否还是有效窗口（重新初始化前判断要不要重建）。
pub fn is_window(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    unsafe { IsWindow(hwnd as HWND) != 0 }
}

/// 销毁宿主窗口。mpv 的子窗口是它的子级，会随之销毁。
pub fn destroy(hwnd: isize) -> Result<(), String> {
    if hwnd == 0 {
        return Ok(());
    }
    let ok = unsafe { DestroyWindow(hwnd as HWND) };
    if ok == 0 {
        return Err(format!(
            "DestroyWindow 销毁 mpv 宿主窗口失败（错误码 {}）",
            unsafe { GetLastError() }
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 类名/宽字符串是跨模块约定的最小面：改类名会让 `FindWindow` 一类调试手段失效，
    /// 这里钉一下顺便验证 `wide()` 以 0 结尾（Win32 要求）。
    #[test]
    fn class_name_and_wide_encoding_are_well_formed() {
        assert_eq!(CLASS_NAME, "BplayerMpvHost");
        let w = wide("ab");
        assert_eq!(w, vec![b'a' as u16, b'b' as u16, 0]);
        assert_eq!(wide("").len(), 1);
    }

    /// 无效句柄必须走 Err / false，不能把 0 当窗口拿去调 Win32。
    #[test]
    fn null_handles_are_rejected() {
        assert!(create_host(0).is_err());
        assert!(set_rect(0, 0, 0, 10, 10).is_err());
        assert!(destroy(0).is_ok());
        assert!(!is_window(0));
        assert_eq!(client_size(0), (1, 1));
        keep_bottom(0); // 不该 panic
    }
}
