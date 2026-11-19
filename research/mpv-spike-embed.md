# P0 探针实测：mpv 子窗口 + 透明 WebView2 叠层（Windows 11）

> 结论先行：**能用。** 透明 WebView2 可以稳定叠在一个 z-order 最底的自建子 HWND 之上，
> mpv 通过 `--wid` 把画面画进那个子 HWND，WebView 的 UI（弹幕/控制条）叠在视频上面，
> 窗口 resize 后依然成立。三项判据全部 yes。
>
> - 探针工程：`tmp/spike-embed/`（wry 0.57.3 + tao 0.37.3 + 裸 Win32，不用 Tauri 脚手架）
> - 实测日期：2026-11-19；证据文件：`tmp/spike-embed/result.json`（机器可读）、
>   `01~07-*.png`（自动截图）、`mpv.log`（mpv 原始日志）
> - 本文件是所有结论的第一手实测记录；联网核实的事实见 `research/mpv-windows-facts.md`，
>   方案见 `research/mpv-migration-plan.md`（其 P0 验收项就是本文件回答的内容）。

## 1. 一句话结论 + 三判据

| 判据 | 结果 | 决定性证据 |
|---|---|---|
| **透明是否生效** | **YES** | 透明页面阶段整个客户区像素 **#00FF00**（= 下层绿色子窗口），WebView 一个像素都没画 → `DefaultBackgroundColor alpha=0` 生效 |
| **z-order 是否可控** | **YES** | 子窗口枚举 top→bottom = `WRY_WEBVIEW, SpikeGreenHost`；叠加层阶段中心 **#759900**（≈ 红 50% 混绿），既不是纯绿（子窗口盖住 UI）也不是纯红/粉（UI 不透明） |
| **mpv 是否出画** | **YES** | mpv 画面与纯绿对照帧的平均像素差 **59.21/255**、**86.8%** 像素显著变化；700 ms 两帧间仍有运动差 9.42；WebView 的白色 "OVERLAY" 文字压在视频画面上 |

截图（全部自动截取，900×600 / 1200×800 客户区）：

| 阶段 | 截图 | 看到什么 |
|---|---|---|
| 1. 纯透明页面 | ![transparent page](../tmp/spike-embed/01-transparent-page.png) | 整窗纯绿 = 透明 WebView2 完全让出像素，绿色宿主子窗口透出来 |
| 2. 红色半透明覆盖层 | ![overlay over green](../tmp/spike-embed/02-overlay-green.png) | 橄榄绿底 + 白色 OVERLAY 文字 = 红 50% 叠在绿底上（若 UI 不透明应是粉色，若子窗口在上应是纯绿） |
| 3. mpv 出画（900×600） | ![mpv behind overlay](../tmp/spike-embed/03-mpv-video.png) | testsrc2 彩条视频铺满窗口，白色 OVERLAY 文字干净地压在视频之上 |
| 3b. 700 ms 后同一位置 | ![mpv later frame](../tmp/spike-embed/04-mpv-video-later.png) | 画面在动（testsrc2 的时间戳从 43 变到 58），证明是实时播放不是残影 |
| 4. resize 到 1200×800 | ![after resize](../tmp/spike-embed/05-after-resize.png) | 客户区变大后视频自己铺满新尺寸（上下黑边被红色覆盖层染成暗红），OVERLAY 仍覆盖全窗 |
| 4b. resize 后 700 ms | ![after resize later](../tmp/spike-embed/07-after-resize-forced-later.png) | 大尺寸下仍在播放（文件名里的 forced 是程序字段名，实测 mpv 自己跟随、未需要强制，见 §6） |

## 2. 实测环境

