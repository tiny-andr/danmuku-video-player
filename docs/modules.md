# 模块实现（AGENTS.md §3）

> 本文是 `AGENTS.md` §3 的原文拆分；硬性约束与踩过的坑仍见 `AGENTS.md` §5。

## 3. 模块实现

逐个模块记录：它负责什么、对外暴露什么、内部怎么流转、失败时是什么语义。**「为什么这么写」在 §5 硬性约束里**，这里只写实现事实。

### 3.1 `blocking.rs` — 命令的线程模型

Tauri 2 的所有 `invoke` **共用一条串行通道**。同步命令不会冻住窗口消息循环（窗口 Responding 一直为 true），但一条 3 秒的 SMB `fs_stat` 会把之后所有命令一起堵到 3 秒才返回。这个模块就是那层把阻塞段挪出通道的薄壳。

```rust
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, String>
where F: FnOnce() -> T + Send + 'static, T: Send + 'static
```

- 内部就是 `tauri::async_runtime::spawn_blocking(f).await`，失败（panic / 运行时关闭）映射成 `"后台任务异常退出: {e}"`。
- 返回 `Result` 而不是 `T`：调用方通常 `unwrap_or` / `unwrap_or_else` 兜一个安全值，保持命令原本「永不 reject」的语义。
- **标准形态**：命令声明成 `async fn`，函数体只有一行 `blocking(move || xxx_impl(...)).await?`；`xxx_impl` 是同步函数、不碰任何 Tauri 类型、返回值直接给前端 —— 这样纯逻辑可以单测，前端调用点零改动。
- 例外（不需要套壳）：`pick_video` / `pick_folder`（rfd 模态必须主线程）、`autostart` 系列（注册表毫秒级）。mpv 命令虽然只是 IPC 往返，也照样套壳（统一形态，且等 mpv 回复同属阻塞段）。

### 3.2 `lib.rs` — 命令注册与文件系统

6 个 `mod` 声明、`VIDEO_EXTS`（11 个扩展名：mp4/m4v/webm/mov/mkv/avi/ts/flv/wmv/mpg/mpeg）、`run()` 里的插件与 `setup`、`MpvState` 与 250 ms 状态推送都在这里。文件系统类命令：

| 命令 | 返回 | 说明 |
|---|---|---|
| `fs_stat(path)` | `FsStat { kind, size }` | `kind` 三态 `file` / `dir` / `missing`，**不存在不报错** |
| `scan_folder(dir)` | `FolderScan` | 剧集列表（视频 + 是否配到同名弹幕）；`(AAC).mkv` 旧缓存用 `is_cache_name` 挡掉 |
| `scan_subtitles(video_path)` | `Vec<SubFile>` | 同目录外挂字幕候选（`(字幕N).srt` 旧产物用 `CACHE_TAG` 挡掉） |
| `pair_danmaku(video_path)` | `Option<DanmakuPayload>` | 同名 `.xml` / `.json` 配对，**xml 优先、忽略大小写** |
| `read_text(path)` | `Result<String, String>` | 整读，走 `read_capped`（64 MB 上限） |
| `reveal_path(path)` | `Result<(), String>` | 资源管理器定位文件 |
| `app_version()` | `String` | 读 `CARGO_PKG_VERSION` |

- `VIDEO_EXTS` / `is_video()` / `base_name()` 是**唯一一份**扩展名与基名规则，目录扫描、打开对话框、文件关联三处共用；`CACHE_TAG` / `is_cache_name()` 是**唯一一份**旧转码产物识别规则（老用户磁盘上还留着 `xxx (AAC).mkv`，必须继续挡住）。
- `read_capped(path, MAX_READ_BYTES)` 是**所有整读路径的强制入口**（弹幕 / 文本），超限即 Err。弹幕路径把 Err 当「没有弹幕」静默处理，文本路径把 Err 交给 toast。
- `run()` 顺序：**`.plugin(tauri_plugin_single_instance)` 必须第一个** → 其余插件 → `.manage(...)`（`PendingOpen` / `MpvState`）→ `.invoke_handler(generate_handler![...])` → `setup`（设窗口标题、把 argv 里的视频存进 `PendingOpen`、延迟 300 ms 后台初始化 mpv）→ 关窗事件里 `MpvState::shutdown()`。前端命令清单以 `generate_handler!` 为准。
- 其余 29 条 `mpv_*` 命令（初始化 / 播放控制 / 切轨 / 字幕属性 / 画面几何 / 截图）都是「`mpv_inner(app)` + `blocking()` + 一条 IPC」的薄壳，参数语义见 `research/mpv-p1-rust.md` / `mpv-p2-rust.md`。
- 另有 5 条 `mpv_native_*` 命令（`status/queue/style/sync/frame_limit`）不经过 mpv IPC，直接走 `native_danmaku`；同样用 `blocking()` 包住，避免 DirectComposition/队列拷贝阻塞 Tauri 串行命令通道。`frame_limit` 对 fps 白名单之外的输入返回 Err；其余命令返回 `NativeStatus`，成功时带 `stats`。
- `window_set_fullscreen(fullscreen)`：mpv 通路全屏专用，调 Tauri `win.set_fullscreen()` 切主窗口原生全屏。不要改成前端 `window.setFullscreen`（ACL 没开，且浏览器原生全屏会黑屏，见 §5）。

### 3.3 `ipc.rs` — mpv JSON IPC（Windows 命名管道）

mpv 的控制通道：**一条长连接**（命令与事件共用 —— mpv 断开连接会注销订阅，所以不能每条命令新建连接）。零第三方 IPC crate，只用 `std` + `windows-sys`。

```rust
pub fn pipe_path(pipe_name: &str) -> String                 // \\.\pipe\<name>
pub fn connect(pipe_name: &str) -> Result<MpvIpc, String>
impl MpvIpc {
    pub fn command(&self, args: &[&str]) -> Result<Value, String>
    pub fn command_args(&self, args: &[Value]) -> Result<Value, String>
    pub fn command_batch(&self, cmds: &[Vec<Value>]) -> Vec<Result<Value, String>>
    pub fn set_property / get_property / observe(...)
    pub fn set_event_handler(&self, cb: EventHandler)       // Value -> ()
    pub fn is_alive(&self) -> bool
}
```

- 协议：**一行一条 JSON、`\n` 结尾、消息内部不能有 `\n`**（`serde_json::to_string` 天然 minify）；读侧按 `\n` 切分，半行留缓冲等下一次；单行上限 8 MB（防对端一直不带换行吃穿内存）。
- **按字段分发**：`event` → 事件回调（lib.rs 转成 `mpv://property`）；`request_id` → 对应等待者；两者都没有 = 垃圾行，宽容丢弃。实测回复与事件**会交错到达、回复会乱序**，不能假设「读一行 = 自己那条命令的回复」。
- 单条回复超时 3 s；`command_batch` 一次写多行、按顺序收回复 —— 250 ms 状态推送要读 13 个属性，逐条往返每条都要等一个 2 ms 轮询周期。
- 写整行在一把写锁里（`write_all(line)` 和 `write_all("\n")` 之间不能被别的命令插进来拼行）。
- **断线可感知**：读线程 EOF / `PeekNamedPipe` 失败 → `alive=false` + 清空 pending，所有等待者立刻 Err（实测 19 µs，不用等满 3 s）；连接入口也有 5 s 上限（mpv 启动到管道可连实测约 72 ms）。
- 单测 5 条：消息分类、半行 / 多行切分、交错事件 + 乱序回复各自归位、未知 `request_id`、管道路径两种写法。
- Windows 上为什么必须用 `PeekNamedPipe` 轮询读 → 见 §5「命名管道死锁」。

### 3.4 `proc.rs` — mpv 子进程

```rust
pub fn mpv_args(host_hwnd: isize, pipe_name: &str) -> Vec<String>   // 固定 16 条
pub(crate) fn hidden_command(program) -> Command                    // CREATE_NO_WINDOW
mod job { pub fn assign(child: &Child) -> bool }                    // KILL_ON_JOB_CLOSE
pub struct MpvProc { .. }        // spawn(host, pipe, exe) / pid / is_alive / kill(ipc)
pub fn spawn_watchdog(probe, on_dead)                               // 每 2 s 一轮
```

