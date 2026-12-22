# AGENTS.md

> **改完代码、验证通过后立刻维护本文件（AGENTS.md）——不要等提交。** 新增模块写进 §3「模块实现」，新踩的坑写进 §5「硬性约束」，行为有变就同步改已有描述。提交前再复核一遍，确保描述与最终代码一致。

给在这个仓库里改代码的 AI / 人类协作者。只写容易踩错、又不好从代码里一眼看出来的东西。

## 1. 这是什么

Tauri 2 桌面播放器：打开本机视频，自动配同目录的弹幕 XML 与字幕一起播。

- 前端**没有构建步骤**：`src/index.html` 是唯一入口，CSS 与 JS 全部内联，`src/vendor/` 下的 Artplayer 与两个插件是本地化副本，不走 CDN。
- 后端是 Rust，12 个文件（`lib.rs` + 10 个模块 + `main.rs`）：**没有转码/解析模块** —— 解码、渲染、字幕全交给 `mpv.exe` 子进程，Rust 侧只做 mpv 进程 / JSON IPC / Win32 宿主子窗口，以及文件系统、注册表命令与测试控制面的薄封装。弹幕的原生覆盖层是 C++/D3D11/D2D/DirectComposition，由 `native_danmaku.rs` 通过 C ABI 管理。

## 2. 代码地图

| 文件 | 职责 |
|---|---|
| `src/index.html` (~3410 行) | 整个前端。播放器装配、弹幕（去重/窗口/跳播补场）、mpv 轨道菜单（字幕/音轨）+ 字幕样式下发、画面适配、循环方式/下一集/打开文件夹自动开播、停止播放、断点续播、设置页、拖放 |
| `src/native-player.js` | mpv 接线层（`DesktopNativePlayer` / `DesktopMpv`）：异步 IPC + 事件，给 Artplayer 一个假 `<video>` 的 provider |
| `src/native-timeline.js` | 假 `<video>` 垫片：时间轴/事件由 mpv 的 250ms 状态推送伪造 |
| `src/vendor/artplayer.js` | 播放器内核，本地副本，**不要改** |
| `src/vendor/artplayer-plugin-danmuku.js` | 弹幕插件，本地副本，只在必要时打补丁（`.orig.js` 保留原版） |
| `src-tauri/src/lib.rs` | 命令注册与薄壳：文件系统命令（`fs_stat` / `scan_folder` / `scan_subtitles` / `pair_danmaku` / `read_text` / `reveal_path` / 选文件）、29 条 `mpv_*` 命令、`window_set_fullscreen`（mpv 原生全屏桥）、`MpvState` 与 250 ms 状态推送、旧缓存产物过滤（`CACHE_TAG` / `is_cache_name`） |
| `src-tauri/src/native_danmaku.rs` | 原生弹幕覆盖层的 Rust 外壳：DComp 句柄生命周期、队列清洗/排序、样式校验、`mpv_native_status/queue/style/sync` 四条命令（`BPLAYER_NATIVE_DANMAKU=0` 可禁用） |
| `src-tauri/native/overlay_core.cpp` / `overlay_api.h` | C++ 原生覆盖层：独立渲染线程、D3D11→D2D1→DirectWrite→DirectComposition；按时间外推画滚动/顶部/底部弹幕，透明背景、不参与 WebView2 合成 |
| `src-tauri/src/ipc.rs` | mpv JSON IPC 客户端（Windows 命名管道，`PeekNamedPipe` 轮询读）：命令收发、`request_id`/`event` 分发、断线感知 |
| `src-tauri/src/proc.rs` | mpv 子进程：16 条启动参数、`CREATE_NO_WINDOW`、Job Object（`KILL_ON_JOB_CLOSE`）、看门狗、`quit`→`kill` 收尾 |
| `src-tauri/src/hostwnd.rs` | Win32 宿主子窗口（mpv 的渲染容器）：`CreateWindowExW` / `MoveWindow` / `SetWindowPos(HWND_BOTTOM)` / 显隐 / 销毁 |
| `src-tauri/src/blocking.rs` | `blocking()`：把阻塞 IO 丢进 spawn_blocking 线程池，命令薄壳统一用它 |
| `src-tauri/src/open_file.rs` | 从命令行参数/文件关联打开视频：argv 解析、待打开文件 state、`take_open_file` 命令、`bplayer://open-file` 事件 |
| `src-tauri/src/autostart.rs` | 注册表 `Run` 项自启动 |
| `src-tauri/src/updater.rs` | 软件更新：读取 GitHub Release 静态 `latest.json`、下载安装包到临时目录并校验大小 + SHA-256、启动 NSIS 静默安装并重开；`updater_check/download/install/open_releases` 四条命令 |
| `scripts/tauri.mjs` / `scripts/installer-name.mjs` / `scripts/release-manifest.mjs` | Tauri CLI 包装器 + GitHub 合规安装包文件名规则；打包成功后重命名新生成的 NSIS `.exe`，并生成随 Release 上传的 `latest.json`（版本、更新说明、安装包名/大小/SHA-256/地址） |
| `src-tauri/src/testmode.rs` | 测试口子策略层：环境变量解析（默认关、半配置整体禁用的 fail-closed）、受门控命令 guard（updater 四条 / `set_autostart` / `reveal_path` / `pick_video` / `pick_folder`）、路径脱敏、`media_id`、`ready_action` 窗口策略、测试模式单实例旁路、`info_for` 握手信息 |
| `src-tauri/src/testctl.rs` | 仅回环 HTTP 控制面（`std::net` 手写、`127.0.0.1:0`、Host/Bearer/Content-Length/并发上限校验、discovery 原子写删）+ `PendingRpc` / `RpcCore` / `TauriControl` RPC 桥、`TestRuntime`、`/v1/shutdown` 收敛 |
| `tests/fixtures/mock-mpv.mjs` + `tests/helpers/test-app.mjs` | 测试模式协议级 mock mpv（Node 命名管道 JSON IPC，由 Job Object 兜底回收）；测试启动器（隔离 runDir / WebView2 user data、discovery/uiReady 等待、`raw`/`rpc`/`shutdown`/`cleanup`、可选 CDP 端口） |
| `tests/mock-mpv.mjs` / `tests/test-mode-gate.mjs` / `tests/test-ids.mjs` / `tests/test-mode-e2e.mjs` / `tests/test-mode-focus.mjs` / `tests/playwright-smoke.mjs` / `tests/run-regression.mjs` | 测试口子验收：mock 协议自测、前端门控与生产一致性静态门、DOM testid/aria、回环 HTTP/RPC 端到端、不抢焦点、可选 Playwright CDP 冒烟、Node 回归汇总 |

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
- 另有 4 条 `mpv_native_*` 命令不经过 mpv IPC，直接走 `native_danmaku`；它们同样用 `blocking()` 包住，避免 DirectComposition/队列拷贝阻塞 Tauri 串行命令通道。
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

