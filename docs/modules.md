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
- **样式与布局**：`nativeDanmakuStyleFromPlugin()` 按插件语义把字号限制在 `[12, 播放器逻辑高度]` 并取整（默认 25 CSS px；百分比字号按逻辑高度换算），再乘 `window.devicePixelRatio` 得到物理像素字号下发。`overlay_core.cpp` 的 D3D/D2D/DWrite 画布固定 96 DPI（1 字号单位 = 1 物理像素），使用 DWrite 字体回退链（SimHei / Microsoft YaHei UI 等），并由 `native_danmaku.rs` / C++ clamp 到 8–160。`syncMpvRect()` 每次同步都调 `nativeDanmakuSendStyle()`，跨屏移动导致 DPR 变化时逻辑尺寸可能不变，但完整样式 `styleKey` 里的物理字号会变，从而自动重发 `mpv_native_style`；边距仍为高度比例、速度为秒数，不乘 DPR。**没有**在素材里改普通字幕轨或 mpv 的 `sub-*` 属性。普通字幕仍由 mpv/libass 独立显示，两者可同时存在（真机与 IPC `sub-text` 已验证）。
- **队列清洗**：Rust 侧丢弃空文本/非有限时间/越界 mode，换行变空格、去控制字符、单条截 512 UTF-16、总量上限 2,000,000 单元 / 50,000 条，按 `start` 排序后交给 C++；颜色取低 24 位 RGB。C++ 侧按 `[t-duration, t]` 取出、按 mode 分车道（滚动 0 / 顶部 1 / 底部 2），同屏量受前端密度和窗口控制。
- **窗口与生命周期**：`lib.rs` 的 `MpvInner` 持有 `Overlay`；`mpv_init_impl` 在宿主窗口创建后 `Overlay::create(host)`，失败把原因写入 `overlay_error`；`MpvState::shutdown` 先 drop overlay 再销毁宿主窗口，`Drop` 调 `bplayer_overlay_destroy` 停止渲染线程并 join。`mpv_set_video_rect_impl` 每次更新宿主矩形后调用 `overlay.resize(client_size(host))`。C++ 以 `CreateTargetForHwnd(host_hwnd, TRUE)` 绑定 topmost DirectComposition 目标，渲染线程独占设备/线程，UI/mpv 线程只持锁改状态。
- **车道稳定性**：纯算法在 `src-tauri/native/overlay_lanes.h`（`planDanmakuLanes`），C++ 在 `overlay_core.cpp::ensureLaneAssignments` 里缓存每个队列条目的既定车道，只有样式/尺寸签名变化或队列真的换了才重算。队列窗口滚动或跳播时，仍在屏的条目按 `(start, mode, text)` 多重匹配沿用原车道；之前已丢弃的条目继续是 -1（不会中途补出来）。**严禁每帧重新挑道**：否则前一条飞走释放车道后，后面的条目会整条上移/下移，用户可见“上蹿下跳”。
- **头文件改动必须触发重建**：`build.rs` 对 `overlay_core.cpp`、`overlay_api.h`、`overlay_lanes.h` 都发 `cargo:rerun-if-changed`。只改 `overlay_lanes.h` 而漏掉它时，Cargo 不会重新编译 C++ 静态库，exe 会静默留着旧车道逻辑；换新头文件后确认 exe 时间戳变化，必要时 touch `overlay_core.cpp`。
- **验证**：`npm run test:native` 钉住颜色/样式换算（含 100%/150%/200% DPR 字号与跨屏变化后重发）、队列字段、状态同步去重；`npm run test:lanes` 编译 `overlay_lanes.h` 单测（入场定道、窗口滚动沿用、丢弃不冒头、固定/滚动互斥、重复 key）；`npm run test:seek` 覆盖窗口化分支；`npm run test:fullscreen` 覆盖标准全屏、窗口全屏不调原生全屏而走 `bplayer-web-fs` 铺满且不藏 Artplayer 控制栏、i18n 文案。真机冒烟见 `H:\tmp\bplayer-native-exp\notes\` 与 `H:\Project\Bplayer\research\danmaku-native-overlay-implementation.md`（原生标签、普通字幕共存、暂停/拖动/倍速、标准全屏与窗口全屏、禁用回退、静音测试）。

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