- **16 条启动参数**（顺序无关，一条都不能少；单测逐条 + 数量断言）：`--wid=<uint32>`、`--input-ipc-server=\\.\pipe\<name>`、`--no-config`、`--no-terminal`、`--no-input-default-bindings`、`--idle=yes`、`--keep-open=yes`、`--osc=no`、`--force-window=yes`、`--hwdec=auto-safe`、`--gpu-api=d3d11`、`--sub-auto=fuzzy`、`--osd-level=0`、`--hdr-compute-peak=no`、`--tone-mapping=bt.2446a`、`--scale=bicubic`。`--hdr-compute-peak=no` 与 `--tone-mapping=bt.2446a` 是 2026-11-19 为核显加的：本机只有 Intel UHD 770（无独显），播 4K HDR 片并把窗口拉到 4K 全屏时 GPU 3D 引擎打满 98%、mpv 每秒丢 3.4 帧 —— tone mapping 是核显上最贵的一步，关掉峰值直方图分析 + 换成单 pass 的 bt.2446a 后丢帧降到约 1/3。`--scale=bicubic` 是 2026-12-15 为全屏弹幕加的：默认 lanczos 在 2560×1369 全屏 + 165 Hz 下 mpv 3D 约 61%、WebView2 GPU 约 27%，透明弹幕层抢不到帧；bicubic 把 mpv 3D 降到约 42%，全屏弹幕实测明显变顺。少 `--force-window` 就没渲染窗口、少 `--idle` 无片即退、少 `--keep-open` 播完关窗；`--gpu-api=d3d11` 固定后端是因为默认 `auto` 先试 Vulkan，失败会重建 VO（出画慢 / 偶发黑屏）。
- `hidden_command()` 统一加 `CREATE_NO_WINDOW`：解析顺序里的 `mpv.com` 是同构建的**控制台**外壳，不加会随每次启动弹黑框（`mpv.exe` 本身是 GUI 子系统，见 §5）。spawn 时三个标准句柄全置 null，不继承宿主的管道。
- **Job Object**：`JOB: OnceLock<Option<JobHandle>>`，`CreateJobObjectW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，spawn 后 `assign()`。父进程无论怎么死（关窗 / 崩溃 / 任务管理器强杀），内核都会连带杀掉 mpv —— 光靠 window 事件回调不够，强杀时回调根本不执行，mpv 会变孤儿继续占音频设备。绑定失败只 `eprintln!`，不影响播放。
- `kill(ipc)`：先 IPC 发 `quit` 让它 flush 并释放音频设备（回复大概率收不到，失败不报错）→ 等 2 s → 超时 `Child::kill` + `wait` 回收。
- 看门狗 `spawn_watchdog(probe, on_dead)`：每 2 s 调一次 `probe()`，返回 `Probe::{Alive, Dead(reason), Stop}`；`Dead` 由 lib.rs 转成 `mpv://died {reason}` 发事件后线程退出。
- **mpv.exe 定位顺序**在 `lib.rs::resolve_mpv()`（不在本模块，因为要用 `AppHandle` 解析资源目录）：`BaseDirectory::Resource` 的 `mpv/mpv.exe` → 同目录 `mpv.com` → `PATH` → 开发兜底 `<cwd|仓库根>/tmp/spike-embed/mpv/`。失败时 Err 里带**全部尝试过的路径**。
- 单测 2 条：16 条参数逐条 + 数量断言；坏 HWND / 不存在的 exe 必须在 spawn 之前 Err（否则会先起一个没有宿主的 mpv）。

### 3.5 `hostwnd.rs` — Win32 宿主子窗口与原生黑色衬底

mpv 的渲染表面画在这个子窗口上，透明 WebView2 叠在它前面；同一模块还为透明主窗维护一块独立顶层近黑背景 `BplayerBlackBackdrop`（2026-12-25 UX 修复）。

**为什么必须有这一层**：mpv 拿到 `--wid=<hwnd>` 后会建自己的子窗口并**铺满传入父窗口的客户区**。直接把 Tauri 主窗口 HWND 交给 mpv，视频就盖满整个客户区，画面矩形（letterbox / 控制条位置）完全控制不了。中间加一个应用自建的容器：`MoveWindow` 控容器矩形，mpv 铺满容器。

```rust
pub fn create_host(parent_hwnd: isize) -> Result<isize, String>   // 必须主线程
pub fn client_size(parent_hwnd: isize) -> (i32, i32)
pub fn set_rect(hwnd, x, y, w, h) -> Result<(), String>           // MoveWindow
pub fn set_visible(hwnd, visible) -> Result<(), String>           // ShowWindow
pub fn keep_bottom(hwnd)                                          // SetWindowPos(HWND_BOTTOM)
pub fn is_window(hwnd) -> bool
pub fn destroy(hwnd) -> Result<(), String>
```

- 样式 `WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN`（`WS_CLIPCHILDREN` 让宿主擦背景时跳过 mpv 的子窗口区域，拖动 / 重绘不闪）；窗口类背景刷用 `BLACK_BRUSH`，mpv 还没出画（idle / 换片 / 暂停在第一帧前）时是纯黑，而不是上一帧残留。
- **z-order 必须压在 WebView2 底下**：创建后与每次布局都 `keep_bottom()` —— WebView2 会重建自己的容器窗口，兄弟窗口顺序会被改变，不重新压就可能把画面盖住 UI。
- 类名 `BplayerMpvHost`；第二次 `create_host`（mpv 崩溃后重初始化）撞到「类已注册」错误码 1410 属正常。
- `CreateWindowExW` 的父窗口在主线程（Tauri 事件循环），所以创建必须回主线程做：lib.rs 先 `run_on_main_thread` 再调这里（子窗口的消息队列跟着父窗口线程走）。
- **黑底为什么存在**：主窗 `transparent: true`，视频区靠 WebView 的透明洞透出来；mpv 宿主的位置却由前端 `resize` → `syncMpvRect` → IPC → `MoveWindow` 异步追。拖拽缩放、点全屏/还原的那几拍里，新露出的像素没有不透明内容垫底，就直接看到桌面壁纸。黑底与 mpv 的视频矩形无关，它始终覆盖主窗**整个客户区**，所以任何洞/宿主矩形滞后都被它托住，不会遮住 mpv（z-order 在主窗背后）。
- **成品形态（不要改成子窗）**：`create_backdrop` 建独立顶层 `WS_POPUP`，扩展样式 `WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`（实测 `0x080000A0`：不 topmost、不接鼠标、不抢焦点、不进任务栏），窗口类背景刷 `GetStockObject(BLACK_BRUSH)`，初始隐藏、无 owner、不创建位图也不跑绘制循环。曾试过同进程 `WS_CHILD` 版本并放进 z-order 底部、设纯黑刷、从探针强制无效化/重绘，真实桌面截图中透明洞下仍是壁纸/后方应用内容；GDI 子窗不会被透明 WebView 的洞合成出来。独立顶层实心窗由 DWM 当作普通窗口合成，才稳定垫在主窗之后。
- **原生同拍跟随**：`create_host` 在主线程给 `main_hwnd` 安装 WndProc 子类 `main_subclass_proc`（`GWLP_WNDPROC`，原值存 `MAIN_ORIG_WNDPROC`，所有消息 `CallWindowProcW` 原样转发）。`sync_backdrop(main, becoming_visible)` 取主窗 `GetClientRect` + `ClientToScreen(0,0)` 得到物理客户区，`SetWindowPos(backdrop, main_hwnd, origin.x, origin.y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW)` 把黑窗摆成紧邻主窗下方；`IsWindowVisible(main)==0` 或 `IsIconic(main)` 为真时 `ShowWindow(backdrop, SW_HIDE)`。子类在 `WM_WINDOWPOSCHANGED / WM_SIZE / WM_MOVE / WM_ACTIVATE` 和 `WM_SHOWWINDOW` 后同步：拖拽/原生全屏/还原/DPI 引起的客户区变化先由主窗消息处理，下一次 DWM 合成前黑底已就位，不经过 JS/IPC/定时器。主窗重新激活时把黑底重新插到它正下方；主窗隐藏/最小化黑底跟着藏。
- **两个启动细节**：`create_host` 可能在主窗已显示之后才调用（带片源启动），没有后续 `WM_SHOWWINDOW` 可等，所以装完子类要立刻显式 `sync_backdrop(main, false)`；`WM_SHOWWINDOW` 的 `wParam != 0` 时可见位可能尚未更新，这一分支传 `becoming_visible=true` 绕过 `IsWindowVisible` 判断，否则黑底要等第一次激活/移动才冒出来。`WM_NCDESTROY` 把原 WndProc 写回并销毁黑窗、清空静态句柄。不设 Win32 owner、不设 topmost；`keep_bottom` 仍只压 mpv 宿主，不移动这块顶层窗。
- **验证口径（2026-12-25 探针）**：`test:regression` 和 Rust 单测不能证明像素合成，另起真实 release+生产模式+合成 mp4：顶层枚举自顶向下为弹幕层、主窗、黑底；主窗正常播放纯色测试卡不被遮；临时 `ShowWindow(mpvHost, SW_HIDE)` 模拟整块视频面没跟上，洞内 12920 个等距采样全为 `RGB(15,17,22)`（原生黑底经页面暗色层后的应用同款近黑 `#0f1116`，没有后方窗口/壁纸内容）。对主窗调 `SetWindowPos` 改外框，函数返回当拍黑底矩形已等于新客户区，而 mpv 宿主仍是旧矩形并越出裁切边界；随后宿主追上来，黑底始终匹配。最小化后黑底 `visible=False`，还原后 `visible=True` 且矩形匹配；`WM_CLOSE` 正常退出、`mpv`/应用残留 0。详见 report 顶部 UX 段。
- 单测 2 条：类名 / 宽字符串编码、空句柄必须 Err 而不是拿 0 去调 Win32；黑底的像素/跟随行为靠上述真实窗口探针，纯单测不覆盖。

