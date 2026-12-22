// mpv 子进程：启动参数、优雅退出、Job Object 兜底、看门狗。
//
// 与 `transcode.rs` 的关系：`hidden_command()` 和 `job::assign()` 是从那边**复制**过来
// 的（P1 阶段不动旧模块，P3 统一清理时再收敛）。为什么不能直接 `use` 反而要复制：
// - 两边各自持有一个 `KILL_ON_JOB_CLOSE` 的 Job Object，ffmpeg 与 mpv 互不牵连 ——
//   一边的 job 句柄意外关闭不会牵连另一边的进程；
// - P3 要整文件删掉 `transcode.rs`，新模块不能留反向依赖。
//
// 为什么必须隐藏窗口 + 进 Job Object：
// - `mpv.exe` 是控制台程序，不设 `CREATE_NO_WINDOW` 会随每次启动弹一个黑框。
// - 用户强杀宿主（任务管理器 / 崩溃）时窗口事件回调根本不执行，只有内核级
//   `KILL_ON_JOB_CLOSE` 能保证 mpv 不变成孤儿继续占音频设备。

use std::ffi::OsString;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 看门狗轮询间隔。2 秒是"用户能感觉到"与"别白烧 IPC/系统调用"之间的折中。
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(2);

/// `quit` 之后等 mpv 自己退出的上限，超时才 `Child::kill`。
const KILL_WAIT: Duration = Duration::from_secs(2);

/// 统一的子进程外壳：Windows 上隐藏控制台窗口（与 `transcode.rs` 里的同名函数一致）。
pub(crate) fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 子进程绑进带 `KILL_ON_JOB_CLOSE` 的 Job Object（复制自 `transcode.rs::job`）。
#[cfg(windows)]
mod job {
    use std::process::Child;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct JobHandle(HANDLE);
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    static JOB: OnceLock<Option<JobHandle>> = OnceLock::new();

    fn job() -> Option<&'static JobHandle> {
        JOB.get_or_init(|| unsafe {
            let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if h.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(h);
                return None;
            }
            Some(JobHandle(h))
        })
        .as_ref()
    }

    /// 把已启动的子进程收进 job；失败只是失去兜底，不影响播放本身。
    pub fn assign(child: &Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        match job() {
            Some(h) => unsafe { AssignProcessToJobObject(h.0, child.as_raw_handle() as HANDLE) != 0 },
            None => false,
        }
    }
}

/// mpv 的固定启动参数。逐条理由见各注释；**顺序无关但一条都不能少** ——
/// 少 `--force-window` 会没有渲染窗口（`--wid` 连不上）、少 `--idle` 会没片时直接退、
/// 少 `--keep-open` 播完就关窗、少 `--osc` 会多一条 mpv 自己的控制条。
pub fn mpv_args(host_hwnd: isize, pipe_name: &str) -> Vec<String> {
    vec![
        // 嵌入宿主子窗口：win32 下 ID 就是 HWND，必须按 uint32 十进制给（不能带负号）。
        // mpv 会在宿主的客户区里建自己的子窗口并铺满。
        format!("--wid={}", (host_hwnd as usize) as u32),
        // JSON IPC 走命名管道；全路径写法与 `ipc::MpvIpc` 侧完全一致。
        format!("--input-ipc-server={}", crate::ipc::pipe_path(pipe_name)),
        // 不读用户的 mpv.conf：行为只由这里决定，排障时不用先问"你本地配置改了什么"。
        "--no-config".into(),
        // 没有控制台；不加会去找终端。
        "--no-terminal".into(),
        // 内嵌子窗口是 WS_DISABLED（mpv 自己 EnableWindow 0），键盘鼠标进不去，
        // 默认绑定只会误伤；快捷键一律由前端 → IPC 实现。
        "--no-input-default-bindings".into(),
        // 无片可播时进程保持活着：IPC 要一直能发命令，换片不能重拉进程。
        "--idle=yes".into(),
        // 播完停在最后一帧（eof-reached 置位），不要自己关窗口。
        "--keep-open=yes".into(),
        // 用应用自己的控制条，不要 mpv 的 OSC。
        "--osc=no".into(),
        // 即使当前没有视频（纯音频/未加载）也建视频窗口，否则 `--wid` 没有目标可嵌。
        "--force-window=yes".into(),
        // 硬件解码：能用的都试，auto-safe 会排除已知不安全的组合；
        // 具体走了哪条由 `hwdec-current` 属性回报（前端显示用）。
        "--hwdec=auto-safe".into(),
        // 固定 D3D11 作为 GPU 后端：mpv 默认 `--gpu-api=auto` 会优先试 Vulkan，
        // Vulkan 初始化失败/驱动异常时会退回并重建 VO（表现为出画慢、偶发黑屏）。
        // 本机与多数 Windows 上 d3d11 是最稳的一条，先把变量减掉。
        "--gpu-api=d3d11".into(),
        // 同目录字幕模糊匹配（字幕文件名带语言/版本后缀也能自动挂），
        // 与现有 `scan_subtitles` 的基名匹配规则一致。
        "--sub-auto=fuzzy".into(),
        // 不要 mpv 的 OSD 字幕提示，提示统一由 WebView UI 显示。
        "--osd-level=0".into(),
        // HDR 片在核显上最贵的一步是 tone mapping（每帧对 4K 像素做逐像素曲线），
        // 实测 Intel UHD 770 + 4K HDR + 4K 全屏窗口时 GPU 3D 引擎打满、每秒丢 3.4 帧：
        //   - hdr-compute-peak 会额外跑一遍直方图分析，关掉（画质差异肉眼不可辨）
        //   - tone-mapping 默认 auto 在 gpu VO 下等价 bt.2390，换成单 pass 的 bt.2446a
        // 两条一起上把丢帧降到 1/3。独立显卡用户可以改回来（未来做成设置项）。
        "--hdr-compute-peak=no".into(),
        "--tone-mapping=bt.2446a".into(),
        // 默认 lanczos 在 Intel UHD 770 + 1440p 全屏 + 165Hz 下会把 3D 引擎占到 60% 以上，
        // 透明 WebView2 的弹幕合成抢不到帧，rAF 掉到 30ms。bicubic 把占用降到约 42%，
        // 全屏弹幕实测明显变顺；换成 bilinear 更轻，但大屏下画质会明显发软。
        "--scale=bicubic".into(),
    ]
}