| 项 | 值 |
|---|---|
| OS | Windows 11 专业版 10.0.26300（build 26300） |
| WebView2 Runtime | **149.0.4022.80** |
| 窗口库 / WebView 封装 | tao **0.37.3** / wry **0.57.3**（Tauri 2 用的就是 wry 的 WebView2 后端） |
| Rust | 1.99.1（edition 2024） |
| mpv | **v0.42.0-101-gf92afa75c**（zhongfly/mpv-winbuild `2026-11-18` 构建，`mpv-x86_64`，SHA-256 已按 release 的 `sha256.txt` 校验通过；FFmpeg N-129046） |
| 测试视频 | `test.mp4`：640×360 / 30 fps / 10 s / H.264 High + AAC 96k（本机 ffmpeg 生成） |
| 显示器 / 缩放 | DISPLAY2 2560×1440 主屏在 (0,0)，`scale_factor = 1.0` |
| 构建耗时 | `cargo build` 首次 **40.6 s**（260 个依赖全部编译），改源码增量约 2 s —— 远低于 5 分钟上限 |

## 3. 窗口结构与关键实现

```
tao 主窗口 HWND（不透明；背景特意设成 #0000FF，仅用于"哪一层透出来"的判定）
├─ WRY_WEBVIEW 容器子窗口            ← wry 自动建；z-order 最上
│    └─ WebView2 controller 子窗口    ← DefaultBackgroundColor = (0,0,0,0)
│         页面：html,body{background:transparent} + rgba(255,0,0,0.5) 全屏 div 写 "OVERLAY"
└─ SpikeGreenHost 子窗口             ← 本探针自建：CreateWindowExW(WS_CHILD|WS_VISIBLE)
     │                                  SetWindowPos(HWND_BOTTOM) 压到最底；GDI 填 RGB(0,255,0)
     └─ mpv 子窗口 (class "mpv")     ← mpv 自己建：--wid=<SpikeGreenHost>，自动铺满宿主客户区
```

关键点（照抄即可复现）：

1. **WebView 透明只有两步**：wry `WebViewBuilder::new().with_transparent(true)`（内部把
   `ICoreWebView2ControllerOptions3::SetDefaultBackgroundColor` 设成 alpha=0）+ 页面
   `html,body{background:transparent}`。**主窗口本身不需要透明** —— 本探针主窗口是不透明的，
   透明 WebView2 的空白像素直接透出了它下面的兄弟子窗口（不是透出父窗口底色）。
2. **视频宿主必须是自建子窗口**：`CreateWindowExW(WS_CHILD|WS_VISIBLE, ...)` + `SetWindowPos(host, HWND_BOTTOM, ...)`。
   实测枚举顺序（top→bottom）：`WRY_WEBVIEW → SpikeGreenHost`，符合预期。
3. **mpv 只认宿主 HWND**：`mpv.exe --wid=<十进制 uint32 句柄> ...`。mpv 会自己建
   `class "mpv"`、`WS_CHILD|WS_VISIBLE|WS_DISABLED` 的子窗口并铺满宿主客户区（实测 900×600 宿主 → mpv 窗口 900×600，屏幕坐标 = 宿主客户区原点）。
4. **自动截图不靠外部工具**：程序自己 `GetDC(NULL)` + `BitBlt(SRCCOPY|CAPTUREBLT)` 截屏幕客户区像素，
   用 `image` crate 存 PNG，按阈值判色后写 `result.json` 再 `exit`。整个程序一次跑完约 20 s。
5. mpv 启动参数（实测可用）：
   `--wid=<host> --no-border --force-window=no --ontop=no --keep-open=no --loop=no --no-terminal --no-config --no-osc --osd-level=0 --loop-file=inf --ao=null --msg-level=all=info --log-file=mpv.log <video>`
   （`--loop-file=inf` 只为让 resize 阶段视频还在播；`--ao=null` 本探针只验画面，未验音频。）

## 4. 判据设计与实测数据

主窗口背景设成蓝色是为了把 4 种可能一次性区分开（探针没有为了让结果好看而改判据）：

| 假设 | 阶段1（纯透明页）中心色 | 阶段2（红 50% 覆盖层）中心色 | 本次实测 |
|---|---|---|---|
| **透明 OK + 子窗口在底（期望）** | 绿 #00FF00 | 红混绿 **#759900**（理论 #808000） | ✅ 两次独立运行一致 |
| 子窗口盖住 WebView（z-order 反） | 绿 | 纯绿 #00FF00 | — |
| WebView 不透明（白底） | 白 #FFFFFF | 粉 ≈#FF8080 | — |
| WebView 透明但只透出父窗口蓝底（兄弟窗口不参与合成） | 蓝 #0000FF | 紫 ≈#800080 | — |

