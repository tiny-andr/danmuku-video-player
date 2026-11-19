# 播放内核迁移到 mpv（桌面版）— 方案

> 分支：`mpv-engine`（与手机仓同名）。对照基线：手机仓 `H:\Project\Bplayer`… 实为
> `H:\Project\android-danmuku-video-player` 的 libmpv 迁移（v0.2.0 → v0.2.2）。
> 原则：**技术侧尽量与手机仓对齐**，差异只保留平台强制的部分并逐条写清理由。
> 配套：`research/mpv-migration-inventory.md`（逐文件盘点）、`research/mpv-windows-facts.md`
> （联网核实的事实，所有结论带 URL + 日期）、`research/mpv-spike-embed.md`（P0 探针实测）。

## 1. 为什么要换

| 现状（WebView2 `<video>`） | 后果 | 证据 |
|---|---|---|
| 容器只认 mp4/webm 一系，不认 MKV | 打开 MKV 直接失败，前端只能 toast 提示 | `src/index.html:1169` |
| 不认 HEVC（依赖系统解码扩展） | 大量片源有画面无解码 | 同上 |
| 不认 DTS / TrueHD / AC-3 | 必须调 `ffmpeg.exe` 转 AAC，落 `(音轨N).mka` 缓存后才出声 | `transcode.rs`、`audio_stream.rs` |
| 画不了 PGS 位图字幕 | README 直接写“不支持” | `README.md` 功能第 2 条 |
| 内嵌文本字幕要自己抽 | 870 行 MKV Cues 稀疏抽取 + 647 行字幕清洗 | `mkv_sub.rs`、`subtitle_text.rs` |
| ASS 样式不支持 | 只做“文字兼容” | 字幕菜单 |

手机仓换完的实测效果：MKV/HEVC/DTS/TrueHD/PGS/ASS 全部直接播，不转码、不抽字幕、不落盘。

## 2. 目标架构

```
Tauri 主窗口（transparent: true）
├── [z 最底] 应用自建 Win32 宿主子窗口（hostwnd.rs）   ← MoveWindow 控制视频矩形
│     └── mpv.exe 渲染表面（--wid=<host hwnd>）
├── 透明 WebView2：弹幕 / 控制条 / 菜单 / 设置（沿用现有 index.html）
└── Rust：mpv 进程管理 + Job Object + 命名管道 IPC（ipc.rs）+ 250ms 状态 push
```

| 层 | 手机仓（v0.2.2） | 桌面仓（本方案） | 差异理由 |
|---|---|---|---|
| 内核形态 | libmpv 静态链进 APK | **mpv.exe 子进程 + JSON IPC** | Windows 有官方 exe；进程隔离；不用写 FFI |
| 画面宿主 | `TextureView` 加在 WebView 下层 | **自建 Win32 宿主子窗口**压 z-order 底部，`--wid` 交给 mpv | mpv 内嵌会自动拉满父窗口客户区，想要视频占子矩形就必须有这一层；v=实测见 facts §4 |
| 桥面 | `window.AndroidMpv`（同步 JNI） | `window.DesktopMpv`（invoke 发命令 + Rust 250ms push 到 `window.__mpvPush`） | WebView2 没有同步宿主对象；手机垫片本来就是 push 为主 |
| 垫片 | `android-native-timeline.js` 822 行 | **原样搬**成 `src/native-timeline.js`，provider 改读 push 缓存 | 最大一块复用 |
| 接线 | `android-native-player.js` 229 行 | **原样搬**成 `src/native-player.js` | Artplayer `option.proxy` 指向假 `<video>`，弹幕插件零改动 |
| 轨道/字幕 | `track-list`；`setSid`/`setAid`/`sub-add`/`sub-visibility` | 完全相同 | 零差异 |
| 交互 | 原生触摸/手势桥 | **全部走 IPC**：mpv 子窗口是 `WS_DISABLED`，内嵌时忽略 `--border/--fullscreen/--geometry` | facts §4.2；mpv 自己的 OSC/快捷键/全屏一律指望不上 |

