# mpv 内核 P1（Rust 侧）实现说明

> 分支 `mpv-engine`；日期 2026-11-19；本文件对应 P1 的**后端骨架**（`ipc.rs` / `proc.rs` /
> `hostwnd.rs` + `lib.rs` 的 mpv 段）。前端垫片（`src/native-player.js`、`src/native-timeline.js`）
> 由另一路交付，本文件只写它按契约调用的 Rust 面。
>
> 依据：`mpv-migration-plan.md` §5（P1 验收）、`mpv-spike-embed.md`（P0 实测：透明叠层 + `--wid`
> 可用）、`mpv-windows-facts.md`（协议/`--wid`/许可证/依赖等联网核实项）。

## 1. 交付物与分层

| 文件 | 职责 | 关键实现 |
|---|---|---|
| `src-tauri/src/ipc.rs` | 命名管道 JSON IPC 客户端（纯 std + windows-sys，不引第三方 IPC crate） | 单连接长连；读线程用 `PeekNamedPipe` 2 ms 轮询；按 `event`/`request_id` 分发；回复超时 3 s；断线立刻 Err |
| `src-tauri/src/proc.rs` | mpv 子进程 | 固定 13 条启动参数、`CREATE_NO_WINDOW`、Job Object（`KILL_ON_JOB_CLOSE`，从 `transcode.rs` **复制**，原文件保留）、`quit`→等 2 s→`kill`、2 s 看门狗 |
| `src-tauri/src/hostwnd.rs` | Win32 宿主子窗口（mpv 的渲染容器） | `RegisterClassExW`（`BLACK_BRUSH` 背景）、`CreateWindowExW(WS_CHILD\|WS_VISIBLE\|WS_CLIPCHILDREN)`、`SetWindowPos(HWND_BOTTOM)`、`MoveWindow`、`ShowWindow`、`DestroyWindow` |
| `src-tauri/src/lib.rs` | 状态 + 命令 + 事件 + 生命周期 | `MpvState`（进程/IPC/宿主/矩形/可见性/代际号）、20 条命令、250 ms `mpv://state` 推送、延迟自动初始化、关窗清理 |

`Cargo.toml` 只加 `windows-sys` 的三个 feature：`Win32_UI_WindowsAndMessaging`、
`Win32_Graphics_Gdi`、`Win32_System_LibraryLoader`，另外为 `PeekNamedPipe` 加了
`Win32_System_Pipes`（`Win32_Foundation` 原本已有）。

## 2. 运行时结构（线程与锁）

```
Tauri 主线程（事件循环）
 ├─ create_host_on_main：run_on_main_thread 里建宿主子窗口（父子窗口必须同线程）
 ├─ mpv-boot 线程：setup 后延迟 300 ms 自动 ensure_mpv_init（BPLAYER_DISABLE_MPV=1 可关）
 ├─ mpv-ipc-reader 线程：每 2 ms PeekNamedPipe，有数据才 ReadFile，按行分发
 ├─ mpv-watchdog 线程：每 2 s 查一次进程，死了发 mpv://died
 └─ mpv-state-push 线程：每 250 ms 批量读 13 个属性 → mpv://state
```

- `MpvState { inner: Arc<Mutex<MpvInner>>, init_lock: Arc<Mutex<()>> }`：进程 / IPC / 宿主
  HWND / 上次矩形 / `video_hidden` / 代际号 / `last_error` 都在 `MpvInner` 里，一把锁。
- `init_lock` 把「setup 的自动初始化」和「前端 `mpv_init`」串行化：没有它并发调用会各拉一个
  `mpv.exe`，两个进程抢同一个宿主窗口和音频设备，只有后者能连上管道。
- 看门狗/推流线程都带**代际号**：重新初始化（mpv 崩溃后前端重拉 `mpv_init`）时旧线程看到
  `generation` 变了就自己退场，不会把上一代的空状态推给前端。
- 锁内不做慢操作：`kill()` 等进程退出、`MoveWindow`、`emit` 都在锁外做。