### 3.5 `hostwnd.rs` — Win32 宿主子窗口

mpv 的渲染表面画在这个子窗口上，透明 WebView2 叠在它前面。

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
- 单测 2 条：类名 / 宽字符串编码、空句柄必须 Err 而不是拿 0 去调 Win32。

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
- **全片队列按时间窗口注入**：`danmakuWindowQueue(t)` 只把 `[t-180s, t+180s]` 交给插件，播放中每 150 秒滚窗重载（`load()` 完成后再补跳播）；`danmakuWindowGen` 防止晚到的旧窗口重载把旧落点补到新位置。全量 `danmakuList` 不截断。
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

### 3.16 原生弹幕覆盖层（DirectComposition）

- **目标**：视频和弹幕在 mpv 出画路径上进入同一显示树，不再让透明 WebView2 为每帧重合成弹幕；前端仍负责解析、屏蔽、去重、密度、时间窗口与车道队列，C++ 只负责按时间画。
- **启用**：`nativeDanmaku` 初始化时调用 `mpv_native_status`；`BPLAYER_NATIVE_DANMAKU=0/false/off/no` 或环境缺失/无解码能力时回退到 Web 层弹幕。激活时 `body.bplayer-native-danmaku` 只藏 `.art-danmuku`，并 `p.config({danmuku:[]}); p.load()` 清空插件 Web 队列；关闭原生或失败时移除 body 类并重新 `applyDanmaku()` 恢复 DOM 渲染。
- **数据流**：`danmakuLoadWindow(t)` → `nativeDanmakuSendStyle()`（字号/透明度/速度/上下边距/显示模式/防重叠）+ `nativeDanmakuSendWindow()`（`mpv_native_queue`，字段 `text/start/mode/color`）；`nativeDanmakuSyncNow(state)` 经 250 ms mpv 状态与 `play/pause/seek` 事件节流发送 `{time, playing, rate, active}`，只在 key 变化时下发。`active` 同时受原生可用、弹幕可见（`p.option.visible`）、非 EOF 约束；C++ 在两次同步间按 `wall clock × rate` 外推时间。
- **样式与布局**：`native_danmaku.rs` 校验并 clamp 字号、边距、模式 mask；`overlay_core.cpp` 使用 DWrite 字体回退链（SimHei / Microsoft YaHei UI 等），固定 30 号在 4K 下偏小，因此前端按窗口高度换算字号（范围 16–96）；**没有**在素材里改普通字幕轨或 mpv 的 `sub-*` 属性。普通字幕仍由 mpv/libass 独立显示，两者可同时存在（真机与 IPC `sub-text` 已验证）。
- **队列清洗**：Rust 侧丢弃空文本/非有限时间/越界 mode，换行变空格、去控制字符、单条截 512 UTF-16、总量上限 2,000,000 单元 / 50,000 条，按 `start` 排序后交给 C++；颜色取低 24 位 RGB。C++ 侧按 `[t-duration, t]` 取出、按 mode 分车道（滚动 0 / 顶部 1 / 底部 2），同屏量受前端密度和窗口控制。
- **窗口与生命周期**：`lib.rs` 的 `MpvInner` 持有 `Overlay`；`mpv_init_impl` 在宿主窗口创建后 `Overlay::create(host)`，失败把原因写入 `overlay_error`；`MpvState::shutdown` 先 drop overlay 再销毁宿主窗口，`Drop` 调 `bplayer_overlay_destroy` 停止渲染线程并 join。`mpv_set_video_rect_impl` 每次更新宿主矩形后调用 `overlay.resize(client_size(host))`。C++ 以 `CreateTargetForHwnd(host_hwnd, TRUE)` 绑定 topmost DirectComposition 目标，渲染线程独占设备/线程，UI/mpv 线程只持锁改状态。
- **车道稳定性**：纯算法在 `src-tauri/native/overlay_lanes.h`（`planDanmakuLanes`），C++ 在 `overlay_core.cpp::ensureLaneAssignments` 里缓存每个队列条目的既定车道，只有样式/尺寸签名变化或队列真的换了才重算。队列窗口滚动或跳播时，仍在屏的条目按 `(start, mode, text)` 多重匹配沿用原车道；之前已丢弃的条目继续是 -1（不会中途补出来）。**严禁每帧重新挑道**：否则前一条飞走释放车道后，后面的条目会整条上移/下移，用户可见“上蹿下跳”。
- **头文件改动必须触发重建**：`build.rs` 对 `overlay_core.cpp`、`overlay_api.h`、`overlay_lanes.h` 都发 `cargo:rerun-if-changed`。只改 `overlay_lanes.h` 而漏掉它时，Cargo 不会重新编译 C++ 静态库，exe 会静默留着旧车道逻辑；换新头文件后确认 exe 时间戳变化，必要时 touch `overlay_core.cpp`。
- **验证**：`npm run test:native` 钉住颜色/样式换算、队列字段、状态同步去重；`npm run test:lanes` 编译 `overlay_lanes.h` 单测（入场定道、窗口滚动沿用、丢弃不冒头、固定/滚动互斥、重复 key）；`npm run test:seek` 覆盖窗口化分支；`npm run test:fullscreen` 覆盖标准全屏、窗口全屏不调原生全屏而走 `bplayer-web-fs` 铺满且不藏 Artplayer 控制栏、i18n 文案。真机冒烟见 `H:\tmp\bplayer-native-exp\notes\` 与 `H:\Project\Bplayer\research\danmaku-native-overlay-implementation.md`（原生标签、普通字幕共存、暂停/拖动/倍速、标准全屏与窗口全屏、禁用回退、静音测试）。

### 3.17 打包脚本（`scripts/`）

- `scripts/tauri.mjs` 是 `@tauri-apps/cli` 的薄包装：`npm run build` 与 `npm run tauri -- build` 都先启动原 CLI，build 成功后才扫描 `src-tauri/target/release/bundle/nsis/`，把本次构建新生成（mtime 不早于启动前 2 秒）的 `.exe` 按 `scripts/installer-name.mjs` 改名。
- `toGithubInstallerName()` 把空白替换为点号，并要求结果只含 ASCII 字母数字与 `.`、`_`、`-`（不能以点号结尾或含路径分隔符），否则抛错让构建失败。Tauri 2.12.4 没有 installerFilename 配置项，且不能改 `productName`（会改变安装目录/应用元数据），所以只能在 CLI 成功后改名；GitHub Release 上传也会把文件名里的空格替换为点号，本地直接产出同名文件后上传就不再发生二次改名。
- `npm run test:packaging` 单测 `toGithubInstallerName` 与 `normalizeFreshInstallers`：旧安装包（`--no-bundle` 不新建）原样保留，新生成的带空格安装包被改名，非法文件名被拒；同时单测 `release-manifest.mjs` 产出的 `latest.json`（版本、notes、`platforms.windows-x64` 的 name/size/sha256/url，版本不匹配与非法摘要抛错）。
- 打包脚本在检测到本次新生成的安装包后写 `src-tauri/target/release/bundle/nsis/latest.json`；更新说明取环境变量 `BPLAYER_RELEASE_NOTES`（可空）。发版时 `latest.json` 必须和安装包一起上传到同一个 GitHub Release，否则客户端 `releases/latest/download/latest.json` 会 404。

### 3.18 软件更新（`updater.rs` + 设置页/启动弹窗）

- **清单**：固定 URL `https://github.com/tiny-andr/danmuku-video-player/releases/latest/download/latest.json`（普通 Release 资产，不走 GitHub REST API，避免匿名 60 次/小时限流）。结构为 `{ version, notes, platforms: { "windows-x64": { name, size, sha256, url } } }`，解析也兼容单平台简写 `asset`。`sha256` 与 `size` 是硬门槛：缺失/非法、安装包名不合法或 URL 非 HTTPS 时 `asset_is_verifiable` 为 false，下载命令在发任何请求前就拒绝。
- **检查**：`updater_check` 走 `blocking()` + ureq（HTTPS/rustls ring，8 s 超时，`try_proxy_from_env`），只返回版本号更高且平台匹配的更新；启动后 1.2 s 自动查一次（`updatePrefs.autoCheck` 为 false 时跳过）。发现新版且版本号不等于 `skippedVersion` 时弹窗显示版本号与更新日志，按钮「立即更新 / 稍后 / 跳过此版本 / ✕」；点「立即更新」才调用 `updater_download` 并顺接 `updater_install`。设置页可手动「检查更新」、查看/重试、切换「跳过此版本/取消跳过」、关闭「启动时自动检查更新」。
- **下载与校验**：`updater_download` 在 `blocking()` 里流式写 `%TEMP%\bplayer-updater\<asset.name>`，通过 `updater://progress { downloaded, total }` 回传进度；完成后校验字节数等于清单 `size` 且 SHA-256 等于清单 `sha256`，不符就删除半成品并报错。校验通过的路径存进 `VerifiedDownload` state（`updater_install` 只认这份路径，不接受前端传任意 exe）。
- **安装**：`updater_install` 用 `cmd.exe /c "timeout /t 2 /nobreak >nul & \"<installer>\" /S /R"`（隐藏窗口）启动官方 Tauri NSIS 安装器；`/S` 静默安装、`/R` 安装完自动重开程序，先等 2 s 让当前进程退出释放 exe，随后 `app.exit(0)`。缺摘要时弹窗给「打开发布页」按钮（`updater_open_releases`）。
- **前端存档**：`bplayer_update`（`UPDATE_PREFS_VER = 1`）只存 `{ autoCheck, skippedVersion, ver }`；旧存档/坏 JSON 回落到 `{ autoCheck: true, skippedVersion: '' }`。跳过只抑制启动弹窗，设置页手动检查仍显示该版本并可更新。
- `window.__bplayerUpdateDebug` 暴露状态给 `window.Bplayer.update`（CDP 验证用）；`updater_check/download/install/open_releases` 都注册在 `lib.rs` 的 `generate_handler!` 里。