### 3.6 `open_file.rs` — 命令行 / 文件关联打开

Windows 没有 macOS 的 `RunEvent::Opened`，用户右键「打开方式」或双击关联文件时，系统只把路径塞进 argv。

```rust
pub const OPEN_FILE_EVENT: &str = "bplayer://open-file";
pub fn video_from_args(args) -> Option<String>        // argv 解析（纯函数，可单测）
pub fn stash(app, path)                               // 存 state + emit 事件
take_open_file(state) -> Option<String>               // 取一次即清空
```

- `video_from_args`：跳过 `argv[0]` → 认 `--open <path>` 显式写法 → `-` / `--` 开头当开关跳过（Tauri / WebView2 会塞自己的参数）→ 第一个「扩展名在 `VIDEO_EXTS` 里**且 `path.is_file()`**」的参数胜出，后面忽略。要求文件真实存在，是因为用户可能把字幕/弹幕/任意文件关联过来。
- **两条入口分开处理**，因为前端就绪状态不同：
  - 首次启动：参数在自己 argv 里，但 webview 还没加载完 → `setup` 存进 `PendingOpen`，前端初始化完 `invoke('take_open_file')` 取。
  - 已有实例：`single-instance` 插件把第二个进程的 argv 用 `WM_COPYDATA` 转发过来 → 走 `stash` 存 state **再** emit 事件，界面立刻换片。emit 失败（前端还没监听）不算错误，state 里还有值，两条路互为兜底。

### 3.7 `autostart.rs` — 开机自启

```rust
get_autostart() -> bool
set_autostart(enable) -> Result<bool, String>
```

- 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名固定英文 `Danmuku Video Player`（中文键名在部分系统上编码异常），路径统一加引号。
- 用注册表而不是任务计划：删掉这个值就彻底停用，不需要额外组件。`exists()` 用 `RegGetValueW` 判断，`set(false)` 走 `RegDeleteKeyValueW`。
- 整模块 `#![cfg(windows)]`。

### 3.8 前端总览：单文件 IIFE 的结构

`src/index.html` 约 **3410 行**（对齐 main 的循环/下一集/去重/跳播/字幕面板之后），**CSS 与 JS 全部内联、无构建步骤**、ES5 风格大 IIFE。播放内核是 mpv：`src/native-player.js` 负责接线（`window.DesktopNativePlayer` / `window.DesktopMpv`），`src/native-timeline.js` 是假 `<video>` 垫片（时间轴/事件自己发）。

分区（行号为大致边界，改动时按注释找）：

| 行段 | 分区 |
|---|---|
| ~530–1130 | 状态与工具（`appSettings` / 设置与循环纯函数、`$()`、`toast()`、`invoke` 包装） |
| ~1130–1530 | `createPlayer` / 弹幕工具（全片队列、去重、窗口、跳播补场）/ 断点续播纯函数 |
| ~1530–1980 | 全屏桥 `installMpvFullscreen` / 画面适配 `syncMpvRect` / `applyMpvFit` |
| ~1990–2140 | 控制栏：画面适配 / 停止 / 下一集 / 循环方式设置项 |
| ~2140–2330 | 字幕样式存档 + `pushMpvSubtitleStyle` / 密度控制 |
| ~2350–2600 | `initDesktop`（列表、打开文件夹自动开播、换片 `desktopLoadVideo`）/ mpv 轨道菜单 |
| ~2930 | 停止播放（回空态） |
| ~3130+ | 设置页、字幕面板、拖放、命令行/文件关联、自动下一集/重播、`onTracks` 订阅 |

主要运行时状态：

```js
var appSettings   = { fit: 'contain', loop: 'list' }; // 画面适配 + 循环方式（存档 VER 6）
var art           = null;                 // Artplayer 实例
var danmakuList   = [];                   // 播放器格式的弹幕数组
var mpvMode       = !!mpvLayer();         // 有接线层才走 mpv 通路
var mpvAudioList  = [];                   // mpv track-list 音频轨镜像（菜单/信息卡数据源）
var mpvSubList    = [];                   // mpv track-list 字幕轨镜像
var subItems      = [];                   // 字幕菜单条目（mpv 轨 + 拖入的外挂文件）
var mountedSubId  = '';                   // 当前挂载的字幕条目 id；'' = 关闭
var subDelayMs    = 0;                    // 当前片字幕延时（下发 sub-delay，换片归零）
```

**作用域陷阱**：`createPlayer` 在 2 空格缩进，播放器相关逻辑（字幕/音轨菜单、`desktopLoadVideo`、`stopPlayback`）在 4 空格缩进的块里。**块内 `function` 声明不外泄**，跨层调用会 `ReferenceError`。要跨层用就挪到外层或挂到对象上。

### 3.9 播放器装配与文件打开

- **播放内核是 mpv**：`createPlayer` 在构造 Artplayer 之前先 `mpv.attach()`，用垫片（假 `<video>`）顶替模板里的真元素（`option.proxy`），时间轴/媒体事件全由 `native-timeline.js` 伪造 —— 弹幕插件与进度条零改动。
- **不再用 asset 协议喂 `<video>`，也不再设 `crossOrigin` / WebAudio 隔离**：P3 已把「Chromium 解码 + 音频隔离/转码」整条链路删除，音轨全部由 mpv 直接解码输出（mpv 只有一路音频，不存在双声）。
- 打开单个文件：`pick_video` → `fs_stat`（判 `file` / `dir` / `missing`）→ `desktopLoadVideo` → `mpvOpenVideoAsync`（`DesktopNativePlayer.open` + 复位黏性 `sid`）→ `setVideoFromUrl`（只作为垫片换源信号）→ `mpvEnterPlayback`（显示宿主子窗口并对齐矩形）→ `refreshTracks()`（按 track-list 建菜单）。
- 打开文件夹：`scan_folder` 产出剧集列表（`Episode { path, name, hasDanmaku }`），按自然序排列；「打开文件夹」走 `openFolderAndPlay(dir)`，拖入目录走同一套 `scan → folderStartIndex → desktopLoadVideo` 流程并各自保留拖放/换片代际守卫 —— 扫完立刻从第一集开播（`folderStartIndex`：有剧集返回 0，空/坏数据返回 -1 只弹列表不播），双击切集走**同源换集**路径（不重建播放器）。
- 拖放：拖入视频 = 打开；拖入字幕 = 登记进字幕菜单并立即挂载（`addDroppedSubtitle` → `mountMpvSubtitle`）；拖入弹幕 XML/JSON = 登记并应用。
- 换片不再需要取消后台转码任务（P3 之后没有转码任务）；只需 `mpvOpenVideoAsync` + `pushMpvSubtitleStyle(true)`（延时/位置跨文件重推）+ `applyMpvFit()`。
- **全屏**：`createPlayer` 在 mpv 模式下调用 `installMpvFullscreen()` 拦截标准 Fullscreen API。`Element.prototype.requestFullscreen` 改走 `window_set_fullscreen(true)`，`Document.prototype.exitFullscreen` 改走 `false`，并用假 `document.fullscreenElement` 驱动 Artplayer/screenfull 的 `fullscreenchange` 状态；`body.bplayer-native-fs` 期间藏 `.toolbar`/`.infobar`、把 `.stage` 固定为 `100vw×100vh`；Esc 由前端捕获后调 `exitFullscreen`（原生窗口不会自动退）。不要改回浏览器原生全屏，也不要移动 Artplayer 的 DOM。

### 3.10 弹幕