## 3. 命令接口清单（前端对接用）

Tauri 2 的参数按**对象键**传；Rust 形参是 snake_case，前端用 camelCase 键（`startAt`→`start_at`）。
所有命令都是 `async` + `crate::blocking::blocking`（Tauri 的 invoke 共用一条串行通道，不把
阻塞段挪走会拖慢别的命令）。除 `mpv_status` 外失败都 reject，错误文案是给 toast 直读的中文。

| 命令 | 参数键 | 返回 | 说明 |
|---|---|---|---|
| `mpv_init()` | — | `()` | 幂等；失败 reject 原文（同时发 `mpv://init-error {message}`） |
| `mpv_open` | `{ path, startAt }` | `()` | **先 `pause=no` 再 `loadfile replace`**；`startAt>0` 时 3 s 内重试 `seek absolute` |
| `mpv_status()` | — | object | 见 §3.3；mpv 未就绪时字段全 `null` 且 `alive:false`，**永不 reject** |
| `mpv_tracks()` | — | JSON **字符串**（`track-list` 原样） | 前端 `JSON.parse`；属性不可用时 reject |
| `mpv_play()` / `mpv_pause()` | — | `()` | `pause=false/true` |
| `mpv_seek_to` | `{ seconds }` | `()` | `seek absolute` |
| `mpv_set_rate` | `{ v }` | `()` | `speed`，夹到 0.05..16 |
| `mpv_set_volume` | `{ v }` | `()` | `volume`，夹到 0..100 |
| `mpv_set_mute` | `{ muted }` | `()` | `mute` |
| `mpv_set_aid` / `mpv_set_sid` / `mpv_set_vid` | `{ aid }` / `{ sid }` / `{ vid }` | `()` | **`Option<i32>`**：数字=选轨，`null`=关闭（写 `"no"`；写 0 不是关闭） |
| `mpv_set_sid_auto()` | — | `()` | 换片复位 `sid=auto`（`sid` 是黏性属性） |
| `mpv_add_sub` | `{ path, select }` | `()` | `sub-add <path> select|auto` |
| `mpv_add_audio` | `{ path }` | `()` | `audio-add <path> select` |
| `mpv_set_sub_delay` | `{ sec }` | `()` | `sub-delay` |
| `mpv_set_sub_scale` | `{ x }` | `()` | `sub-scale`（>0） |
| `mpv_set_sub_visible` | `{ visible }` | `()` | `sub-visibility` |
| `mpv_set_sub_pos` | `{ pct }` | `()` | `sub-pos` 0..100 |
| `mpv_set_sub_color` | `{ color }` | `()` | `sub-color`：`#RRGGBB` / `#RRGGBBAA`；**空串**=恢复默认（写 `#FFFFFFFF`） |
| `mpv_set_sub_border` | `{ size }` | `()` | `sub-border-size` 0..100 |
| `mpv_stop()` | — | `()` | `stop`；mpv 进程留着（idle） |
| `mpv_set_video_rect` | `{ x, y, w, h }` | `()` | `MoveWindow` 宿主子窗口（物理像素、客户区坐标）；每次顺带重新压 z-order |
| `mpv_video_visible` | `{ visible }` | `()` | `ShowWindow(SW_SHOW/SW_HIDE)` 宿主窗口；状态在重初始化时保留 |

### 3.1 事件（`app.emit`）

| 事件 | payload | 何时 |
|---|---|---|
| `mpv://state` | 同 `mpv_status()` | 每 250 ms |
| `mpv://property` | `{ name, data }` | `observe_property` 的 `property-change`；**`time-pos` 不转发**（4 Hz state 已覆盖，按帧刷 WebView 无意义） |
| `mpv://init-error` | `{ message }` | `setup` 的自动初始化失败 |
| `mpv://died` | `{ reason }` | 看门狗发现 mpv 进程退出 |

### 3.2 初始化的属性订阅