## 4. 构建与验证

```powershell
npm run build -- --no-bundle        # 只编 exe，不出安装包（迭代时用这个）
npm run build                       # 出 NSIS 安装包，落在 src-tauri/target/release/bundle/nsis/
```

**验证界面改动必须把程序真跑起来看截图**，别只断言 DOM 状态。

调试用 CDP：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'
Start-Process 'src-tauri\target\release\danmuku-video-player.exe'
# 然后 http://127.0.0.1:9333/json 拿 webSocketDebuggerUrl，用 Runtime.evaluate 驱动
```

注意：`document.getElementById('someRange').value` 在面板**没打开过**时读到的是 HTML 初始值，不是运行时配置。验证默认值必须先把面板打开。

```powershell
cargo test --lib                     # Rust 单测 77 条（都不需要片源）：原有 50 条 + testmode 13 + testctl 13 + proc 新增 1
```

77 条构成：原 50 条（`lib.rs` 18、`open_file` 9、`ipc` 5、`proc` 原 2、`hostwnd` 2、`blocking` 1、`native_danmaku` 4、`updater` 9）+ 测试口子 27 条：`testmode` 13（默认关/缺 token/坏 token/HTTP 缺绝对 discovery/全部启用/缺 mock 只禁止 mpv/guard 门控/media_id 稳定不透明/路径脱敏/info 不含 token/ready_action 与单实例三态）、`testctl` 13（Bearer、Host、体积/chunked、路由与方法、RPC 结果与错误映射、discovery 原子写删、并发上限 16、PendingRpc 投递/取消/迟到忽略/shutdown 排空 E_SHUTDOWN、rpc 未就绪 409、mpv 错误码脱敏）、`proc` 新增 1（spawn_with_args 把 mock 脚本参数排在 16 条 mpv 参数之前）。**没有需要片源或真 mpv 的单测**：真实播放链路靠 `tmp/` 下的探针实跑（见 `research/mpv-p1-rust.md` §7 / `mpv-p2-rust.md` §4，探针不入库）。

前端回归（从 `src/index.html` 抠真函数跑，不启动播放器）：

```powershell
npm run test:danmaku    # 同屏去重：danmakuKey/dedupeOnScreen/队列顺序
npm run test:seek       # 跳播补场判据 + 窗口化弹幕 + mpv 窗口 load 竞态
npm run test:loop       # 循环方式 + 手动下一集 + 设置存档 v5→v6 迁移
npm run test:next       # 控制栏下一集按钮：挂载、禁用、点击穿透、状态刷新
npm run test:folder     # 打开文件夹自动开播决策 folderStartIndex
npm run test:subtitle   # 字幕面板：无保存/位置/说明，改动与重置即保存，延时不落盘，mpv sub-pos 95/100，自动挂载优先级/手动令牌，设置弹窗无旧说明页脚
npm run test:native     # 原生弹幕桥：颜色/样式换算、窗口队列字段、外推时钟同步与去重
npm run test:lanes      # 原生车道纯 C++ 算法：入场定道、窗口滚动沿用、丢弃不冒头、固定互斥
npm run test:fullscreen # 标准全屏走 Tauri 原生全屏；窗口全屏走 bplayer-web-fs 铺满程序窗口并重算宿主矩形
npm run test:packaging  # 打包脚本：GitHub 合规安装包文件名、旧包不被误改、latest.json 生成
npm run test:updater    # 软件更新 UI 逻辑：更新存档回落、可验证性（缺 SHA/大小/非 https 拒绝）、进度百分比、关键 DOM/命令接线
```

测试口子验收（先 `cargo build --manifest-path src-tauri/Cargo.toml` 生成 debug exe；mock 不启动真 mpv，资源目录按 README 需已 `scripts/fetch-mpv.ps1` 或已复制 mpv 运行时）：

```powershell
npm run test:gate        # 前端测试模式门控 + 生产一致性静态门（配置未变/无网络框架依赖/文档存在）
npm run test:ids         # DOM data-testid 清单/唯一性/动态挂载片段/aria
npm run test:mock-mpv    # mock mpv JSON IPC 协议自测
npm run test:e2e         # 回环 HTTP/RPC 端到端 13 组：鉴权/打开/播放/点击/门控/脱敏/并发/清理
npm run test:focus       # 不抢焦点/hidden 模式/前台 HWND 与光标不动
npm run test:playwright  # 可选 Playwright connectOverCDP DOM 冒烟（playwright-core 仅连 WebView2 CDP，不下载浏览器）
npm run test:regression  # 既有 11 个 Node 回归 + test-mode-gate/test-ids/mock-mpv 顺序汇总（native-lanes 需 MSVC）
```

测试口子用法、HTTP/RPC 契约、环境变量、快照字段、mock 边界见 `docs/testing.md`。

改了 mpv 的 `ended` → 重播/换集路径后，静态测试不够：用短演示片确认 `replayCurrent()`（`currentTime=0; play()`）能再触发一次 `ended`，且上一部片的 EOF 残留不会误触发下一集。

前端那批「从 `index.html` 抠真函数跑」的脚本在 `H:\tmp\bplayer-audit\`（临时资产，系统清理可能删掉）；`tests/mpv-fullscreen.mjs` 已把全屏桥回归纳入仓库（标准全屏、窗口全屏、Esc、i18n 文案）。改前端后至少跑 `npm run test:fullscreen`、`syntax-check.mjs` + `node --check src/native-player.js`。

## 5. 硬性约束（都是踩过的坑）

**测试口子默认关、fail-closed、无生产副作用、必须脱敏**：`BPLAYER_TEST_MODE` 只有精确 `"1"` 且 `BPLAYER_TEST_TOKEN` 合法（`^[A-Za-z0-9_-]{32,128}$`）才启用；`BPLAYER_TEST_HTTP=1` 时 discovery 必须是绝对路径，否则整体禁用（不能出现策略门开了 HTTP 没开或反向的半启用）。HTTP 只能绑 `127.0.0.1:0`，校验 Host 回环 + Bearer 恒定时间比较，禁 CORS、单请求短连接、头 ≤8 KB、体 ≤64 KB、超时 15 s、并发 ≤16；日志只记方法/路由模板/状态码。测试响应/快照/错误/`invokeGuarded` 返回**不得**包含真实路径、片名、用户名、媒体标题、`diag` 原文；快照只给 `mediaId`（`m_`+12 hex）与通用文案。受门控命令（`updater_check/download/install/open_releases`、`set_autostart`、`reveal_path`、`pick_video`、`pick_folder`）在测试模式一律 `E_TEST_BLOCKED`，`get_autostart` 不拦；`updater.rs` / `autostart.rs` / `lib.rs` 新增任何带生产副作用的命令都必须先接 `testmode::guard`。测试模式跳过单实例互斥（`single_instance_enabled` = `!enabled`）仅为并行 E2E，生产必须保持官方插件第一个注册；`ui_ready`/800 ms 兜底按 `ready_action`：生产 `Focus` 不变，测试默认 `SW_SHOWNOACTIVATE` 不抢焦点，`BPLAYER_TEST_HIDDEN=1` 始终不显示。前端只有 `test_mode_info` 握手（enabled+protocol 1+features 含 `http-rpc`）通过才安装 `window.Bplayer.test` 与 `bplayer://test-rpc` 监听，且该安装只允许出现在 `enableTestMode` 内；测试模式不排启动自动更新检查。mock mpv 只在 `BPLAYER_TEST_NODE` + `BPLAYER_TEST_MPV_MOCK` 都存在时由测试专用分支启动（`proc::spawn_with_args`，仍绑 Job Object），缺失时 `mpv_init` 报 `E_TEST_MOCK_MISSING`，**绝不回退真实 mpv**，也不污染 `resolve_mpv` 生产顺序。`tauri.conf.json` / `capabilities/default.json` / `src/vendor/*` / `Cargo.toml` 依赖不得为测试口子改动；**禁止**把 `--remote-debugging-port` 写进任何生产配置或启动路径（只允许测试启动器经 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 按次传空闲回环端口）。测试产物只能写隔离 runDir：`WEBVIEW2_USER_DATA_FOLDER`、discovery、mock pidfile、夹具都放临时目录，测试结束清理自己启动的进程与目录。