**桥面 API 与手机仓一一对应**：`ready/open/timePos/duration/paused/eof/playing/buffering/play/pause/seekTo/setRate/rate/setVolume/volume/setMute/muted/tracks/vid/aid/sid/setVid/setAid/setSid/addSub/addAudio/setSubDelay/setSubScale/setSubVisible/setSubPos/stop/videoWidth/videoHeight/hwdec/mediaTitle/debug`

## 3. 删除 / 搬迁 / 新增（以盘点为准）

**总量**：Rust 可删 **4,629 行**（5 个整文件 3,501 + `transcode.rs` 1,048 + `lib.rs` 80），前端可删 **≈1,130 行**，合计 **≈5,896 / 10,020 = 58.8%**；新增约 2,160 行，**净减 ≈3,700 行**，另去 `ffmpeg.exe` 3.31 MiB。

| 类别 | 内容 |
|---|---|
| **整文件删除** | `mkv_sub.rs`(870) / `pgs_render.rs`(806) / `mkv_probe.rs`(472) / `audio_stream.rs`(706) / `subtitle_text.rs`(647) / `transcode.rs` 其余(1,048) |
| **必须搬迁** | `transcode.rs:26–31` `hidden_command()`（`CREATE_NO_WINDOW`，否则 mpv 闪黑框）+ `transcode.rs:36–84` `job::assign()`/`JOB`（`KILL_ON_JOB_CLOSE`，否则强杀宿主后 mpv 继续占音频设备）→ 新 `proc.rs`；`CACHE_TAG`/`is_cache_name()` → `lib.rs` |
| **新增模块** | `proc.rs`（mpv 进程 + Job + 看门狗）/ `hostwnd.rs`（宿主子窗口 + `MoveWindow`）/ `ipc.rs`（**自写**命名管道客户端 ~200 行：`std::fs::OpenOptions` 读写 + 按行 JSON + `event`/`request_id` 分发，**不要引第三方 crate**——`mpvipc` 是 GPL-3.0 且 Windows 写路径是坏的）/ `src/native-timeline.js` + `src/native-player.js`（搬手机仓） |
| **命令** | 30 条里删 17 / 改 1 / 留 12；`read_bytes` 也删（唯一消费者是字幕编码探测，连带 `b64_encode`） |
| **Cargo / 打包** | 删 `libpgs`、`png`、`resources/ffmpeg.exe`、`bundle.resources` 映射；`windows-sys` 增 `Win32_UI_WindowsAndMessaging` + `Win32_Graphics_Gdi` + `Win32_System_LibraryLoader`，删 `Win32_Globalization`；新增 `mpv.exe` 及其依赖进 resources |
| **前端删除块** | 流式音轨 313 + PGS 198 + 字幕 blob 92 + WebAudio 隔离 38 + 音轨接管 129 + 事件 70 + 胶囊 38 + 缓存路径 37 + 纯函数 65 … |
| **不属于迁移项** | 桌面仓**今天没有缩略图**（grep 0 命中）；是新增功能，本方案不做 |

## 4. 待拍板的两件事

| 决策 | 选项 | 我的建议 |
|---|---|---|
| **安装包体积** | mpv.exe 63–159 MB（压缩后 27–63 MB），现在整个安装包约 7 MB | **内置官方构建**（shinchiro，pin 版本），安装包约 +30 MB；理由：一键化、离线可用；自编译精简版（`-Dgpl=false` 裁剪）留到以后嫌大再做 |
| **许可证** | ①整包改 GPLv3（与手机仓一致）②保持 MIT，靠“独立程序 + 聚合分发”论证 | **①整包 GPLv3**：官方 full 构建实际是 GPLv3 组合（FFmpeg `--enable-gpl --enable-version3`），随包附 GPLv3 全文 + mpv/FFmpeg 对应源码获取方式；与手机仓一致，省掉法律模糊地带 |

**版本 pin**：记录 mpv 版本号 + 构建 commit，写进 `research/mpv-windows-facts.md` 与安装包内的许可文件。

## 5. 阶段与验收

