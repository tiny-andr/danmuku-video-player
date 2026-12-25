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
// 黑底由独立的 `BplayerBlackBackdrop` 原生弹出窗承担，位置紧跟主窗背后（见下）。
// 它和宿主窗口是两件事：宿主是 mpv 的容器，黑底是主窗透明区域的底层衬底。
//
// 线程约束：`CreateWindowExW` 的父窗口在主线程（Tauri 事件循环）上，必须由主线程创建
// 子窗口 —— 调用方（lib.rs）负责先 `run_on_main_thread` 再调这里。黑底与主窗的子类化
// 也在同一线程完成，避免跨线程窗口消息互等。

use std::sync::atomic::{AtomicIsize, Ordering};

use windows_sys::Win32::Foundation::{
    GetLastError, HWND, HINSTANCE, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetStockObject, BLACK_BRUSH};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, IsIconic,
    IsWindow, IsWindowVisible, MoveWindow, RegisterClassExW, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, CS_HREDRAW, CS_VREDRAW, GWLP_WNDPROC, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, SW_SHOW, WM_ACTIVATE, WM_MOVE, WM_NCDESTROY, WM_SHOWWINDOW,
    WM_SIZE, WM_WINDOWPOSCHANGED, WNDCLASSEXW, WNDPROC, WS_CHILD, WS_CLIPCHILDREN,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP, WS_VISIBLE,
};

/// 窗口类名。注册后全局唯一，重新初始化 mpv 时复用同一个类。
const CLASS_NAME: &str = "BplayerMpvHost";

/// 主窗背后的原生黑底（见 `sync_backdrop`）。只建一次，主窗销毁时一并销毁；重新初始化
/// mpv 时复用，所以用进程级原子句柄而不是挂在会销毁的宿主窗口上。
const BACKDROP_CLASS: &str = "BplayerBlackBackdrop";
static BACKDROP: AtomicIsize = AtomicIsize::new(0);

/// 主窗安装的 WndProc 子类；非 0 表示已安装，值是原来的 WndProc。
static MAIN_ORIG_WNDPROC: AtomicIsize = AtomicIsize::new(0);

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
    // 宿主窗口不处理任何消息：背景由 hbrBackground 擦，画面由 mpv 的子窗口画；
    // 黑底弹出窗也只靠类画刷擦背景，不处理输入。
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

/// 注册主窗背后那块纯黑衬底的窗口类。用实心 `BLACK_BRUSH`，不占位图、不跑绘制循环。
fn register_backdrop_class(hinst: HINSTANCE) -> Result<(), String> {
    let class = wide(BACKDROP_CLASS);
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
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
            return Err(format!("RegisterClassExW(黑底) 失败（错误码 {err}）"));
        }
    }
    Ok(())
}

/// 建一块**独立顶层**纯黑弹出窗（初始隐藏，不激活、不接输入、不占任务栏）。
///
/// 为什么不是主窗的 WS_CHILD：主窗是 transparent，WebView2 的透明洞下面只透出
/// 顶层窗口的合成结果；实测同进程的 GDI 子窗即使在 z-order 里、可见并强制重绘也
/// 不会出现在洞里（壁纸/后面的应用照样透出）。独立的实心顶层窗由 DWM 当普通窗口
/// 合成，放在主窗正下方就能透过透明洞显示，黑色经页面暗色渐变后是统一的近黑底。
/// 不用 topmost、不设 owner：黑底只垫在 Bplayer 背后，不能压到别的软件上。
fn create_backdrop(hinst: HINSTANCE) -> Result<isize, String> {
    let class = wide(BACKDROP_CLASS);
    let title = wide("BplayerBlackBackdrop");
    let raw = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
            class.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            hinst,
            std::ptr::null(),
        )
    };
    if raw.is_null() {
        return Err(format!(
            "CreateWindowExW 创建黑底窗口失败（错误码 {}）",
            unsafe { GetLastError() }
        ));
    }
    let raw = raw as isize;
    BACKDROP.store(raw, Ordering::Release);
    Ok(raw)
}

unsafe fn hide_backdrop() {
    let backdrop = BACKDROP.load(Ordering::Acquire);
    if backdrop != 0 && IsWindow(backdrop as HWND) != 0 {
        ShowWindow(backdrop as HWND, SW_HIDE);
    }
}

/// 让黑底精确贴着主窗背后：位置/大小取主窗**客户区**（物理像素），z-order 插在主窗
/// 之后（SetWindowPos 的 insertAfter=主窗 = 紧贴其下）。主窗隐藏或最小化时跟着藏。
/// 只在主线程窗口消息里调用：缩放/原生全屏/还原时 WM_SIZE/WM_WINDOWPOSCHANGED 与实际
/// 客户区变更同拍，DWM 下一帧合成前黑底已经盖住新客户区，不等前端 JS/IPC。
unsafe fn sync_backdrop(main_hwnd: HWND, becoming_visible: bool) {
    let backdrop = BACKDROP.load(Ordering::Acquire);
    if backdrop == 0 || IsWindow(backdrop as HWND) == 0 {
        return;
    }
    let backdrop = backdrop as HWND;
    // WM_SHOWWINDOW 在可见位真正置上前送达：此时 IsWindowVisible 还可能为 false，
    // 但调用方用 wparam!=0 明确告知正在显示，必须直接摆好并显示黑底，否则首次启动
    // 会一直藏着，直到下一次位置/激活消息才补出来。
    if (!becoming_visible && IsWindowVisible(main_hwnd) == 0) || IsIconic(main_hwnd) != 0 {
        ShowWindow(backdrop, SW_HIDE);
        return;
    }
    let mut rc: RECT = std::mem::zeroed();
    if GetClientRect(main_hwnd, &mut rc) == 0 {
        return;
    }
    let w = rc.right - rc.left;
    let h = rc.bottom - rc.top;
    if w <= 0 || h <= 0 {
        ShowWindow(backdrop, SW_HIDE);
        return;
    }
    let mut origin = POINT { x: 0, y: 0 };
    if ClientToScreen(main_hwnd, &mut origin) == 0 {
        return;
    }
    SetWindowPos(
        backdrop,
        main_hwnd,
        origin.x,
        origin.y,
        w,
        h,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
    );
}