**作用域**：`index.html` 是一个大 IIFE，但内部有二级块作用域——`createPlayer` 在 2 空格缩进，播放器相关逻辑（字幕/音轨菜单、`desktopLoadVideo`、`stopPlayback`）在 4 空格缩进的块里。**块内的函数声明不会外泄**，从外层调用会 `ReferenceError`。要跨层用，就显式挪到外层或挂到对象上。
**反过来也一样：内层能读外层，外层读不到内层**（2026-11-19 实测踩到）。给「播放器侧（4 空格块）」加状态变量时，如果外层 `mpvOpenVideoAsync`（2 空格）也要读写它，声明必须放在**外层**（跟 `var mpvFitKey` 一起），否则一开会弹 `ReferenceError: xxx is not defined` 的 toast、视频打不开且界面回空态 —— 而 `syntax-check.mjs` 只查语法、**查不出这种运行时作用域错误**，必须真跑一次打开视频才能发现。

**字幕自动挂靠前端补，别指望 mpv 自己选**：mpv 的 `sid=auto` 会按容器 default 自行预选（例如内嵌 PGS），外挂轨又可能排在内嵌轨后面，所以不能只在 `selSub` 为空时才补。`refreshMpvMenus()` 在用户本片没手动接管（`!subtitleManual`、`!subtitleAutoSuppressed`）时始终按 main 的优先级比较：`pickAutoSubtitle()` 依次选外挂、内嵌文本 default、内嵌位图 default、唯一内嵌文本轨、位图兜底；与 mpv 当前 selected 不同就 `setSid(auto.id)` 改选，多文本轨且无 default（`pickAutoSubtitle()` 为 null）时若 mpv 擅自选了就 `setSid(null)` 关掉。**用户手动「关闭字幕」后必须置 `subtitleAutoSuppressed = true`，菜单点选/拖入字幕必须置 `subtitleManual = true`**，否则下一次 track-list 刷新或 `addSub` 生效前空窗会把用户选择覆盖；两个令牌都在 `mpvOpenVideoAsync` 换片时复位。实机验证：Pan's Labyrinth 夹带外挂 ASS + 内嵌 PGS default，首播必须自动选中外挂 ASS，不能停在 mpv 预选的内嵌 Eng/SUP。