- 源格式 B 站 XML / JSON，解析成全量 `danmakuList`；配对规则在 Rust `pair_danmaku`（xml 优先、忽略大小写、64 MB 上限）；`danmakuManual` 令牌只有**非空的手动选择**才置位。自动配对不弹 toast，手动装载才提示；没有同名弹幕时静默。
- **装进插件的队列只有一条路**：`danmakuQueue()` = `densityFilter(dedupeOnScreen(filterDanmaku(danmakuList), danmakuOnScreenSeconds()))`（屏蔽 → 同屏去重 → 密度抽样）。`applyDanmaku()`、密度面板的「保留 N 条」统计、`window.Bplayer.density.kept` 全走它，**不要在别处再拼一次 `densityFilter(filterDanmaku(...))`**。
- **原生模式整份下发，DOM 回退才窗口化**：`nativeDanmaku.active` 时 `applyDanmaku()` 将 `danmakuQueue()` 的整份已过滤结果交给 `nativeDanmakuSendAll()`（`text/start/mode/color`，`start` 为秒），记录 `queueGeneration/queueCount`，不启动 150 s 滚窗 timer；`danmakuLoadWindow()`、`startDanmakuWindowScroll()`、`danmakuCatchUpOnSeek()` 对原生激活直接跳过，seek/暂停/倍速只靠同步样本。字体样式单独 `nativeDanmakuSendStyle()`；屏蔽/去重/密度或同步时长因倍速变化时重发整份，清空显式发空数组。原生关闭/失败后仍走 DOM 的 `danmakuWindowQueue(t)` ±180 s、每 150 s `p.load()` 和 `seekTo` 补场，`danmakuWindowGen` 丢弃晚到旧重载；全量 `danmakuList` 不截断。浏览器/DOM 的 `p.load` 路径本身不因完整队列变大而改变。
- **隐藏同屏重复弹幕**（默认开，勾选项在「🚫 弹幕屏蔽」浮窗里，跟词库存同一个 `bplayer_block_config`，带 `BLOCK_VER = 2`）：`dedupeOnScreen(list, seconds)` 按时间顺序扫，同一 `danmakuKey()`（压空白 + 忽略大小写，不碰标点）距上一条保留项 < `seconds` 才丢；`danmakuOnScreenSeconds()` 取插件 `option.speed`（同步倍速时再除以播放倍速）。速度档位或倍速变化（config / `ratechange`）经 `reapplyDanmakuIfSpanChanged()` 只在窗口真的变了才重装，`applyingDanmaku` 挡住自我触发。
- **跳播补场**：插件新增 `p.seekTo(t)`（`src/vendor/artplayer-plugin-danmuku.js`）把应还在屏上的条目直接放进 `states.ready` 并打 `$skipAt/$skipFrac/$skipRest`，放出时 `refit()` 按当前时间重算、`roll()` 两步赋值。触发有两条：`art.on('seek')` 直接受理；原生 `seeking` 经 `scheduleDanmakuFlushOnSeek()` 只在位置相对最近 `timeupdate` 超出 3 秒时当跳播。`scheduleDanmakuFlush()` 同一落点 1.5 秒内只处理一次；换片清空基准。mpv 下若恰逢窗口 `load()` 未完成，先记落点，等 load 完成再 `seekTo`；期间又跳/换窗则丢弃旧落点。

### 3.11 字幕（全部由 mpv 渲染）

**数据源**：mpv 的 `track-list` 里 `type === 'sub'` 的轨。菜单两类条目：

- `kind 'mpv'`：已经在 track-list 里的轨（内嵌，或 `--sub-auto=fuzzy` 已拉起的外挂）→ `setSid(id)`。**绝不能再 `addSub` 一遍**，否则同一条字幕会出现两条同名轨（手机仓实测踩过）。
- `kind 'mpvFile'`：用户拖进来、mpv 还没拉起的磁盘文件 → `addSub(path, true)`。
- **菜单顺序对齐 main：外挂（含拖入）排在前面，内嵌轨排在后面**；mpv 的 track-list 可能把外挂放末尾，`refreshMpvMenus()` 必须分桶后再 `extItems.concat(embItems)`，不能直接按返回顺序渲染。
- **用户未接管字幕时的自动挂载按 main 优先级**：外挂（含 `--sub-auto=fuzzy` 已拉起的同目录字幕）> 内嵌文本 `default` > 内嵌位图 `default` > 唯一一条内嵌文本轨 > 位图兜底 > 不选（多条未标默认的文本轨不替用户选）。双 `default` 时文本必须先于位图，不能按 track-list 顺序让 PGS 抢走 SRT；也不能盲选 `mpvSubList[0]`，否则外挂 ASS 会被内嵌 PGS 顶掉。**mpv 的 `sid=auto` 可能先按容器 default 选中内嵌 PGS，所以不能只在 `!selSub` 时才执行这套优先级**：没被手动接管时始终计算 `pickAutoSubtitle()`，与 mpv 当前 selected 不同就 `setSid(auto.id)`；`pickAutoSubtitle()` 为 null 而 mpv 擅自选了轨时 `setSid(null)`（多条文本无 default 时 main 不替用户选）。未手动接管时此逻辑可以覆盖 mpv 的预选，用户点菜单/拖入后才由 `subtitleManual` 接管。
- **手动令牌**：`subtitleManual`（菜单点选、拖入字幕文件置位）与 `subtitleAutoSuppressed`（手动关闭字幕置位）都声明在外层、换片在 `mpvOpenVideoAsync` 里一起复位。自动分支只受 `!subtitleAutoSuppressed && !subtitleManual && mpvSubList.length` 约束，`selSub` 只用来和 `pickAutoSubtitle()` 的结果比较（相同不下发、不同才改选/关闭）；若把 `!selSub` 加回准入条件，mpv 预选的内嵌 PGS 会挡住外挂 ASS。

**交互**：关闭字幕 = `setSid(null)`（mpv 写 `sid=no`，不能写 0）；换片 = `setSidAuto()`（`sid` 是黏性属性，不复位会「这集没字幕」）；菜单高亮只认 track-list 的 `selected`，换轨后由 `onTracks` / 重试重建。

**双渲染互斥已不存在**：Web 层字幕（blob / `<track>`）与 PGS 本地贴图层都随 P3 删除，唯一渲染方是 mpv（libass / 位图解码都在 mpv 内部）。

**样式与延时**（唯一出口 `pushMpvSubtitleStyle()`，按值去重）：

| UI | mpv 属性 | 说明 |
|---|---|---|
| 字号 32/38/44 | `sub-scale` | 32px 锚定 1.0，其余按比例（44→1.375） |
| 颜色 白/黄/青 | `sub-color` | `#RRGGBB` |
| 描边 开/关 | `sub-outline-size` | 3 / 0 |
| 位置（固定画面内底部） | `sub-pos` | 见下；面板不再提供位置选项 |
| 延时 ±10s | `sub-delay` | 换片归零并强制重推 |

`sub-pos` 有两套语义（手机仓 2026-11-19 实测）：**文本** = 百分比 × 窗口高；**位图（PGS/VobSub）** = 只平移画布下半部，`100` 才是「不动」。所以位图轨固定给 100，文本固定 95（离可见画面底边 5%，对齐 main 的固定布局；不再有「画面下方」选项）。判断类型**看 `codec`**，不能看 track-list 的 `image` 字段（mpv 对 `hdmv_pgs_subtitle` 返回 `image:false`）。

**已知差异（明确不移植）**：main `b20984b` 会在 Web 层用 96×96 canvas 每秒采样 `sampleContentBounds()` 检测「烧录黑边」（2.39:1 压进 16:9 的片源，黑边是帧像素、不是播放器留的边），再收窄字幕框；mpv 版删掉了 canvas/字幕贴图层，目前 `sub-pos` 固定 95/100，所以烧录黑边片的字幕仍会落进黑边。用户 2026-12-15 明确确认这是小体验问题、**不要求移植**，保留现状即可；不要为它引入 `cropdetect`/`vf-metadata` 或动态 `sub-pos` 复杂度（也不要误以为宿主窗口的 `videoPictureBox()` 能解决帧内黑边）。

### 3.12 音轨（mpv 直接解码）

- 数据源同样是 `track-list` 的 `type === 'audio'`；菜单点 `setAid(id)`、关闭所有音轨 `setAid(null)`（mpv 写 `aid=no`），高亮认 `selected`。
- 信息卡「音轨 N 条 / 当前音轨」跟 track-list 走（`updateAudioInfo`）。
- **没有**编码探测 / 死编码判定 / 转码 / 流式 MSE / 进度胶囊：P3 已把 `probe_mkv_tracks`、`classifyAudio` / `audioPlan` / `ensureAudioTrack`、`audio-stream`、`(AAC).mkv` 缓存路径整套删除。

### 3.13 画面适配与宿主窗口

- `appSettings.fit` 三态：`contain`（默认）/ `cover`（裁满）/ `fill`（拉伸）。
- `videoPictureBox(hostW, hostH, videoWidth, videoHeight, fit)` **仍然保留**：mpv 的渲染面是 WebView 底下的独立 Win32 子窗口，它的矩形必须按「实际可见画面」算（`syncMpvRect`），不能按容器算（有黑边时整体偏约 190px）。
- fit 通过 mpv 属性实现：contain = `panscan=0` + `video-aspect-override="no"`；cover = `panscan=1`；fill = `video-aspect-override = 宿主窗口宽高比`。`applyMpvFit()` 在矩形变化和 `applyFitMode` 链路里调用，按值去重（拖窗口每帧都触发）。
- `object-fit` 变化不触发 `ResizeObserver`，所以 `applyFitMode()` 直接调 `syncMpvRect()`；不再广播 `bplayer:fit`（消费方已删）。

