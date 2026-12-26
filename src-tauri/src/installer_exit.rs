//! 安装器/自升级的温和退出握手。
//!
//! Inno 安装器在覆盖文件前用 `FindWindowByClassName` 找到这里的隐藏顶层锚窗，
//! 投递私有 `WM_APP + 64` 消息；同时用同名命名互斥体区分“确实没在运行”和
//! “还活着但没有可投递窗口”。收到请求后不是强退：先通知前端把断点位置等状态落盘，
//! 再让 Tauri 走正常退出事件（`RunEvent::Exit` 里会 `quit` mpv 并等它收尾）。
//!
//! 三个常量是安装器契约，必须与 `installer/DanmukuVideoPlayer.iss` 逐字一致，
//! 由 `tests/installer-filename.mjs` 静态看守。

#![cfg(windows)]

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use windows_sys::Win32::Foundation::{GetLastError, HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, RegisterClassExW, WNDCLASSEXW, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_POPUP,
};

pub const ANCHOR_CLASS: &str = "DanmukuVideoPlayer.InstallerAnchor";
pub const LIFETIME_MUTEX: &str = r"Local\DanmukuVideoPlayer.InstallerLifecycle";
pub const WM_GRACEFUL_EXIT: u32 = 0x8040;
pub const GRACEFUL_EXIT_EVENT: &str = "bplayer://graceful-exit";
/// 前端收到事件后最多有这么久保存状态并回 ack；即使 WebView 卡住也必须在上限内退出，
/// 远小于安装器 30 秒的等待超时。
const FRONTEND_FLUSH_GRACE: Duration = Duration::from_millis(1500);
const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;

static APP: OnceLock<AppHandle> = OnceLock::new();
static LIFETIME_HANDLE: AtomicIsize = AtomicIsize::new(0);
static ANCHOR_HWND: AtomicIsize = AtomicIsize::new(0);
static EXIT_STARTED: AtomicBool = AtomicBool::new(false);
static FRONTEND_ACK: AtomicBool = AtomicBool::new(false);

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 由前端在保存完状态后调用，允许退出线程立即放行。
pub fn acknowledge_exit() {
    FRONTEND_ACK.store(true, Ordering::Release);
}

/// 发起一次且仅一次真正退出：通知前端同步落盘，有界等待 ack，然后调用 Tauri 正常退出。
/// 同一进程只保留一个退出线程；重复消息忽略。
pub fn request_graceful_exit(app: AppHandle) {
    if EXIT_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = app.emit(GRACEFUL_EXIT_EVENT, ());
    std::thread::Builder::new()
        .name("installer-graceful-exit".into())
        .spawn(move || {
            let deadline = Instant::now() + FRONTEND_FLUSH_GRACE;
            while !FRONTEND_ACK.load(Ordering::Acquire) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            // AppHandle::exit 请求事件循环正常收尾，会走 RunEvent::Exit → MpvState::shutdown
            // （IPC quit，等待 mpv 自己退出）。它不是 TerminateProcess。
            app.exit(0);
        })
        .ok();
}

unsafe extern "system" fn anchor_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_GRACEFUL_EXIT {
        if let Some(app) = APP.get() {
            request_graceful_exit(app.clone());
        }
        return 0;
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn register_anchor_class(hinst: isize) -> Result<(), String> {
    let class = wide(ANCHOR_CLASS);
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(anchor_wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinst as _,
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class.as_ptr(),
        hIconSm: std::ptr::null_mut(),
    };
    let atom = unsafe { RegisterClassExW(&wc) };
    if atom == 0 {
        let err = unsafe { GetLastError() };
        if err != ERROR_CLASS_ALREADY_EXISTS {
            return Err(format!("RegisterClassExW(installer anchor) 失败（错误码 {err}）"));
        }
    }
    Ok(())
}

/// 在 Tauri 事件循环所在的主线程、`app.run()` 之前调用。
///
/// 锚窗是普通隐藏顶层窗（`WS_POPUP` 且不带 `WS_VISIBLE`），不是 message-only：
/// `FindWindowByClassName` 可以找到，托盘/主窗隐藏时对象仍在，直到进程退出。
/// 生命周期互斥体句柄故意不关闭，随进程结束由内核回收。
pub fn install(app: AppHandle) -> Result<(), String> {
    if LIFETIME_HANDLE.load(Ordering::Acquire) == 0 {
        let name = wide(LIFETIME_MUTEX);
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(format!(
                "CreateMutexW(installer lifetime) 失败（错误码 {}）",
                unsafe { GetLastError() }
            ));
        }
        LIFETIME_HANDLE.store(handle as isize, Ordering::Release);
    }
    let _ = APP.set(app);
    if ANCHOR_HWND.load(Ordering::Acquire) != 0 {
        return Ok(());
    }
    let hinst = unsafe { GetModuleHandleW(std::ptr::null()) };
    if hinst.is_null() {
        return Err("GetModuleHandleW 返回空句柄".to_string());
    }
    register_anchor_class(hinst as isize)?;
    let class = wide(ANCHOR_CLASS);
    let title = wide("Danmuku Video Player installer lifecycle anchor");
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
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
    if hwnd.is_null() {
        return Err(format!(
            "CreateWindowExW(installer anchor) 失败（错误码 {}）",
            unsafe { GetLastError() }
        ));
    }
    ANCHOR_HWND.store(hwnd as isize, Ordering::Release);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installer_contract_constants_are_stable() {
        assert_eq!(ANCHOR_CLASS, "DanmukuVideoPlayer.InstallerAnchor");
        assert_eq!(LIFETIME_MUTEX, r"Local\DanmukuVideoPlayer.InstallerLifecycle");
        assert_eq!(WM_GRACEFUL_EXIT, 0x8040);
        assert!(FRONTEND_FLUSH_GRACE < Duration::from_secs(30));
    }
}