**启动白屏（2026-11-19 用户实测）**：窗口是 `transparent: true`，但 WebView2 在页面画出来之前那块 surface 是白的 → 双击后先闪一下白屏再出界面。修法两条一起上：①`tauri.conf.json` 的窗口 `visible: false` + `backgroundColor: "#0f1116"`；②前端首帧画完后双 rAF 里 `invoke('ui_ready')`，后端 `ui_ready` 才 `show()`。**必须有 800 ms 兜底 show**（setup 里起的线程）——前端脚本异常时窗口会一直藏着，那比白屏更难排查。别只删 `transparent` 了事：透明是 mpv 子窗口透出来的前提。

**快速拖拽缩放时视频四周露透明缝（2026-11-19 用户实测）**：宿主子窗口是独立 Win32 窗口，`resize` 事件里 `MoveWindow` 总比容器慢一拍，拖快时容器已经变大、宿主还停在旧尺寸，边缘露出没被填充的缝。修法：`window resize` 期间置 `mpvDragSizing`，`syncMpvRect()` 里改用**容器矩形**（`{x: rect.left, y: rect.top, w: cw, h: ch}`）撑满，停止缩放 220 ms 后再收紧到可见画面框。拖拽中不挖 `#pageBg` 的洞（整块容器都被 mpv 占着），mpv 自己 contain 留黑边。

**弹幕队列必须按时间窗口注入，全量喂给插件会每帧扫全片（2026-11-19 真片实测）**：用户拿一部 143 分钟、**61566 条**弹幕的片子（`All.Wishes.Come.True.2026.2160p...mkv`）测出来弹幕"走两步停一步"，而 mpv 画面不掉帧（开/关弹幕时 mpv 8 秒丢帧 24 vs 23，几乎一样）—— 卡的只有 WebView 这层。根因在弹幕插件 `update()`：它每帧遍历自己的 `wait`/`ready`/`emit` 三个状态数组，全量注入时等于每帧扫 61566 条，实测**每帧 JS 5–21ms、rAF 从 165fps 掉到 86fps**。修法是 `applyDanmaku()` 只注入**当前时间窗口**（`danmakuWindowSlice`：`[t-180s, t+180s]`），播放中每 150 秒滚一次窗口重新 `p.load()`，插件内部常驻 2–3 千条。**这不是"截断"**：全量仍留在 `danmakuList` 里，任意时间点都能看到该时段的弹幕（用户明确否决过"按顺序截断前 N 条"的做法 —— 那样只有片头有弹幕）。参考 B 站官方接口同样是分段加载：`x/v2/dm/web/seg.so`，`segment_index` 按 **6 分钟**一包、**每包上限 6000 条**（见 bilibili-API-collect 的 `danmaku_proto.md`），不是把整片弹幕一次下发。滚动 reload 会让屏幕上正在飞的弹幕闪一下，这是窗口化的必然代价，用"2.5 分钟闪一帧"换"每帧卡 10ms"。
**弹幕卡顿＝垫片时钟只有 4 Hz（2026-11-19 用户实测）**：`DesktopNativeTimeline.create()` 默认 `mode: 'interval'`，`currentTime` 每 250 ms 才跳一次；弹幕插件按它逐帧取时间，表现是「走两步停一步」（老版本用真 `<video>`，时间轴是浏览器逐帧推进的，所以没这问题）。**必须传 `mode: 'raf'` + `pollHz: 4` + `extrapolate: true`**：每帧用「锚点 + 墙钟 × 倍速」外推、250 ms 拉真实值校准。验收判据：连采 60 个 rAF 帧，`currentTime` 变化帧数应 > 55、最大单帧跳变 < 16 ms（修复前是 60 帧里只有 ~4 次变化）。