实测数值（`result.json`，由程序逐像素计算）：

| 测量项 | 数值 | 判定 |
|---|---|---|
| 阶段1 中心像素 | `[0, 255, 0]` #00FF00；中心 50% 区域均值 `[0.0, 255.0, 0.0]` | 透明完全生效 |
| 阶段2 中心像素 | `[117, 153, 0]` #759900（中心 50% 均值同值） | 半透明叠加生效，非纯红/纯绿 |
| 阶段3 与阶段2 的像素差 | 平均绝对差 **59.209**/255；**86.8%** 像素变化 >25 | mpv 出画 |
| 阶段3 两帧运动差（间隔 700 ms） | 平均差 **9.42**，**12.2%** 像素变化 | 视频在实时播放 |
| 阶段3 中心 50% 亮度标准差 | 38.78 | 画面有内容，不是纯色块 |
| resize 前后（900×600 → 1200×800） | 客户区实测 1200×800；mpv 子窗口自动变 1200×800；新增区域均值 `[142.9, 126.8, 126.2]`、标准差 14.77 | 视频铺满新客户区，叠加层仍覆盖 |
| z-order 枚举 | `[{"class":"WRY_WEBVIEW","hwnd":"0x1509DC"}, {"class":"SpikeGreenHost","hwnd":"0x200040"}]` | 子窗口在 WebView 下面 |
| 失败项 | `failures: []`（无） | — |

**可重复性**：共跑了 5 轮（期间改过两次测试脚本）。**透明 / z-order / mpv 出画这三项 5 轮全过**，
核心像素值每轮一致（#00FF00 / #759900）；resize 专项前两轮因测试脚本时序问题误判（见 §5），
修正后通过。`tmp/spike-embed/result-run1.json`、`result-run2.json` 保留了两轮原始 JSON。

## 5. 失败点与踩到的坑（没有阻断性失败，但有 3 个测试方法坑要记）

1. **10 秒测试视频播完 → resize 阶段误判为"mpv 没出画"**。第一次做 resize 测试时，
   视频在 resize 截图前已经播到结尾，`--keep-open=no` 让 mpv 直接退出、子窗口销毁，
   新区域只有"绿底 + 红层"（#759900），看起来像 resize 失败。**对策**：resize 阶段加
   `--loop-file=inf`。这不是方案问题，是测试时序问题 —— 但说明**mpv 播完会退出**，
   Bplayer 接线时必须处理 EOF/换片（`--keep-open=yes` 或由宿主控制生命周期）。
2. **tao 的 `WindowEvent::Resized` 是排队事件**：在事件回调里 `set_inner_size()` 之后
   马上 sleep 截图，主循环没在跑，Resized 事件没派发 → 自建宿主子窗口没跟着变大，
   新区域露出的是父窗口蓝底（测到 `[117, 26, 127]` 紫色）。**对策**：resize 时在同一个
   回调里同步 `SetWindowPos(host, ..., 新尺寸, ...)`，不要只依赖异步事件。这条对 P1 的
   `hostwnd.rs` 直接适用：**宿主窗口矩形变化要在 resize/全屏路径里同步设置**。
3. **WebView2 退出时的无害报错**：程序结束时 stderr 有一条
   `Failed to unregister class Chrome_WidgetWin_0. Error = 1412`（WebView2 清理时序），
   不影响截图与结论，不用管。

## 6. 对迁移方案（`mpv-migration-plan.md`）的影响

- ✅ **P0 验收项通过**：中心像素是叠加色而非纯红/纯绿；mpv 画面与纯色帧差异显著。
  P1 可以按计划开工。
- ✅ **确认"自建宿主子窗口 + `--wid`"是必要的**：mpv 会铺满它挂的那个父窗口客户区，
  想把视频限制在某个矩形（letterbox/全屏区域）只能靠宿主窗口 `MoveWindow`。
- ✅ **确认 mpv 子窗口会自动跟随父宿主 resize**（与 facts §4.2 的 WinForms 实测一致；
  本探针在 wry 场景复现：宿主 900×600→1200×800 后 mpv 子窗口自动变 1200×800，无需应用代劳）。