/// 拼出子进程完整参数：测试 mock 的入口参数（脚本路径）排在 mpv 固定参数之前。
/// 抽成纯函数便于单测参数顺序（node.exe <script> --wid=... --input-ipc-server=...）。
pub fn spawn_args(leading: &[OsString], host_hwnd: isize, pipe_name: &str) -> Vec<OsString> {
    let mut args: Vec<OsString> = leading.to_vec();
    args.extend(mpv_args(host_hwnd, pipe_name).into_iter().map(OsString::from));
    args
}

/// 一个活着的 mpv 进程。IPC 连接不在这里持有（由 lib.rs 的 state 统一管），
/// 但 `kill()` 需要它来先发 `quit`，所以以参数形式传入。
pub struct MpvProc {
    child: Child,
    pid: u32,
}

impl MpvProc {
    /// 拉起 mpv 并绑进 Job Object。
    pub fn spawn(host_hwnd: isize, pipe_name: &str, mpv_exe: &Path) -> Result<Self, String> {
        Self::spawn_with_args(host_hwnd, pipe_name, mpv_exe, &[])
    }

    /// 通用形态：`leading` 非空时用于测试模式启动 Node mock mpv（node.exe + 脚本路径 + 同一套
    /// mpv 参数）。Job Object 同样覆盖 mock 进程，宿主被强杀时不会留下孤儿 node。
    pub fn spawn_with_args(
        host_hwnd: isize,
        pipe_name: &str,
        exe: &Path,
        leading: &[OsString],
    ) -> Result<Self, String> {
        if host_hwnd == 0 {
            return Err("启动 mpv 前没有宿主窗口 HWND".to_string());
        }
        if !exe.is_file() {
            return Err(format!("mpv.exe 不存在：{}", exe.display()));
        }
        let mut cmd = hidden_command(exe);
        cmd.args(spawn_args(leading, host_hwnd, pipe_name));
        // mpv.exe 是 GUI 子系统程序，不写 stdout（要从它拿输出得用同目录的 mpv.com）；
        // 这里仍显式把三个标准句柄置空，避免子进程继承应用进程的管道句柄。
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 mpv 失败（{}）：{e}", exe.display()))?;
        let pid = child.id();
        #[cfg(windows)]
        if !job::assign(&child) {
            eprintln!("[mpv] Job Object 绑定失败：宿主被强杀时 mpv 可能残留");
        }
        Ok(Self { child, pid })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// 进程是否还在跑（非阻塞 `try_wait`，顺带回收僵尸进程）。
    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// 优雅关闭：先 IPC 发 `quit` 让它 flush 并释放音频设备，等 2 秒，最后强杀兜底。
    ///
    /// `quit` 的回复大概率等不到（mpv 收到就关连接），所以那次调用失败不报错。
    pub fn kill(&mut self, ipc: Option<&crate::ipc::MpvIpc>) {
        if let Some(ipc) = ipc {
            let _ = ipc.command(&["quit"]);
        }
        let deadline = Instant::now() + KILL_WAIT;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return, // 已退出且已回收
                Ok(None) => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 看门狗每轮的结论。
pub enum Probe {
    /// 还活着，下一轮继续。
    Alive,
    /// 已死：`reason` 会随 `mpv://died` 发给前端，然后看门狗退出。
    Dead(String),
    /// 上层主动停（换代/退出），不发事件，直接退出。
    Stop,
}

/// 每 2 秒问一次 `probe`，进程死了通过 `on_dead` 上报（lib.rs 里翻译成 `mpv://died` 事件）。
///
/// `probe` / `on_dead` 都由调用方提供（锁 state、判进程、发 Tauri 事件）—— 本模块不持有
/// 上层 state，也不依赖 tauri，proc ↔ lib 之间没有循环依赖，单测里可以直接喂假探针。
pub fn spawn_watchdog(
    mut probe: impl FnMut() -> Probe + Send + 'static,
    mut on_dead: impl FnMut(String) + Send + 'static,
) {
    let spawned = std::thread::Builder::new()
        .name("mpv-watchdog".into())
        .spawn(move || loop {
            std::thread::sleep(WATCHDOG_INTERVAL);
            match probe() {
                Probe::Alive => continue,
                Probe::Stop => return,
                Probe::Dead(reason) => {
                    on_dead(reason);
                    return;
                }
            }
        });
    if let Err(e) = spawned {
        eprintln!("[mpv] 启动看门狗线程失败：{e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 启动参数是 mpv 能不能嵌进宿主、能不能被 IPC 控住的最小集合。
    /// 逐条断言，防以后"顺手精简"把某一条删掉（表现会是没画面 / 播完关窗 / 多一条 OSD）。
    #[test]
    fn mpv_args_cover_embed_and_ipc_requirements() {
        let args = mpv_args(0x1234, "bplayer-mpv-test");
        assert_eq!(args[0], "--wid=4660", "HWND 必须按十进制 uint32 传给 --wid");
        assert_eq!(
            args[1],
            r"--input-ipc-server=\\.\pipe\bplayer-mpv-test",
            "IPC 必须走完整命名管道路径"
        );
        for expected in [
            "--no-config",
            "--no-terminal",
            "--no-input-default-bindings",
            "--idle=yes",
            "--keep-open=yes",
            "--osc=no",
            "--force-window=yes",
            "--hwdec=auto-safe",
            "--gpu-api=d3d11",
            "--sub-auto=fuzzy",
            "--osd-level=0",
            "--hdr-compute-peak=no",
            "--tone-mapping=bt.2446a",
            "--scale=bicubic",
        ] {
            assert!(args.iter().any(|a| a == expected), "缺少启动参数 {expected}");
        }
        assert_eq!(args.len(), 16, "参数集合要精确，多出来的也要解释清楚");
    }

    /// 传 0 或指向不存在的 exe 时必须在 spawn 之前就 Err —— 否则会先起一个没有宿主的
    /// mpv 进程（它会对 0 号窗口做奇怪的事）再报错。
    #[test]
    fn spawn_rejects_missing_host_and_missing_exe() {
        let bogus = std::path::Path::new("Z:\\definitely\\missing\\mpv.exe");
        assert!(MpvProc::spawn(0, "p", bogus).is_err());
        assert!(MpvProc::spawn(0x1234, "p", bogus).is_err());
        assert!(MpvProc::spawn_with_args(0, "p", bogus, &[]).is_err());
        assert!(MpvProc::spawn_with_args(0x1234, "p", bogus, &[]).is_err());
    }

    #[test]
    fn spawn_with_args_prepends_script_before_mpv_args() {
        let leading = vec![std::ffi::OsString::from("mock-mpv.mjs")];
        let args = spawn_args(&leading, 0x1234, "bplayer-mpv-test");
        assert_eq!(args[0], std::ffi::OsString::from("mock-mpv.mjs"));
        assert_eq!(args[1], std::ffi::OsString::from("--wid=4660"));
        assert_eq!(
            args[2],
            std::ffi::OsString::from(r"--input-ipc-server=\\.\pipe\bplayer-mpv-test")
        );
        assert_eq!(args.len(), 17, "1 个脚本入口 + 16 个 mpv 参数");
    }
}