`OBSERVED_PROPS`（id 1..14）：`time-pos` / `duration` / `pause` / `eof-reached` / `speed` /
`volume` / `mute` / `track-list` / `aid` / `sid` / `vid` / `width` / `height` / `hwdec-current`。
任何一条订阅失败都算初始化失败（状态全靠它们，缺一条后面全是空值）。

### 3.3 `mpv_status()` / `mpv://state` 字段

`time_pos`、`duration`、`paused`、`eof`、`rate`、`volume`（0..100）、`muted`、`video_width`、
`video_height`、`aid`、`sid`、`vid`（数字或 `"no"`）、`hwdec`、`alive`。
属性读不到（idle / 换片途中 mpv 回 `property unavailable`）一律 `null`，不当错误。

### 3.4 mpv 定位（不硬编码路径）

`resolve_mpv()` 顺序：`BaseDirectory::Resource` 的 `mpv/mpv.exe` → 同目录 `mpv.com` →
`PATH` 的 `mpv.exe` → `PATH` 的 `mpv.com` → 开发兜底 `<cwd|仓库根>/tmp/spike-embed/mpv/mpv.exe|.com`。
失败时 Err 里带**全部尝试过的路径**。
`mpv.exe` 是 GUI 子系统程序（`& mpv.exe --version` 拿不到 stdout），同目录的 `mpv.com` 才是
控制台外壳；`vulkan-1.dll` 等依赖由 Windows 加载器按 exe 所在目录自动找到，Rust 侧不用管。

## 4. mpv 启动参数逐条理由

固定 13 条（顺序无关，但一条都不能少；`proc.rs` 单测逐条断言 + 数量断言）：

| 参数 | 理由 |
|---|---|
| `--wid=<十进制 uint32>` | 嵌入宿主子窗口。win32 下 ID 是 HWND，必须非负 uint32 十进制（mpv 不接受负数） |
| `--input-ipc-server=\\.\pipe\<name>` | JSON IPC 通道。Windows 是命名管道；给全路径与客户端侧写法一致，日志好对 |
| `--no-config` | 不读用户 `mpv.conf`：行为只由代码决定，排障不用先问"你本地配置改了什么" |
| `--no-terminal` | 没有控制台，避免 mpv 去找 tty/占控制台句柄 |
| `--no-input-default-bindings` | 内嵌子窗口是 `WS_DISABLED`（mpv 自己 `EnableWindow(0)`），键鼠进不去；默认绑定只会误伤，快捷键一律走前端→IPC |
| `--idle=yes` | 无片可播时进程保持活着：IPC 一直可用，换片不重拉进程 |
| `--keep-open=yes` | 播完停在最后一帧并把 `eof-reached` 置位，不要自己关窗口 |
| `--osc=no` | 用应用自己的控制条，不要 mpv 的 OSC |
| `--force-window=yes` | 即使没加载媒体也建视频窗口，否则 `--wid` 没有可嵌的目标（会退回独立窗口） |
| `--hwdec=auto-safe` | 能用的硬解都试，`auto-safe` 排除已知不安全组合；实际走了哪条由 `hwdec-current` 回报 |
| `--gpu-api=d3d11` | 固定 D3D11：默认 `auto` 会先试 Vulkan，Vulkan 初始化失败会重建 VO（出画慢/偶发黑屏）。D3D11 在 Windows 上变量最少；资源那路也留了 `vulkan-1.dll`，但显式指定后不再依赖它 |
| `--sub-auto=fuzzy` | 同目录字幕基名相近就自动挂，和现有 `scan_subtitles` 的命名容忍度一致 |
| `--osd-level=0` | 不要 mpv 的 OSD 提示（提示统一由 WebView UI 显示） |

另：spawn 时 `CREATE_NO_WINDOW`（否则每次启动弹黑框）、`stdin/stdout/stderr` 全置空
（mpv.exe 是 GUI 子系统，不写 stdout；显式置空避免继承应用进程的管道）、进程绑进带
`KILL_ON_JOB_CLOSE` 的 Job Object（宿主被强杀时内核连带杀掉 mpv，不留孤儿占音频设备）。