### 3.14 断点续播 / 设置 / 命令行打开

- **断点续播**：`bplayer_resume` 存 `{ path, position, duration, updatedAt }` 数组；播放中每 5 秒节流写一次，`ended` 删该条，读取时丢弃 30 天前的记录。
- **设置页 / 循环方式**：设置弹窗与 main 一致，只有「开机自动启动」复选框与版本行，没有旧版 `.settings-desc` 说明和 `.settings-foot` mpv 页脚。`bplayer_settings` 存 `fit` + `loop`（`SETTINGS_VER = 6`，默认 `loop: 'list'`）；兼容 main 的带 loop 的 v5 和 mpv 旧 v5（只有 fit → loop 回落列表）及 v3/v4 的 fit；改了即存；自启动走 `get_autostart` / `set_autostart`。
- **字幕面板**：与 main 最终版一致，只有字号 / 颜色 / 描边 / 延时，没有位置行、保存按钮和底部说明。`bplayer_subtitle_style` 只存 `{ size, color, outline, ver: 2 }`：字号 / 颜色 / 描边改动即生效并落盘，「重置为默认」同样落盘；延时即时下发但永不落盘、换片归零。旧存档里的 `position` 字段一律忽略。
- **没有进度胶囊**（音轨转码/字幕抽取都随 P3 删除）。
- **命令行 / 文件关联**：启动后 `invoke('take_open_file')` 取首次参数；运行中监听 `bplayer://open-file` 事件换片。

### 3.15 循环方式与手动下一集

- 齿轮菜单（Artplayer `art.setting.add()`）里挂「循环方式」，三档 `list`（默认，末集回第一集）/ `one`（单集循环）/ `shuffle`（随机，除当前集候选里挑）；纯函数 `nextEpisodeIndex(mode, cur, len, rnd)` 等见 `LOOP_MODES` 附近。
- `art.on('video:ended')` → `window.__BplayerNext()`：`nextEpisodeIndex()` 返回 -1、等于当前集或单集循环时 `replayCurrent()`（`art.currentTime = 0; art.play()`，不重载）；否则 `desktopLoadVideo(ep, null, next)` 并接失败 toast。**不要设 `art.loop = true`**（会和这条重播竞争），不要改 native-player 的 `endedSent/eof` 逻辑。
- 控制栏左侧播放/暂停右边是手动「下一集」按钮 `#ctlNext`（`mountNextControl()`），走 `manualNextIndex()`：**单集循环下手动也真的换下一集**；列表 ≤1 或当前片不在列表时置灰，点击 `stopPropagation` 不穿透。可用性由 `window.__BplayerNextState()` 和 `refreshNextControl()` 算，`renderPlaylist()` 末尾和控制栏 `art.on('control', ...)` 显示时刷新。

### 3.16 原生弹幕覆盖层（默认 CPU 分层窗；旧 DirectComposition 为回退实验）