/// 主窗 WndProc 子类：只观察消息，不改消息本身，全部交还原 WndProc。
/// 主窗被激活/置顶、拖拽缩放、原生全屏进出、最小化/还原都会经过这里，原生层同步跟随，
/// 不依赖前端定时器或 IPC。子类化只在已经属于主线程的 create_host 里安装。
unsafe extern "system" fn main_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let orig = MAIN_ORIG_WNDPROC.load(Ordering::Acquire);
    if msg == WM_NCDESTROY {
        // 主窗销毁：先拆掉黑底与原 WndProc，别再往将失效的窗口发 SetWindowPos。
        let backdrop = BACKDROP.swap(0, Ordering::AcqRel);
        MAIN_ORIG_WNDPROC.store(0, Ordering::Release);
        if orig != 0 {
            SetWindowLongPtrW(hwnd, GWLP_WNDPROC, orig);
        }
        let result = if orig != 0 {
            let prev: WNDPROC = std::mem::transmute::<isize, WNDPROC>(orig);
            CallWindowProcW(prev, hwnd, msg, wparam, lparam)
        } else {
            DefWindowProcW(hwnd, msg, wparam, lparam)
        };
        if backdrop != 0 && IsWindow(backdrop as HWND) != 0 {
            DestroyWindow(backdrop as HWND);
        }
        return result;
    }
    let result = if orig != 0 {
        let prev: WNDPROC = std::mem::transmute::<isize, WNDPROC>(orig);
        CallWindowProcW(prev, hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    };
    match msg {
        WM_WINDOWPOSCHANGED | WM_SIZE | WM_MOVE | WM_ACTIVATE => sync_backdrop(hwnd, false),
        WM_SHOWWINDOW => {
            if wparam == 0 {
                hide_backdrop();
            } else {
                sync_backdrop(hwnd, true);
            }
        }
        _ => {}
    }
    result
}

/// 在 `parent_hwnd` 里建 mpv 宿主子窗口并压到子窗最底；同时准备主窗背后的原生黑底。
/// 返回宿主 HWND（isize）。必须在主线程调用。
pub fn create_host(parent_hwnd: isize) -> Result<isize, String> {
    if parent_hwnd == 0 {
        return Err("父窗口 HWND 为空".to_string());
    }
    let hinst = unsafe { GetModuleHandleW(std::ptr::null()) };
    if hinst.is_null() {
        return Err("GetModuleHandleW 返回空句柄".to_string());
    }
    register_class(hinst)?;
    register_backdrop_class(hinst)?;
    let main = parent_hwnd as HWND;
    let backdrop = BACKDROP.load(Ordering::Acquire);
    if backdrop == 0 || !is_window(backdrop) {
        create_backdrop(hinst)?;
    }
    if MAIN_ORIG_WNDPROC.load(Ordering::Acquire) == 0 {
        let proc = main_subclass_proc as *const () as usize as isize;
        let prev = unsafe { SetWindowLongPtrW(main, GWLP_WNDPROC, proc) };
        if prev == 0 {
            return Err(format!(
                "SetWindowLongPtrW 安装主窗黑色衬底跟随失败（错误码 {}）",
                unsafe { GetLastError() }
            ));
        }
        MAIN_ORIG_WNDPROC.store(prev, Ordering::Release);
    }
    // create_host 可能在主窗已经显示之后才被调用（例如带片源启动），不会再有 WM_SHOWWINDOW；
    // 安装完子类立刻按当前客户区把黑底摆到主窗背后。主窗还没显示时这里保持隐藏。
    unsafe { sync_backdrop(main, false) };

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
            main,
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

/// 把 mpv 宿主压回所有子窗最底（WebView2 之下）。黑底是独立顶层窗，不在这里移动：
/// 它只在主窗背后，不能被宿主压到最底的那一步卷进子窗 z-order。
pub fn keep_bottom(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    let _ = unsafe { SetWindowPos(hwnd as HWND, HWND_BOTTOM, 0, 0, 0, 0, flags) };
}

/// 句柄是否还是有效窗口（重新初始化前判断要不要重建）。
pub fn is_window(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    unsafe { IsWindow(hwnd as HWND) != 0 }
}

/// 销毁 mpv 宿主窗口。mpv 的子窗口是它的子级，会随之销毁；主窗背后的黑底不在此销毁。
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
        assert_eq!(BACKDROP_CLASS, "BplayerBlackBackdrop");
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