**原生弹幕层的边界（DirectComposition，2026-12-17 实机验证）**：覆盖层绑定到 `BplayerMpvHost` 宿主窗口；DComp target 的 `topmost=TRUE` 不能省，`false` 会被 mpv 的视频子窗口整个盖住。覆盖层必须在宿主创建之后、且与宿主同进程；C++ 线程自己建 D3D11/D2D1/DComp 设备，每次 `Draw` 都要 `BeginDraw/EndDraw` 并 `Present(1,0)`，只画弹幕字形，透明处不填背景，否则会遮挡视频或形成全屏黑层。**前端先在 JS 做完屏蔽/去重/密度/窗口**，原生层不再抽样，否则相对 DOM 会多出重复或超密弹幕；激活时清空插件 `danmuku` 队列并切掉 `.art-danmuku`，否则 DOM 和原生弹幕会双份显示。`BPLAYER_NATIVE_DANMAKU=0` 时必须能完整回退 DOM（实测 `.art-danmuku` 恢复 `display:block` 且插件有队列）。原生层不接管普通字幕、不依赖 libass 动画，暂停/拖动/倍速通过 `mpv_native_sync` 墙钟外推 + `play/pause/seek` 事件，不要改回 mpv `osd-overlay`（外部 overlay 在 mpv 0.42 只随视频帧重绘，4K HDR 实测最高约 23–28 更新/秒，60 Hz 面板也上不去）。**原生弹幕车道只能入场时定一次**：`planDanmakuLanes` 返回后 C++ 缓存并固定，窗口滚动时沿用旧条目车道、丢弃项保持 -1；不要为了“避让”每帧重选，否则前条离场会让后条整体跳行。**窗口全屏（Artplayer `fullscreenWeb`，按钮文案「窗口全屏」）只铺满应用程序窗口，绝不能调 Tauri 原生全屏**：原生全屏是标准全屏的路，会把整个显示器占掉。它必须与 1.3.6 的 WebView2 版一样盖住应用顶栏/信息栏：mpv 分支的 `#player` 在 `.stage` 里被 `overflow` 裁切，只让 Artplayer 给 `.art-video-player` 加 `.art-fullscreen-web` 不够（视频只铺满 stage，顶栏/信息栏和旧尺寸仍露着）。前端 `art.on('fullscreenWeb', ...)` 必须增删 `body.bplayer-web-fs`：CSS 把 `.stage` 提为 `position:fixed; inset:0; width:100vw; height:100vh; z-index:1`，藏 **应用自己的** `.toolbar`/`.infobar`，`#pageBg` 换黑但保留 clip-path 挖洞，然后 `syncMpvRect()` 重算宿主矩形。**不要隐藏 Artplayer 的 `.art-controls`/`.art-bottom`**：播放器自带控制栏（进度条/暂停/音量/弹幕设置等）是 1.3.6 窗口全屏里要保留的部分；之前的错误是误把应用顶栏 `.toolbar` 当成 Artplayer 控制栏，删掉 `bplayer-web-fs` 后用户实测退回“顶栏/信息栏仍在”的旧样子。标准全屏（原生）仍走自己的 `bplayer-native-fs`，与 `bplayer-web-fs` 各自独立。Artplayer 的 i18n 覆盖**必须放到 `'zh-cn'` 语言键下**：它的 `mergeDeep` 从空对象开始，顶层写 `'Web Fullscreen'` 不会改到语言表，tooltip 仍是旧文案。

**同屏去重不能用插件的 `beforeVisible` 钩子做**：`beforeVisible` 返回 false 只是这一帧不显示，条目仍留在 ready 池里每帧重试，前一条飞走后又会晚点冒出来。必须在装进插件前（`dedupeOnScreen`）直接不进队列；`option.filter` 也只判一次、被拒条目仍留 wait 池。去重与窗口化的唯一入口是 `danmakuQueue()`，密度面板统计和真实注入不能各算一遍。

**弹幕跳播的两条触发路径判据不同，别合并**：`art.on('seek')` 只由 Artplayer seek setter 发出（进度条/快捷键/点遮罩/自动续播），可直接受理；原生 `<video> seeking` 在长视频缓冲卡顿时也会发、位置几乎没动，必须经 `scheduleDanmakuFlushOnSeek()` 的「相对最近一次 `timeupdate` 超过 3 秒」判据。程序化赋 `art.currentTime`（断点续播、换源）不发 `seek`，靠原生 seeking 兜住。补场的几何全在插件 `seekTo/refit/roll`，不要在前端 `visible` 回调里改 transform；窗口化后跳播要等 `p.load()` 完成再 `seekTo`，晚到的旧 load 由代际号丢弃。

**全屏弹幕卡顿＝mpv 和透明 WebView2 抢 GPU（2026-12-15 用户实测）**：大分辨率片源全屏、高刷新率显示器下（本机 165 Hz），弹幕采用 CSS transition 走合成线程，等于每秒让透明 WebView2 整窗重合成 165 次；mpv 默认 `lanczos` 缩放 + HDR tone mapping 同时占 3D 引擎约 60%，两者相加超过可用帧预算，rAF 从 6 ms 掉到 27–40 ms，弹幕看起来一顿一顿。排查时先隐藏弹幕 / 暂停 mpv 做对照，并同时看 GPU 引擎计数与 CDP rAF 采样——弹幕时钟和队列长度此时都正常，不要误修回旧问题。`--scale=bicubic` 能把 mpv 3D 从约 61% 降到约 42%，明显缓解；要根治需把弹幕位移从 CSS transition 改为约 60 fps 的 JS 驱动（165 Hz 下的合成测试 0 次掉帧，lanczos 负载也能扛住），不要靠关弹幕或全局降低画质。

**mpv 通路全屏必须走 Tauri 原生窗口，不能触发 WebView2 HTML 全屏**：用户实测全屏有声音、有弹幕但整屏黑。Artplayer 原生全屏走 Fullscreen API；WebView2 真的进入 HTML 全屏后，整块 webview 变成不透明黑层，盖死下面独立的 `BplayerMpvHost` 子窗口（即使宿主 rect 正确、fake `<video>` 隐藏也黑）。修复是在 mpv 模式 `installMpvFullscreen()` 重写 `Element.prototype.requestFullscreen` / `Document.prototype.exitFullscreen`，改调 Rust `window_set_fullscreen` 切 Tauri 主窗口原生全屏；同时重写 `Document.prototype.fullscreenElement/fullscreenEnabled` 让 Artplayer 仍认为全屏成功（图标、`.art-fullscreen`、resize 事件照常）。全屏布局靠 `body.bplayer-native-fs`：藏 `.toolbar/.infobar`、`.stage` 固定铺满 `100vw×100vh` 且 `z-index` 只能高于背景、必须低于外侧浮层（当前 `1`；`.block-panel` 是 `70`、设置遮罩 `90`、播放列表 `60`，**不能设 9999** 否则全屏里点弹幕密度等按钮时面板会被 stage 盖住）、`#pageBg` 仅换黑底**不能去掉 clip-path 挖洞**（JS `setPageHole` 仍要在它上面挖出宿主矩形）。**不要用 `.art-video-player{position:fixed;...}` 或移动 DOM**：实测 fixed 根节点会被 stage 的 overflow/层级裁切并导致黑屏/工具栏残留，移动 DOM 又会让 `#player video` 等选择器取不到元素。原生全屏没有 Esc 自动退出，前端捕获阶段监听 Esc。退出后 Tauri 恢复原窗口位置/尺寸，需验证；不要用 `window.__TAURI__.window.getCurrentWindow().setFullscreen`（默认 ACL 拒绝 `plugin:window|set_fullscreen`）。