- ⚠️ **修正一个假设**：方案 §2 写"Tauri 主窗口 transparent: true"。本探针证明
  **整窗透明不是必需的**，必需的是 WebView 层透明（wry `with_transparent(true)`）。
  如果 P1 用 Tauri 2，需要确认它能只给 webview 开透明而窗口保持不透明；否则窗口级透明会把
  方案 §6 里 tao #16341「长跑透明窗口变黑底」的风险带进来。**建议 P1 优先验证这一点**。
- ⚠️ **GPU 选择**：mpv 日志显示它用 **Intel UHD 770（核显）** 的 D3D11 上下文渲染
  （窗口化 mpv 用"驱动当前显示器的适配器"），本机 RTX 4070 Ti SUPER 没被用上。
  视频硬解没问题，但如果以后要求独显渲染，需要 `--d3d11-adapter` 或系统"图形性能首选项"。
- ⚠️ **交互**：mpv 子窗口是 `WS_DISABLED`（facts §4.2 源码 + 本机枚举一致），鼠标事件落到
  上层 WebView2。所以控制条/弹幕/右键都要走 IPC，这本来就是方案的设计，不是新风险。

## 7. 未验证 / 下一步建议

| 项 | 为什么重要 | 怎么测 |
|---|---|---|
| 长跑稳定性（透明变黑底） | 方案 §6 已列：tao #16341 长跑透明窗口可能变黑，直接毁掉叠层 | P1 做「连续播放 2 小时 + 每 10 分钟截一张中心像素」，断言始终是叠加色 |
| 连续 resize 50 次 | 方案 §6 提到 wry/WebView2 反复缩放可能 HTML 错位（tauri #13906） | 循环 resize + 每次截图校验 OVERLAY 文字位置，P1 稳定性项 |
| 全屏切换 | 本探针只测了窗口 resize，没测 `set_fullscreen` | Tauri 全屏后宿主子窗口 `MoveWindow` 到新客户区，截图验证视频仍铺满、UI 仍在上层 |
| DPI 150% / 多显示器拖动 | 本机 scale=1.0；WebView 用 CSS 像素、Win32 用物理像素 | 在 150% 缩放的显示器重复本探针，核对宿主矩形和截图像素 |
| 音频链路 | 本探针 `--ao=null` 只验画面 | P1 用 `--ao=wasapi` 试，并处理"mpv 出音频后与弹幕/字幕时间轴同步"（方案里 IPC 250ms push 就是为这个） |
| HDR / 色彩管理 | mpv 与 WebView2 叠层的色彩一致性未测 | 用 HDR 片源 + HDR 显示器，比对 UI 色值与视频亮度 |

**许可证提醒**（方案 §4 已拍板走 GPLv3，这里只留一句）：本探针用的 zhongfly 构建是 GPL 组合，
随 Bplayer 分发 mpv.exe 需要按方案里的 GPLv3 合规处理。

## 8. 复现方法

```powershell
cd H:\Project\Bplayer\tmp\spike-embed
cargo build                        # 首次 40.6 s（含全部依赖）；增量 ~2 s
$env:SPIKE_WEBVIEW2_VERSION='149.0.4022.80'
.\target\debug\spike-embed.exe     # 约 20 s 后自己截图、写 result.json、退出
Get-Content result.json
```

依赖与素材（都在 `tmp/spike-embed/`，`tmp/` 已被 gitignore）：

| 文件 | 说明 |
|---|---|
| `src/main.rs` | 探针全部代码（1469 行，含透明 WebView、绿色宿主子窗口、mpv 拉起、GDI 截图、JSON 输出） |
| `mpv/mpv.exe` | zhongfly 2026-11-18 构建（`tar` 解压 7z 即可，Windows 自带 bsdtar 支持 7z） |
| `test.mp4` | ffmpeg 生成的 640×360 H.264+AAC 测试片 |
| `result.json` / `result-run1.json` / `result-run2.json` | 最终轮 + 两轮可重复性原始数据 |
| `01~07-*.png` / `run1-*.png` / `run2-*.png` | 自动截图 |
| `mpv.log` | mpv 原始日志（含 VO=d3d11/gpu-next、子窗口创建过程） |