## 5. IPC 实现要点

- **一行一条、`\n` 结尾、消息内部不能有 `\n`**（`serde_json::to_string` 天然 minify）。读侧
  自己按 `\n` 切分，半行留缓冲区等下一次读 —— 一条消息可能被拆成多次 `WriteFile`。
- **回复与事件按字段分发**：`event` 字段 → 回调；`request_id` → 对应等待者；两者都没有 →
  丢给对端（垃圾行宽容）。真机实测两者会交错（自己的回复前先来别人的 `property-change`），
  单测钉住「交错 + 回复乱序」两种情况。
- 回复超时 3 s；断线时读线程清空 pending 表，所有等待者立刻拿到 `Disconnected` 返回 Err。
- `command_batch`：一次写多行、按顺序收回复。状态轮询要读 13 个属性，逐条往返每条都要等
  一个读轮询周期，批量化后只要一轮。
- 写整行在一把锁里（`write_all(line)` 与 `write_all("\n")` 之间不能被别的命令插进来拼行）。

## 6. 踩到的坑

### 6.1 Windows 同步命名管道：一个线程挂着阻塞读 + 另一线程写 = 死锁（本次最大坑）

**症状**：第一版按方案写成「读线程 `BufReader::read_line` 阻塞读 + 主线程 `write_all` 写」，
`MpvIpc::connect()` 成功（50 ms），但第一条 `get_property` 永远不返回 —— 卡在 `write_all`
（32 字节的写也过不去），不是超时、不是慢，是永久阻塞。

**实测证据**（`tmp/ipc-smoke` 当时的 raw 探针，两段对同一台 mpv）：

```
raw1（单线程：先写一行，再阻塞读一行）：
  [raw1] write OK, now read
  [raw1] read: {"data":100.000000,"request_id":1,"error":"success"}     ← 正常
raw2（读线程阻塞在 read_line，主线程写）：
  [raw2] 写第 1 行（此时读线程正阻塞在 read_line）
  ← 之后 8 秒没有任何输出，write_all 不返回                                ← 死锁
```

**原因**：Windows 的**同步**（非 `FILE_FLAG_OVERLAPPED`）句柄在同一个 file object 上会串行化
I/O：挂起的阻塞 `ReadFile` 把 file object 占住，`WriteFile` 排队。`File::try_clone()` 复制出的
是**新句柄但同一个 file object**，所以复制句柄解决不了。

**解法**：读线程改成「`PeekNamedPipe` 看有没有数据，有才 `ReadFile`，没有就睡 2 ms」。没有挂起
I/O，写永远不会被挡住。2 ms 轮询对 4 Hz 状态推送和命令往返都远小于一帧，CPU 可忽略。
备选方案是自己写 `FILE_FLAG_OVERLAPPED` + `OVERLAPPED` 事件 I/O（更正统但代码多、易错），
P1 不需要。

**同一条坑的另一面**：断线也必须能被发现 —— PeekNamedPipe 失败 / ReadFile 返回 0 时把
`alive` 置 false 并清 pending，命令立刻 Err（实测 mpv 退出后 **19 µs** 返回
`mpv IPC 连接已断开`，而不是等满 3 s）。

### 6.2 其他坑

1. **`mpvipc` crate 不能用**：GPL-3.0 + Windows 分支用只读 `File::open` 打开管道却还想写命令
   （事实核查 §6.1）。所以自己写，且确实踩到了 6.1 这个它大概也踩着的坑。
2. **`loadfile` 是异步的**：命令返回 `success` 不代表文件已进解码器，紧跟的 `seek` 会回
   `no file loaded`。`mpv_open` 里 3 s 内每 50 ms 重试 `seek absolute`，超时报错给前端（断点
   续播静默失效比报错难查）。
3. **必须先 `pause=no` 再 `loadfile`**：`pause` 处于 yes 时加载会停在第 0 秒不动（手机仓踩过）。
4. **`sid` 是黏性属性**：上一部手动选的轨号（甚至 `sid=no`）会带到下一部 → 前端换片要调
   `mpv_set_sid_auto()`，Rust 写 `sid=auto`。