**音轨规则（mpv 内核）**：mpv 自己解码每一条音轨，默认按容器 `default` 标记选轨；前端只做菜单（`setAid`），**不要**再引入"探测内核能不能解 / 转码 / 隔离"这类逻辑 —— 那套（`probe_mkv_tracks` / `classifyAudio` / `pin` / `ensureAudioTrack`）已随 P3 整体删除。

**Windows 同步命名管道：一个线程阻塞读 + 另一线程写 = 死锁**（IPC 第一版就死在这）：Windows 的**同步**（非 `FILE_FLAG_OVERLAPPED`）句柄在同一 file object 上会串行化 I/O —— 一个线程挂在阻塞 `ReadFile` / `read_line` 上，另一线程的 `WriteFile` 就排队，32 字节的写也永远不返回（实测 `write_all` 8 秒不返回，不是慢是死锁）；`File::try_clone()` 复制的是新句柄但**同一个 file object**，躲不开。解法：读线程只 `PeekNamedPipe` 看有没有数据，有才 `ReadFile`，没有睡 2 ms —— 没有挂起 I/O，写永远不会被挡。**不要改回阻塞读**。

**`--wid` 只吃 uint32 十进制，嵌进去的子窗口是 `WS_DISABLED`**：`--wid` 在 win32 下就是 HWND，必须 `(hwnd as usize) as u32` 再按十进制给，带负号 / 十六进制 mpv 直接拒。mpv 会把宿主窗口里的子窗口 `EnableWindow(0)`，并且内嵌时**忽略 `--border` / `--fullscreen` / `--geometry`** —— 键盘鼠标进不去，全屏 / 加载 / 暂停一律得走 IPC（前端 → `mpv_*` 命令）。别再试图把快捷键 / 滚轮 / 右键菜单接回 mpv 默认绑定。

**`mpv.exe` 是 GUI 子系统，且硬依赖同目录 `vulkan-1.dll`**：PE Subsystem 实测 = 2（没有自己的控制台；同构建的 `mpv.com` 是 Subsystem=3 的控制台外壳），所以 `--version` 在 PowerShell 里重定向能拿到（实测 441 字节）也别指望它有控制台。**导入表里静态列着 `vulkan-1.dll`**（2026-11-19 实测），Windows 不带这个 DLL：打包时 `resources/mpv/` 必须带上它，漏了就是双击没反应（加载器在进程启动前就失败，没有报错窗口）。

**CSP 有两个不能动的例外**：`tauri.conf.json` 配了 CSP，但
- `style-src` 必须带 `'unsafe-inline'`，**并且**必须把 `style-src` 写进 `dangerousDisableAssetCspModification`。Tauri 编译期会给 style-src 注入 nonce，而 CSP 规范规定「sources 里有 nonce/hash 时 `unsafe-inline` 被忽略」，于是 Artplayer 运行时动态创建的 `<style>` 全被挡（实测 24 条 violation、界面样式失效）。
- `connect-src` 的 `blob:` 是旧 Web 层字幕（`fetch(blobUrl)`）留下的。mpv 接管后前端不再创建字幕 blob，这条可以随时收紧（`tauri.conf.json` 归 Rust / 打包侧改，收紧前先确认没有别的 `fetch(blob:)` 消费者）。
其余指令保持收紧（`script-src 'self'` 靠 Tauri 的 hash、`object-src 'none'`、`base-uri`、`frame-ancestors`）。改完用 `H:\tmp\bplayer-audit\verify-csp.mjs` 跑一遍，要求 violation = 0。

**读文件一律走 `read_capped`**：`MAX_READ_BYTES = 64 MB`，`read_text` / `pair_danmaku` 全走它。新增任何"整读进内存"的路径也必须走——一个几 GB 的损坏 .xml 能把进程 OOM 掉（不是报错，是进程直接消失）。弹幕路径超限按「没有弹幕」静默处理，文本路径返回 Err 给 toast。

**单实例 + 命令行打开**：用官方 `tauri-plugin-single-instance`（2.5.x），**必须注册成第一个 plugin**（`run()` 里 `.plugin(...)` 写在最前），第二个实例才会在 webview 创建前被拦下，不会先闪窗口、也不会抢 WebView2 用户数据目录。**不要退回手写命名互斥量**：手写版只能 `exit(0)`，用户双击另一个视频等于什么都没发生；插件会用 `WM_COPYDATA` 把第二个进程的 argv 转发给第一个实例。参数解析在 `open_file.rs::video_from_args`（只认 `VIDEO_EXTS` 里且**文件真实存在**的参数，跳过 `-`/`--` 开关）。两个入口：首次启动后端 `setup` 存 state、前端 `invoke('take_open_file')` 取（那时 webview 还没加载完，emit 必丢）；第二实例走 `stash` + emit `bplayer://open-file` 事件。Windows 没有 macOS 的 `RunEvent::Opened`，只能读 argv。`bundle.fileAssociations` 注册了 11 个视频扩展名。单实例的理由（迁移后变了）：两个实例会各 spawn 一个 mpv.exe（抢同一个音频设备、两个宿主子窗口叠在同一个主窗口上）、各开一条 IPC 与一份 4 Hz 状态推送，还会抢 WebView2 用户数据目录。

**命令必须 async + 走 `blocking()`**：Tauri 2 的同步命令**不冻窗口消息循环**（实测 3 秒的 SMB `fs_stat` 期间窗口 Responding 一直 True），但**所有 invoke 共用一条串行通道** —— 同一时刻慢命令 2997 ms，并发发起的本地快命令也是 2997 ms；改成 async + `crate::blocking::blocking(...)` 后快命令 2 ms。所以凡是做文件 IO / 等子进程 / 目录遍历的命令都要这么写，否则一条 SMB 断连能把挂字幕、探音轨、刷进度全堵在后面几十秒。例外不用改：`pick_video`/`pick_folder`（rfd 模态对话框要在主线程）、`autostart`（注册表毫秒级）；mpv 命令虽然只是 IPC 往返，也统一套壳（等回复同属阻塞段）。

**floating 面板互斥**：音轨、字幕、弹幕密度、弹幕屏蔽四个面板都用 `.block-panel`，固定在同一个 `right:16px; bottom:64px`。新加这类面板必须接进 `closeOtherPanels()`。

**画面定位一律按「实际可见画面」**：mpv 的宿主子窗口矩形必须用 `videoPictureBox(hostW, hostH, videoWidth, videoHeight, appSettings.fit)` 反算，**不能用容器尺寸**。默认 `fit = 'contain'`，有黑边时容器比真画面大一圈，按容器算会让画面整体偏出去（4:3 片在 16:9 窗口里偏约 190px）。`object-fit` 变化**不触发 `ResizeObserver`**（元素尺寸没变），所以 `applyFitMode()` 直接调 `syncMpvRect()` 重算并下发；字幕/位图的位置由 mpv 自己按 `sub-pos` 算，前端不再摆层。