- **默认 CPU 流水与窗口 Z 序（2026-12-25，当前生效）**：默认走 `overlay_core.cpp` 的 `initCpuGraphics/drawAndPresentCpu/runCpuPresenter`，不初始化下面的 D3D11/D2D1/DComp；`BPLAYER_NATIVE_DANMAKU_CPU_LAYER=0` 才走旧 GPU 实验。`SpriteBaker` 后台线程用 DirectWrite `DrawTextLayout` 以白墨透明底/灰度 AA 得到字形覆盖蒙版（rawMax 即 F，不再用暗色彩色墨反推）；条目缓存键为 `(text, 颜色低24位)`，LRU 上限 2048 个条目（**按条目不按字节，像素内存尚无硬上限**，字号/设备变化清空）。渲染线程只取在屏项，把彩色预乘 sprite 混合进两块奇偶交替的 32bpp DIB，再交给独立 `cpuPresenter_` 线程异步 `UpdateLayeredWindow(ULW_ALPHA)`；当前帧派发前只回收上一帧的 ULW 结果。合成器节拍由 `waitForFrameSlot()` 里的 `DCompositionWaitForCompositorClock` 提供，`frameLimit=0` 默认无软件周期等待；显式 `frameLimit>0` 仍用现有 timer。**覆盖层不是 topmost、也不是 Win32 owned 窗**：提交线程以 `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`（无 `WS_EX_TOPMOST`、`hwndParent=nullptr`、`WS_POPUP`）创建独立 `BplayerDanmakuCpuLayer`；`cpuLayerAboveHost(layer, hostRoot)` 用 `GetWindow(layer, GW_HWNDNEXT)==hostRoot` 判断是否紧挨 Bplayer 主窗正上方，`placeCpuLayerAboveHost` 在每次 ULW 前和暂停/空闲 40 ms 看守中必要时 `SetWindowPos(layer, insertAfter, …, SWP_NOACTIVATE|SWP_NOOWNERZORDER[|SWP_SHOWWINDOW])` 把它插回主窗正上方。`insertAfter` 取 `GetWindow(hostRoot, GW_HWNDPREV)`（紧邻主窗上方的普通窗口），若那是 topmost 窗或为空则用 `HWND_TOP`——普通非 topmost 窗只能放在普通窗口带顶端，绝不能把 topmost 句柄传给 `insertAfter`。这样 mpv 子窗和 WebView 内容在它之下；普通第三方应用前置/覆盖 Bplayer 时在该层之上，弹幕随播放器一起被盖住；Bplayer 被重新激活时 Windows 只把主窗提到普通带顶端，下一帧/看守会立即贴回。`cpuOwnerRoot_` 是 `GetAncestor(hwnd_, GA_ROOT)` 得到的 Bplayer 顶层主窗，仅作 Z 序锚点，不是 Win32 owner。宿主不可见/最小化时（`IsWindow(cpuOwnerRoot_) && IsWindowVisible && !IsIconic`）提交线程 `ShowWindow(SW_HIDE)` 并跳过 ULW，恢复后 `SWP_SHOWWINDOW` 放回；`releaseGraphics` 先停并 join `SpriteBaker`，再置 `cpuStop` 唤醒并 join `cpuPresenter_`，随后析构分层窗与双 DIB。**禁止回退到跨线程 owned 窗**：`CreateWindowExW` 传主窗作 parent 会让进程卡死、激活调用 `BringWindowToTop` 挂住；`f025408` 原来的无 owner `WS_EX_TOPMOST/HWND_TOPMOST` 则会把弹幕留在所有普通软件顶层，正是 2026-12-25 修的 bug。旧 GPU 路径的 DComp/geometry realization 段保留作历史与回退说明，不是默认验收对象。
- **CPU 热路径的调度、清屏与控件争用（2026-12-25 UX 优化）**：默认 CPU 模式的 `Renderer::run` 调 `RenderThreadQos::updateCpu(active && playing && !occluded_)`：出帧时请求 HighQoS 并把渲染线程设 `THREAD_PRIORITY_ABOVE_NORMAL`，暂停/隐藏/空闲/退出交还系统自动；不调用 `DCompositionBoostCompositorClock(true)`、不用 `THREAD_PRIORITY_TIME_CRITICAL`。`runCpuPresenter` 创建提交线程后也从 `HIGHEST` 降为 `ABOVE_NORMAL`。这是为了不和同进程透明 WebView2 的输入/合成线程抢调度；旧 GPU 回退的 `RenderThreadQos::update` 仍是原来的实验参数，本次未改。`drawAndPresentCpu` 不再每帧 `memset` 整块 DIB（4K BGRA 每帧约 33 MB，165 Hz 约 5.5 GB/s 纯写）：成员 `cpuDirty_[2]` 给两块奇偶交替的 DIB 各自记上一帧实际写入的 sprite 矩形（每个可见 item 的裁剪后 `dx0,dy0,copyW,copyH`，在与像素混合同一处、写之前 push；初始化 `reserve(192)` 仅约 6 KB 缓冲），下一帧复用该 slot 时逐行只把旧矩形清零并 `clear()`，全透明帧因此能把上次内容擦干净。`ensureCpuTarget` 每次重建两块 DIB 都整块清零并清空脏表；`releaseGraphics` 也清脏表。新增任何直接写 `frameBits` 的路径必须同步记脏矩形，否则旧字会残留。
- **控件条动画 CSS（`src/index.html`）**：Artplayer 的 `.art-controls/.art-progress` 是 DOM，靠 `translateY(52.5px)`→`0` 滑入/滑出；`miniProgressBar` 下 `.art-bottom` 恒 `opacity:1`，原样式还对整块底栏做 0.2 s `transition:all`。覆盖规则把 `.art-bottom` 的过渡设 `none`，仅对 `.art-controls` 与 `.art-progress` 常驻 `will-change:transform; backface-visibility:hidden` 改为 0.16 s transform 过渡。只提升底栏高度的两层，不给根节点/`.art-bottom` 加 `will-change`，不碰 `src/vendor/*` 和弹幕层。CDP 合成探针（960×540、1280×860、DPR1）各阶段 rAF P50 约 6.1 ms、最大 ≤6.7 ms、>8 ms 0 帧；只说明 WebView 主线程节拍，不等于实际滑入滑出合成延迟或用户手感验收。
- **边界与启用（旧 GPU 回退路径）**：视频仍由 mpv 子进程解码；原生覆盖层在其宿主 HWND 上用独立 D3D11/D2D1/DirectWrite/DirectComposition 顶层 target 绘制弹幕，只画字形、其余透明，不经过 WebView 合成。`nativeDanmaku` 经 `mpv_native_status` 握手；`BPLAYER_NATIVE_DANMAKU=0/false/off/no` 完整回退 Artplayer DOM 插件。原生激活时清空插件队列、隐藏 `.art-danmuku`；回退时恢复 DOM 并重新 `applyDanmaku()`。覆盖层不接管普通字幕、不依赖 libass。
- **前端输入**：`nativeDanmakuSendStyle()` 先按插件逻辑字号取整，再乘 `devicePixelRatio` 下发物理像素（画布固定 96 DPI）；边距是比例、速度是秒，不乘 DPR。`nativeDanmakuSendAll()` 发送 `danmakuQueue()` 的整份屏蔽/去重/密度结果，经串行 `nativeDanmakuEnqueue` 调 `mpv_native_queue`；原生路径不下发窗口、不滚窗重载、不 `seekTo` 补场。`nativeDanmakuSyncNow()` 将 `{time, playing, rate, active}` 与单调时间入有界样本队列；250 ms 状态和 `play/pause/seek` 事件只触发同步。`window.__bplayerNativeDanmaku()` 暴露 active/style 键/`queueGeneration/queueCount/status` 供测试。
- **Rust 外壳 (`native_danmaku.rs`)**：`Overlay` 管理 C ABI 句柄、错误和最新 `NativeStatus`；`prepare_items` 清空文本/非有限 start/越界 mode，换行→空格、去控制字符，单条截 512 UTF-16，最多 200,000 条，全列表最多 8,000,000 UTF-16，稳定按 start 排序。颜色低 24 位 RGB 原样传给 C++。`NativeStats` 为 camelCase，`lastHr` 是 8 位 hex；C 镜像 `BplayerOverlayStats` 为 160 字节 POD。`mpv_native_frame_limit` 仅接受 `0/60/120/144/165/240`，`0` 为默认跟随显示。
- **平滑媒体时钟 (`overlay_clock.h`)**：`update(PlaybackSample{position,observed,rate,playing,duration})` 只接受严格递增 observed；连续段先推进内部模型到样本到达时刻，再用新斜率在未来 0.5 s 吸收残差，有效速率限基准 ±12%，单步仍前进；超过 `max(0.20,0.18*max(oldRate,newRate))` 秒的偏差才算不连续并重同步。暂停冻结到最后 `read()` 返回值，0.75 s 窗内前向补报/略滞后旧样本只吸收，超界或过期变化是真拖动；普通恢复从冻结位置按新速率继续，不补算暂停时长。换速从最近实际读取锚点换斜率；0.75 s 无原始位置进展后封顶停滞，正常 250 ms 重复样本不提前触发。`read` 单调不减，`reset` 清会话与计数。普通样式/队列重建/seek 不 reset；仅 `sync` 的 active 开关改变 `visibilityEpoch` 时重置。真实重同步在下一个成功提交帧标 `discontinuity`。
- **时间轴 (`overlay_timeline.h/.cpp`)**：纯 C++；`LayoutWorker` 拷贝已清洗队列为 `TimelineInput`，`buildTimeline` 稳定按 `(start,sourceIndex)` 排序、丢弃无效及过宽项（固定宽 > 视口、滚动宽 > 2 视口）、按唯一文本只调一次 DirectWrite 测宽、调用复用的 `planDanmakuLanes` 给每条写死车道与几何。滚动 `x(t)=xAtStartPx - (t-startSeconds)/(endSeconds-startSeconds) * travelPx`；固定返回 `xAtStartPx`。`end=start+speedSeconds` 三种模式一致；输出按 start 升序。`active(t,out)` 先清空复用容量，只在可能相交的 start 区间二分，再筛 `end>t`；只读、可乱序调用，不会补发早已结束项。拒绝项计数 `noLane/invalid/tooWide` 永不出现在时间轴。
- **后台快照与代际**：LayoutWorker 自己创建共享 `IDWriteFactory` 和字体格式，不占渲染线程。`Shared` 持 `queue/style/width/height/frameLimit/active/playing`、64 样本环；`set_queue` 换代、撤旧 snapshot 并立即通知；仅样式/resize 换代保留旧 snapshot 继续画，按 `changeCounter + lastLayoutChange` 约 180 ms 合并（内容变化不等）。构建每 1024 输入及测宽时查取消；发布须未取消且 `changeCounter/queueGeneration/layoutGeneration` 全匹配，迟到结果丢弃只计 `layoutCancelled`。`Snapshot{timeline,style,width,height,gens,createdAt}` 以 `shared_ptr` 原子替换。取消中或空队列不会发布旧条目；合法空列表发布空 Timeline 并透明。内存中保留清洗队列与时间轴两份数据，排布结果复制文本，不宣称零拷贝。
- **Renderer 热路径与帧槽**：D3D11 BGRA、D2D 单线程设备/上下文固定 96 DPI、像素单位、per-primitive AA、DComp topmost target。组合交换链用 `DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT`、`BufferCount=4`、链自身 `SetMaximumFrameLatency(3)`，句柄 `GetFrameLatencyWaitableObject()` 随 target 重建释放；设备级 `SetMaximumFrameLatency(1)` 已移除，它不覆盖 waitable 链。`frameLimit=0` 且播放/有内容时每帧先 `WaitForSingleObjectEx(frameWait_,100,FALSE)` 等交换链归还帧槽，再取 `now=qpcSeconds()`、`clock.read(now)`、按活跃项绘制、`EndDraw`、`Present(1,0)`；没有软件 sleep/周期 timer，只有显式 `frameLimit>0` 才懒建高分辨率 waitable timer。**延迟 1/缓冲 2 与延迟 2/缓冲 3 失焦后台仍会周期性少一帧，最终为延迟 3/缓冲 4**：最多 3 帧在途换余量，比双缓冲多两个 BGRA 缓冲（4K 约多 66 MB 图形内存）。暂停只保留最后帧（首次进入、样式/尺寸/队列变化、真实暂停拖动才画冻结位置）；隐藏/停止/无活跃条目透明一次后空闲等待；`DXGI_STATUS_OCCLUDED` 退避且不算失败。`dt` 是墙钟、`media` 来自平滑时钟，`xAt` 用该媒体秒线性算，故步长随媒体时间稳定。
- **失焦但可见的出帧优先级**：Windows 可把失焦窗口线程从 High 降到 Medium，后台实际出帧降到几十至百余 Hz 且 draw CPU 明显波动。`RenderThreadQos` 只在 `active && playing && !occluded_` 时对本渲染线程调 `SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, …)`，`ControlMask=THREAD_POWER_THROTTLING_EXECUTION_SPEED`、`StateMask=0` 请求 High；暂停、隐藏、空闲、被遮挡或退出恢复自动，不提升 WebView 整进程，不改注册表/电源计划、不用实时全局优先级或 `timeBeginPeriod`。`occluded_` 取最近一次 Present 结果；不支持该接口时只是不显式请求，仍由交换链节拍驱动。
- **SpriteBaker 白底外描边与缓存（2026-12-26 校准，当前生效）**：Renderer 按唯一文本缓存字形，容量 2048，LRU 满时 O(n) 淘汰最久未用；只给当前在屏项建，字号变化或设备释放时整批清空。候选字体链 SimHei、Microsoft YaHei UI、Microsoft YaHei、Microsoft JhengHei、Segoe UI。`getSprite` 设 `outlineWidth = enabled ? min(24, max(2, textFontSize_ * 0.10) * outlineStrength) : 0`，基准为物理像素并随字号/DPR 放大；插件界面强度 `outlineStrength`（默认1，显示100%）允许 **0.5..1**；`nativeDanmakuStyleFromPlugin` 乘0.75后只把物理倍率 **0.375..0.75** 下发原生，Rust/C++及烘焙 clamp 都按这个物理范围，默认/上限0.75。25px@DPR1 基准2.5px、界面100%有效1.875px，实际等于旧版75%档。存档写 `outlineScaleVer:2`；旧存档无标记时把旧倍率除以0.75迁成界面值，保留其它设置。关闭时没有黑底，输出 `Alpha=F`，不能再套一层 `S=F` 的叠加。`projection45` 与描边硬互斥且独立于强度：新增 `projection45` 字段贯穿 JS→Rust `NativeStyle`→C ABI `bplayer_overlay_set_style(..., int projection45)`→`Style`；投影开启时 outlineEnabled 归一为false，半径按0处理，强度滑块置灰但仍保存原值，切回描边沿用。投影烘焙不膨胀：把白墨覆盖 F 向右下平移 `max(2, round(物理fontSize×0.08))` 个物理像素作为黑色底层 S，无模糊，`padding=max(4, offset+1)`，同样以 `RGB=color×F, Alpha=F+S×(1−F)` 输出 PBGRA；F 与投影 F 在像素上可能重叠，公式仍按彩色填充盖黑底合成。`SpriteBaker::bake` 在同线程把 `DrawTextLayout` 以白色笔刷画到透明 `GUID_WICPixelFormat32bppPBGRA` WIC 位图，取每像素 RGB 最大值作为字形覆盖 F（白墨不存在暗色基值量化）；随后对 F 用欧氏圆盘核做灰度 max 膨胀得到剪影 S（只向外，不做高斯模糊），`reach=ceil(radius)`、`padding=max(4, reach+1)` 四周留透明余量，位图尺寸 `ceil(tm.width/height)+2*padding`；`BakedSprite.padding` 随结果进 `TextCacheEntry`，GPU 与 CPU 定位都用它。最后按 BGRA 自行着色到预乘 PBGRA：`RGB=(color×F+127)/255`，`A=min(255, F+(S×(255−F)+127)/255)`；黑色轮廓在下、彩色填充在上，填充覆盖率 F 不因描边而缩小。**不要退回**旧固定 3×3 邻域的1px膨胀（白/亮色在纯白或高光底只剩半透明灰线，高DPR更细）或四份整字偏移；旧的 `OutlineCollector/GlyphOutline/D2D1StrokeStyle` 是已删除的历史方案，不是现行代码。烘焙是后台线程的一次性预处理，临时 `coverage/silhouette` 每项各 w×h 字节，输出缓存像素随 padding 略增；失败项缓存无效/计数跳过，不在出帧线程重试。关/开描边、调强度或字号经 `ensureTextStyle` 合并处理：字体格式只在字号变化时重建，描边状态变化清整批 `layouts_`，新旧请求靠 `requestId` 区分；GPU/CPU 上传都读 sprite 自己的 `padding`。暂停重绘时若仍有 `Pending` sprite，渲染线程短轮询（4 ms）继续泵编组结果并重绘，直到全部 Ready/Failed；空闲暂停仍无限期等待，不做常驻轮询。设置入口在 Artplayer 弹幕菜单 `src/vendor/artplayer-plugin-danmuku.js`：`outline` 默认开、界面 `outlineStrength` 默认/max 1（显示100%）、滑块整数百分比50–100，关闭时滑块置灰且保留强度；`src/index.html` 默认值、存档白名单/旧值迁移与 `nativeDanmakuStyleFromPlugin`：界面值乘0.75后下发 `outlineEnabled/outlineStrength`，Rust 默认与规范化是物理倍率0.75/0.375..0.75。弹幕菜单同一 `.apd-config-other` 行在「弹幕描边」右边新增「斜45度投影」`projection45`（默认关），点击任一选项会显式切到对应模式；投影开启时 outline=false，描边强度行沿用置灰/不可点击样式（等于未勾选描边），强度值仍保留。DOM 回退在投影模式用硬阴影 `offsetpx offsetpx 0 rgba(0,0,0,1)`（offset由CSS字号算，最低2px），否则只保留单层 `0px 1px 2px rgba(0,0,0,.85)` 并按界面强度×0.75实时缩放（off=none），通过 `style.setProperty("text-shadow", …, "important")` 覆盖旧 `!important` 兜底规则，同时更新 `emit` 与暂停后的 `stop` 条目；它不是形态学描边。`draw_cpu_ms` 从 BeginDraw/pump 前到 Present 前，定义未变。
- **设备恢复**：`overlay_recovery.h` 仅把 `DXGI_ERROR_DEVICE_REMOVED (0x887A0005)`、`DXGI_ERROR_DEVICE_RESET (0x887A0007)`、`D2DERR_RECREATE_TARGET (0x8899000C)` 归可恢复，其余负 HRESULT 致命。EndDraw/Present/目标重建/init 失败按分类：释放并重建图形资源，退避 100/250/500 ms，最多 3 次后进入 `errorLatched`（status=2）不忙刷；新 queue/style/resize 才重新开始，成功则 `deviceRebuilds++`、继续原时钟与 Timeline，不清队列/快照。**只对分类/退避做了纯单测；真实 GPU 设备丢失恢复未实测**。
- **健康统计与轨迹**：`bplayer_overlay_get_stats` 锁内复制 POD，从 512 间隔环算 p50/p95；包含 status（0 ok/1 recovering/2 error）、frameLimit、frames/framesWithContent/lastActive、generations/builds/cancelled、rebuilds、droppedSamples、lastHr、accepted/rejected/stored/requested、presentFailures。每成功取得 `GetFrameStatistics` 才写 present_count/refresh_count，失败留空不拿提交次数冒充。`BPLAYER_NATIVE_DANMAKU_TRACE` 非空才分配 8192 条内存环并在正常退出 release flush CSV（默认零分配/不落盘）；环满后只保留最新 8192 条，`frame` 可从非 0 开始。CPU 版实际 26 列：分析器 `TRACE_COLUMNS` 的 21 列之后还有 `pump_ms,uploaded_sprites,enddraw_ms,gpu_priority_hr,render_qos`；CPU 路径 `present_hr`/`present_call_ms` 取自上一帧异步 ULW 结果与耗时，`wait_ms` 是等合成器时钟，`draw_cpu_ms=pump+paint`，`present_count/refresh_count` 仅旧 DXGI 路径有值；坐标只取实际成功取布局的首个滚动项，视口写参与 `xAt` 的 snapshot 宽高。`tests/native-trace.mjs` 是离线分析器，`--steady-from-ms/--steady-to-ms` 相对保留下来的首条 `qpc_s` 选窗口，见 `docs/testing.md`。
- **生命周期**：`MpvState::shutdown` 先 drop overlay 再销毁宿主窗口；`bplayer_overlay_destroy` 置 stop/cancel、唤醒两个 CV、join 渲染线程；`Renderer::run` 返回后 `renderMain` 再停/join LayoutWorker 才释放图形与退出 COM。`build.rs` 对 core/api/lanes/clock/recovery/timeline 源与头文件发 rerun-if-changed；漏掉新头会让 exe 静默留旧代码。完整性能/验收证据与未测项见 `docs/danmaku-renderer-smoothness-report.md`。
### 3.17 打包脚本（`scripts/`）