5. **idle/换片途中属性会 `property unavailable`**：`time-pos`/`duration` 读不到是正常状态，
   状态里兜 `null`；`get_property` 本身把不可用当 Err 返回（错误原文 `property unavailable`
   或 `property not found`），由调用方决定兜底。
6. **子窗口 z-order**：新建子窗口默认排在已有兄弟窗口下面；WebView2 可能重建自己的容器窗口。
   宿主创建后压一次 `HWND_BOTTOM`，之后每次 `mpv_set_video_rect` / `mpv_video_visible(true)`
   都再压一次（已经是底层时无副作用、不闪）。
7. **`mpv.exe` 是 GUI 子系统**：拿不到它的 stdout（要输出得用同目录 `mpv.com`）。本模块不读
   mpv 输出（日志靠 `--log-file`，P1 没开），spawn 时三个标准句柄置空。
8. **`vulkan-1.dll` 是 `mpv.exe` 的硬依赖**（Windows 不自带），资源那路会随包放；Rust 侧
   `mpv/mpv.exe` 解析一次即可，dll 由加载器按 exe 目录自动找。`--gpu-api=d3d11` 又少一个
   Vulkan 相关变量。
9. **`windows` crate 版本冲突**：Tauri 内部的 `windows` 与 `windows-sys` 版本不同，不能直接
   命名 `HWND` 类型；`WebviewWindow::hwnd()` 用 `.0 as isize` 取裸指针规避。
10. **`--wid` 必须是 uint32 十进制**：`(hwnd as usize) as u32` 再格式化；负数 mpv 直接拒绝。
11. **前端关轨传 `null`**：`aid/sid/vid` 用 `Option<i32>`，`None` 写 **`"no"`**（字符串）。
    写 0 不是"关闭"，mpv 会当无效轨号报错 —— 这正是垫片那路报的缺口。
12. **字幕颜色空串**：前端"默认"存空串，直接写 `sub-color` 会报颜色格式无效；空串映射成
    mpv 默认白 `#FFFFFFFF`。
13. **状态轮询批量化**：13 个 `get_property` 逐条发，每条都要等一个 2 ms 读轮询周期，最坏
    几十毫秒；`command_batch` 一次写多行只等一轮。
14. **初始化时机**：主窗口 HWND 在 `setup` 已存在，但 WebView2 容器是异步建的；立刻拉 mpv 会
    让宿主 z-order 被后建的容器重新排到底下。延迟 300 ms 再初始化，失败发
    `mpv://init-error` 且错误原文存 state（前端 `mpv_init` 重试时拿到同一句）。
15. **重初始化保留可见性**：前端把画面藏起来（离开播放页）后 mpv 崩溃重拉，不该把画面又弹
    出来 —— `video_hidden` 跨代保留。

## 7. 验证记录（2026-11-19 本机）

### 7.1 静态检查与单测

```
$ cargo check        → Finished dev profile，0 error / 0 warning
$ cargo test --lib   → test result: ok. 92 passed; 0 failed
```

原有 83 条全绿；新增 9 条：`ipc`（5：消息分类、分片/多行切分、交错+乱序分发、未知
request_id、管道路径）、`proc`（2：13 条参数逐条断言、坏 HWND/坏 exe 必须在 spawn 前 Err）、
`hostwnd`（2：类名/宽字符串、空句柄必须 Err 而不是调 Win32）。

### 7.2 IPC 真机冒烟（`tmp/ipc-smoke`，无窗口 mpv：`--vo=null --ao=null`）

```
[smoke] mpv spawned pid=26632
PASS connect (50.5771ms, alive=true)
PASS get_property volume = 100.0
PASS set_property volume = 33.0
PASS observe_property 立即推送 1 条事件
PASS 交错到达的事件与回复各自归位（volume 事件 ["33.0", "44.0"]）
PASS 属性不存在返回 Err：mpv 执行 get_property 失败：property not found
PASS command_batch 3 条各归各位
PASS mpv 收到 quit 后退出
PASS 断线可被发现：19.1µs → mpv IPC 连接已断开
ALL PASS
```