| 阶段 | 内容 | 验收（本机真跑） | 预估 |
|---|---|---|---|
| **P0 spike** | wry 最小工程：透明 WebView2 + 宿主子窗口 + `--wid` + mpv 出画，自动截图 + `result.json` | 中心像素是叠加色（非纯红/纯绿）；mpv 画面区域与纯色帧有明显差异 | 0.5 天 |
| **P1 骨架** | `proc.rs` + `ipc.rs` + `hostwnd.rs`；250ms push；搬垫片 + `DesktopMpv` 垫层；`stopPlayback` 真的发 `mpv stop`（垫片 `load()` 只发 `loadstart`） | H.264+AAC mp4：出画、播放/暂停/seek/音量/倍速/全屏、弹幕叠加、退出无声残留 | 1–2 天 |
| **P2 轨道与字幕** | `track-list` 菜单、`aid`/`sid`、外挂 `sub-add`、`sub-scale/sub-pos/sub-delay/sub-visibility`、双渲染路径互斥、换片 `sid=auto` 复位 | MKV（HEVC+DTS+PGS+ASS）直接播；字幕菜单切换、外挂 ASS、位置/字号生效 | 1 天 |
| **P3 删绕路** | 删上表 + ffmpeg.exe + 前端 PGS/MSE；`lib.rs` 清命令 | 全量回归（播放/字幕/音轨/续播/拖文件夹/单实例/文件关联） | 0.5 天 |
| **P4 收尾** | README、LICENSE、版本号、安装包、AGENTS.md 15 处条目更新 | 安装包能装能跑，关窗后 mpv 无残留 | 0.5 天 |

## 6. 风险与回退

| 风险 | 判据 | 回退 / 对策 |
|---|---|---|
| **透明 WebView2 失效（黑底）**：tauri #16341（长跑变黑，open）、#13906（反复缩放 HTML 错位，open）；`tauri.conf.json` 现在没有 `transparent` | P0 截图不是叠加色；P1 反复缩放后错位 | 见 §7 退路；P1 必须做「连续缩放 50 次 + 连续播放 2 小时」的稳定性验证 |
| 子窗口 resize/全屏不同步 | 拖动窗口、全屏切换画面错位 | 实测 `--wid` 子窗口**会自动跟随父窗口 resize**（facts §4），但宿主矩形仍要 `MoveWindow`；全屏由 Tauri 控制后同步宿主矩形 |
| IPC 延迟导致进度条/弹幕抖 | 4Hz push + 外推后仍可感跳动 | 提高到 8–10Hz；或改进程内 libmpv（代价：FFI + 只对 libmpv 有效的 LGPL 变体） |
| mpv 进程崩溃/卡死 | P1 连续播放 30 分钟 | Job Object + 看门狗，从当前时间点重启 |
| 音频宿主换人 | `createMediaElementSource` 删掉后 0..1 ↔ 0..100 换算错 | provider `volume()` 统一走 mpv `volume` 属性 |
| 体积/杀软误报（自带 100+ MB exe） | 安装包体积、SmartScreen | 内置 mpv 作为独立 exe 是常见形态；必要时做代码签名 |

## 7. P0 不通过时的退路（按代价排序）

1. **只保留 mpv 子窗口 + 放弃 DOM 叠加**：控制条与弹幕改用 mpv 的 `osd-overlay` 画进画面（弹幕引擎要重写成 ASS 流，工作量大，不推荐）。
2. **离屏渲染**：mpv 渲染到共享纹理，每帧拷给 `<canvas>`（预览级性能，1080p 全屏会掉帧）。
3. **维持现状**：只把音频解码换 mpv，视频仍走 `<video>` —— MKV/HEVC 仍播不了，收益太窄，不建议。

## 8. 与手机仓的差异清单（只列强制差异）

1. 渲染宿主：`TextureView` → 应用自建 Win32 宿主子窗口 + `--wid`。
2. 桥调用：同步 JNI → Tauri invoke（异步）+ 250ms push；垫片 provider 读本地镜像。
3. 进程模型：同进程 libmpv → 独立 mpv.exe（进程隔离）。
4. 交互：没有安卓方向锁/沉浸式/触摸锁/亮度音量手势；桌面改全屏、置顶、多显示器、DPI，且全部经 IPC（mpv 子窗口 `WS_DISABLED`）。
5. 文件来源：本地路径直传（无 asset 协议、无本机 Range 代理、无网络存储）。
6. 安装包体量：手机 0.4 GB 时代（AAR 49 MB）→ 桌面从 7 MB 涨到约 40 MB。