- `scripts/tauri.mjs` 是 `@tauri-apps/cli` 的薄包装：`npm run build` 与 `npm run tauri -- build` 都先启动原 CLI。Tauri 原生只能把 NSIS 安装包写到 `src-tauri/target/release/bundle/nsis/`（中间目录）；build 成功后包装器才扫描该目录里本次构建新生成（mtime 不早于启动前 2 秒）的 `.exe`，按 `scripts/installer-name.mjs` 规范化文件名并移入仓库根 `dist/`（`publishFreshInstallers()`，同版本重打直接替换 `dist/` 里的同名旧包；已是合规名的也要移动）。`src-tauri/target/.../nsis/` 不再是交付位置，历史安装包已统一归档在 `dist/`。
- `toGithubInstallerName()` 把空白替换为点号，并要求结果只含 ASCII 字母数字与 `.`、`_`、`-`（不能以点号结尾或含路径分隔符），否则抛错让构建失败。Tauri 2.12.4 没有 installerFilename 配置项，且不能改 `productName`（会改变安装目录/应用元数据），所以只能在 CLI 成功后改名；GitHub Release 上传也会把文件名里的空格替换为点号，本地直接产出同名文件后上传就不再发生二次改名。
- `npm run test:packaging` 单测 `toGithubInstallerName` 与 `publishFreshInstallers`：本次新生成的带空格/已合规安装包都改名并移入 `dist/`，同版本已有同名包被覆盖，非本次构建的旧包不被误挪，`--no-bundle` 不动 `dist/`，非法文件名被拒；同时单测 `release-manifest.mjs` 产出的 `latest.json`（版本、notes、`platforms.windows-x64` 的 name/size/sha256/url，版本不匹配与非法摘要抛错）。
- 打包脚本在检测到本次新生成的安装包并归档到 `dist/` 后，在 `dist/latest.json` 写更新清单；更新说明取环境变量 `BPLAYER_RELEASE_NOTES`（可空）。`dist/` 已加入仓库 `.gitignore`，只保留本地、不入库。发版时从 `dist/` 取 `latest.json` 和同版本安装包一起上传到同一个 GitHub Release，否则客户端 `releases/latest/download/latest.json` 会 404。

### 3.18 软件更新（`updater.rs` + 设置页/启动弹窗）