**字幕样式/延时只走 mpv 属性**：字号→`sub-scale`、颜色→`sub-color`、描边→`sub-outline-size`、固定位置→`sub-pos`（文本 95 / 位图 100）、延时→`sub-delay`，统一经 `pushMpvSubtitleStyle()`（按值去重）。**不要**再改 Web 层 CSS 变量、不要再用 blob 位移 SRT 文本 —— 那些实现已随 P3 删除；mpv 的 `sub-pos` 对文本与位图是两套语义，判类型看 `codec`。**字幕面板必须保持 main 的「改动即保存」语义**：没有保存按钮、位置单选和说明 footer；不要退回「只有点保存才写 localStorage / 未保存预览不跨片」那套，否则用户改完样式换片就丢。

**三类存档语义别混**：`bplayer_settings`（齿轮页：P3 后只剩 `fit`，对齐 main 后存 `fit + loop`、`SETTINGS_VER = 6`，改动即存）、`bplayer_subtitle_style`（字幕样式 `size/color/outline/ver 2`，**改动与重置都立即落盘**；延时永不落盘）、`bplayer_resume`（播放位置，自动 5 秒节流存、`ended` 删、30 天过期）。新增任何一个存档都要带 `ver` 字段并对字段做白名单回落。`danmakuManual` 令牌：**只有非空的手动选择才置位**，否则自动配对永久失效。

**设置项改默认值**：`localStorage` 里已经存过的旧值会盖住新默认。凡是改默认值，必须同时升 `SETTINGS_VER` / `CONFIG_VER` / `DENSITY_VER` / `SUB_STYLE_VER` 并让旧存档（无版本号）回落到新默认，否则老用户看不到变化。**换了档位集合时，光升版本号还不够**：旧值可能落在新 `<option>` 列表之外，`sel.value = String(旧值)` 会把下拉框置成无选中（面板空白）而样式仍在生效 —— 必须在 `loadSubStyle` 里做显式档位映射（`SUB_SIZE_V1_MAP`，字幕字号 v1→v2 就是这么迁的）。

**循环 / 下一集 / 播完不能静默停住**：自动换集按 `appSettings.loop`（列表末集回第一集、单集重播、随机不挑自己）；手动下一集走 `manualNextIndex()`，单集循环下也必须真的换下一集；没有播放列表或当前片不在列表里时自动路径重播、手动按钮置灰。不要用 `art.loop = true` 或加第二条 `ended` 检测，mpv 的 `ended` 由 native-player 在 `eof` 上升沿合成、换片静默期和 `endedSent` 必须保留。`folderStartIndex()` 空目录返回 -1（只显示列表不播），打开文件夹成功不弹 toast。

**收敛段（done / stop / error）最容易漏，且漏得对称**：2026-11-18 的工程控制论评审扫出 9 处 P0/P1，全部集中在"回路的最后一步"——done 归属确认、stop 的状态复位、error 的收尾。规律是：**同一个受控状态有多条退出路径时，清理往往只写在其中一条上**（ended 复位续播令牌而 stop 不复位；换片清了菜单而停止没清；字幕选择变了而异步回调不校验归属）。加任何"进入"逻辑时，先数一遍这个状态有几条退出路径，再逐条写清理 —— 不对称就是缺陷。
**声明级 fail-closed ≠ 代码级 fail-closed**：写「绝不静默」这类承诺时，把承诺对应的**每个分支**过一遍（尤其 `if let Some(x)` 无 else 的静默旁路），并配一条单元测试钉住；没测试的承诺通常已经有洞。
**默认值会掩盖状态**：给「已收尾 / 未收尾」塞一个看起来合理的默认值（比如固定时长兜底）会让两种状态无法区分：收尾判断恒假（死代码）+ 兜底逻辑误伤合法长值。要区分就用哨兵（`f64::INFINITY`）并在每个出口显式收敛，不要用「看起来合理的默认值」。

**research/ 只归 main**：研究报告只在主工作树 `H:/Project/Bplayer`（固定检出 `main`）里写和提交。**禁止在主工作树里 `git checkout` / `git switch` 到其他分支**；要开发其他分支，另开临时工作树（`git -C H:/Project/Bplayer worktree add H:/Project/Bplayer-<名字> <分支>`），用完删除，别在主目录切分支。此前报告先在 `mpv-engine` 提交、又搬到不存在的 `research-docs` 工作树、最后才回到 `main`，每次切分支 `research/` 都会在目录里消失或被带着走 —— 不要重演。其他分支的工作树不创建、不提交 `research/` 下的文件。

**发版**：GitHub Release / tag / 上传资产要**每轮单独拿同意**，跟 git push 是两个独立的门。版本号要同时改 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处。发版资产里必须带上打包脚本产出的 `latest.json` 和同版本安装包（`latest.json` 的 `url` 指向同 tag 的安装包；GitHub 资产名空白已转成点号）。

**软件更新不能绕过摘要**：客户端只读可信清单（GitHub Release 固定资产），下载前 `asset_is_verifiable` 必须同时要 64 位 hex SHA-256、`size > 0`、合法安装包名与 HTTPS URL，缺一项就拒绝下载且不落盘；下载后必须同时核对字节数与 SHA-256，不符删除半成品；`updater_install` 只执行 `VerifiedDownload` state 里校验过的路径。install 走 NSIS `/S /R` 并先 `timeout /t 2` 等当前进程退出，不要改回直接覆盖运行中的 exe。`bplayer_update` 存档必须带 `ver` 并白名单回落；跳过版本只抑制启动弹窗，不能连手动检查一起隐藏。

## 6. 代码风格

- 注释用中文，解释**为什么**这么做（尤其是绕过某个引擎缺陷的地方），不要复述代码在做什么。
- 前端是 ES5 风格的 IIFE，别引入构建链或框架；新逻辑跟着现有的 `$()` / `toast()` / `invoke()` 走。
- Rust 侧错误一律 `Result<_, String>` 给前端直接显示，不要吞成 `Option`。
- 仓库只放代码。片源在各自视频旁边，别复制进仓库；临时脚本与测试素材放仓库外（`H:\tmp\`），仓库里不留 `tmp/`、`test*` 这类痕迹。