### 7.3 嵌入链路真机冒烟（`embed-smoke`：隐藏父窗口 + `hostwnd` + `proc` + `ipc` + 真 mpv）

父窗口只 `CreateWindowExW` 从不 `ShowWindow`，不 loadfile → 屏幕不出现窗口、无声音：

```
[embed] 隐藏父窗口 0x930A44
[embed] 宿主子窗口 0x5E0790，父客户区 624x321
[embed] mpv pid=27036 pipe=bplayer-embed-smoke-14944
[embed] 宿主里的子窗口类：["mpv"]
PASS --wid 生效：mpv 渲染子窗口在宿主内
PASS IPC 同源：volume=100.0
PASS idle 下 time-pos 不可用：... property unavailable（1.8575ms）
PASS kill() 后 mpv 进程已退出（quit → wait → kill 兜底）
ALL PASS
```

> 复现：`cd tmp/ipc-smoke && cargo run --bin ipc-smoke` / `cargo run --bin embed-smoke`
> （target 已清空，首次要重编；这两个 bin 用 `#[path]` 直接 include `src-tauri/src/*.rs`，
> 不复制代码）。

## 8. 未验证项 / 留给后续阶段

| 项 | 状态 | 说明 |
|---|---|---|
| **Tauri 主窗口透明** | **未做（不在本路范围）** | `tauri.conf.json` 还没有 `transparent: true`，页面也没有 `html,body{background:transparent}`；**没有这两步视频透不出来**（P0 已验证做法）。属于前端/配置那路 |
| Tauri 真窗口里的叠层与 z-order | 未验证 | `embed-smoke` 验证的是同样的 Win32 结构（隐藏父窗口），但真实 WebView2 容器出现后的顺序需实跑 |
| 真实视频出画 / 硬解 | 未验证 | 只验 idle + 属性 + 嵌入窗口；`--gpu-api=d3d11` 只确认 mpv 接受并建窗 |
| 音频输出 | 未验证 | 未 loadfile，没有出声；耳机/音量设备切换未测 |
| 缩放/全屏时宿主矩形 | 未验证 | 依赖前端按 `videoPictureBox()` 调 `mpv_set_video_rect`；mpv 子窗口会跟随宿主 resize |
| DPI / 多显示器 | 未验证 | 两边都是 PerMonitorV2 → 尺寸应用物理像素；跨缩放显示器未测 |
| 长跑稳定性（2 h） / 透明窗口变黑 | 未验证 | `tauri#16341`/`#13906` 仍是 open 风险 |
| mpv 崩溃后自动恢复 | 半程 | Rust 侧有看门狗 + `mpv://died` + 幂等 `mpv_init`；前端"重拉"策略由垫片那路实现 |
| 打包 | 未做 | `bundle.resources` 还没加 `mpv/`（含 `vulkan-1.dll`），P4 处理 |
| `AGENTS.md` 更新 | 未做 | 为避免与前端那路并发编辑冲突，留给收尾统一加 §3 模块条目与命令清单 |

## 9. 已知遗留 / 下一步建议

1. `tauri.conf.json` 加 `"transparent": true`（或 `noRedirectionBitmap`）与前端 CSS 透明底，
   否则 P1 看不到视频（P0 已验证必要）。
2. 真机跑一遍：打开 MKV（HEVC+DTS+PGS+ASS）→ 出画、控制条、弹幕、暂停/seek/音量/倍速。
3. 验证 `mpv_video_visible(false)` 离开播放页后首页不挂最后一帧；回播放页画面恢复。
4. 观察 250 ms 推送的进度抖动；若可感，改 8~10 Hz（`MPV_PUSH_INTERVAL`）。
5. P2 之前把 `track-list` 事件驱动的菜单接上（`mpv://property` 已按 name 转发）。