- **清单**：固定 URL `https://github.com/tiny-andr/danmuku-video-player/releases/latest/download/latest.json`（普通 Release 资产，不走 GitHub REST API，避免匿名 60 次/小时限流）。结构为 `{ version, notes, platforms: { "windows-x64": { name, size, sha256, url } } }`，解析也兼容单平台简写 `asset`。`sha256` 与 `size` 是硬门槛：缺失/非法、安装包名不合法或 URL 非 HTTPS 时 `asset_is_verifiable` 为 false，下载命令在发任何请求前就拒绝。
- **检查**：`updater_check` 走 `blocking()` + ureq（HTTPS/rustls ring，8 s 超时，`try_proxy_from_env`），只返回版本号更高且平台匹配的更新；启动后 1.2 s 自动查一次（`updatePrefs.autoCheck` 为 false 时跳过）。发现新版且版本号不等于 `skippedVersion` 时弹窗显示版本号与更新日志，按钮「立即更新 / 稍后 / 跳过此版本 / ✕」；点「立即更新」才调用 `updater_download` 并顺接 `updater_install`。设置页可手动「检查更新」、查看/重试、切换「跳过此版本/取消跳过」、关闭「启动时自动检查更新」。
- **下载与校验**：`updater_download` 在 `blocking()` 里流式写 `%TEMP%\bplayer-updater\<asset.name>`，通过 `updater://progress { downloaded, total }` 回传进度；完成后校验字节数等于清单 `size` 且 SHA-256 等于清单 `sha256`，不符就删除半成品并报错。校验通过的路径存进 `VerifiedDownload` state（`updater_install` 只认这份路径，不接受前端传任意 exe）。
- **安装**：`updater_install` 用 `cmd.exe /c "timeout /t 2 /nobreak >nul & \"<installer>\" /S /R"`（隐藏窗口）启动官方 Tauri NSIS 安装器；`/S` 静默安装、`/R` 安装完自动重开程序，先等 2 s 让当前进程退出释放 exe，随后 `app.exit(0)`。缺摘要时弹窗给「打开发布页」按钮（`updater_open_releases`）。
- **前端存档**：`bplayer_update`（`UPDATE_PREFS_VER = 1`）只存 `{ autoCheck, skippedVersion, ver }`；旧存档/坏 JSON 回落到 `{ autoCheck: true, skippedVersion: '' }`。跳过只抑制启动弹窗，设置页手动检查仍显示该版本并可更新。
- `window.__bplayerUpdateDebug` 暴露状态给 `window.Bplayer.update`（CDP 验证用）；`updater_check/download/install/open_releases` 都注册在 `lib.rs` 的 `generate_handler!` 里。

### 3.19 Windows UI Automation / 键盘无障碍层（2026-12-26，`src/index.html`）

- **边界**：不修改 `src/vendor/artplayer.js` 与 `src/vendor/artplayer-plugin-danmuku.js`，不增加隐藏 HTTP 接口；全在 `src/index.html` 的 CSS 与主 IIFE 内做 DOM 语义/焦点/原生控件叠层。所有业务动作仍走原有 click/input 监听器，鼠标外观和布局保持原样（仅 `:focus-visible`/`:focus-within` 显示焦点环/展开浮层）。
- **全局/浮窗**：工具栏 emoji 包裹 `aria-hidden`；`#btnPlaylist`/`#btnSettings` 带 `aria-controls`/`aria-expanded`（设置另有 `aria-haspopup=dialog`）；占位区是 `role=button tabindex=0 aria-label=打开视频文件` 并支持 Enter/Space；toast 为 `role=status`。弹幕密度/屏蔽/音轨/字幕是固定在右侧的非模态浮窗，`role=dialog aria-modal=false`，统一 `syncPanelAria()` 同步触发器展开态；打开时 `focusWhenVisible(panelFocusTarget(id))` 聚焦首个控件，关闭/ `Escape` 经 `closePanelAccessible()` 归还触发按钮。音轨/字幕列表项由可点击 div 改成原生 `<button type=button class=track-item aria-pressed>`，用 `data-focus-key` 在列表重建时保留焦点；选中轨道会按原逻辑自动收浮窗，`switchMpvAudio()`/`mountMpvSubtitle()` 也必须走 `closePanelAccessible(..., true)`，否则被移除的按钮会把焦点丢到 BODY。播放列表关闭时 `inert + aria-hidden`，开启后聚焦首个条目，列表重渲染按 `data-ep-index` 找回当前焦点。
- **模态与播报**：`#settingsMask`/`#updateMask` 遮罩是点击关闭热区，设 `role=none` 只作布局容器（否则 UIA 会多出匿名 Invoke Group），内部 `#settingsDialog`/更新弹窗 `role=dialog aria-modal=true`；`syncModalInert()` 对 `#appMain` 与嵌套遮罩设/撤 `inert`，`modalFocusables()`+document Tab 键首尾循环、Shift+Tab 反向循环，记录打开者并在关闭/Esc 后归还（更新弹窗同理）。`#settingsLive` 是模态内的 `.sr-only role=status aria-live=polite`：背景 inert 后 toast 不在 UIA 树，自动检查更新切换、自动启动失败/成功需要它播报。`#updStatus`/`#autostartStatus` 是可见 live region；更新下载两个进度容器设 `role=progressbar aria-label=更新下载进度 aria-valuemin=0 aria-valuemax=100 aria-valuenow`，`renderUpdaterProgress()` 同步数值/文本。自动启动失败会恢复复选框原状态并输出错误。
- **Artplayer 适配**（`installPlayerA11y()`/`installArtplayerBuiltins()`，在播放器挂载后调用）：播放/暂停图标、静音/取消静音、窗口全屏/原生全屏、`ctlFit`/`ctlStop`/`ctlNext` 与齿轮设 `role=button tabindex=0 aria-label`，Enter/Space 走 `activateOnPress()` 触发厂商原有 click 一次；齿轮 `aria-haspopup=menu aria-expanded`，`.art-settings` 展开时 `role=menu`、条目 `menuitem/menuitemradio` + `aria-checked`，roving tabindex + 方向键/Home/End/Enter/Esc，返回子菜单后回到首叶项；菜单隐藏时 `inert+aria-hidden`。进度条/音量叠透明原生 `<input type=range class="a11y-range a11y-progress-range/volume-range" aria-label=播放进度/音量>`，`input` 直接设 `art.currentTime` / `art.volume`（0 时同步 muted），时间/音量事件反向同步 value/aria-valuetext；外层装饰包装设 `role=none`。音量浮层默认 inert，`:focus-within`/`:hover` 时展开，失焦/移出后收回 inert。隐藏的 `.art-mask`/`video.art-video` 从 UIA 隐藏，根容器命名为“视频播放器”分组。**ARIA-only slider 不可接受**：已实测 WebView2 对 `role=slider` 的 UIA SetValue 只改可访问值，不触发应用状态；因此不得用纯 ARIA 进度/音量替代原生 range。
- **弹幕插件适配**（`installDanmakuA11y()`/`syncDanmakuA11y()`）：开关/设置/样式/发送按钮命名并用 `activateOnPress`；配置模式项 `role=checkbox aria-checked`，防重叠/同步播放同理，描边/斜45度投影为互斥 `role=radio aria-checked`（投影开启时描边 range.disabled 且可访问状态同步）；样式模式/颜色为 `radiogroup` 内 `role=radio`，颜色中文名由 `DM_COLOR_NAMES` 映射。透明度/字号/速度/显示区域/描边强度各叠原生 `<input type=range class="a11y-dm-range">` 到 `.apd-slider`（父容器 `role=none`），`input` 调 `dmApplySlider()`→`p.config()`；`artplayerPluginDanmuku:config`、点击开关和 MutationObserver 同步插件真实 `p.option`、滑条值和 `aria-valuetext`。隐藏的 `.apd-config-panel`/`.apd-style-panel` 默认 `inert+aria-hidden`；图标 `aria-expanded`，点击在 `playerA11y.dm.*Pinned` 中切换并加 `.a11y-open` 固定显示（厂商 hover 逻辑不改），另一弹窗打开时互斥收拢；Esc 与外部 pointerdown 关闭并归还图标焦点。输入框 `aria-label=发送弹幕内容`，发送按钮 `aria-disabled` 随 `.apd-lock`。
- **已知边界**：适配器只保证 WebView2 DOM 经 UIA 暴露的语义/动作；原生 mpv 画面/字幕/弹幕覆盖层不是 DOM 控件。更新下载/安装、真实网络更新、真实全屏/全屏切换、真实高 DPI 及 NVDA/讲述人逐项听感未在隔离 mock 环境验证；`aria-expanded` 按钮在 UIA 仅提供 ExpandCollapse（不是 Invoke），齿轮菜单名称由厂商在每次点击后改写为“隐藏设置/显示设置”。

