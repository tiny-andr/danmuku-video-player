# Bplayer 原生弹幕叠加探索报告（D2D / D3D11 / DirectComposition）

日期：2026-12-17  
探索基线：mpv 开发 worktree `H:\Project\Bplayer-native` 的 `mpv-engine` 分支（`e4a419c`）；后续接入提交与真机验证见 `danmaku-native-overlay-implementation.md`。  
全部原型、脚本、证据：`H:\tmp\bplayer-native-exp\`（仅在临时目录）

## 结论

**技术路线成立，值得进入真实 Bplayer 接入验证；但现在还不能直接宣布“已解决弹幕卡顿”。**

- 独立顶层覆盖层：D3D11（BGRA 预乘）→ D2D1 + DirectWrite 画字 → DirectComposition 透明合成，**1600×900 下 3 秒实测 59.85 fps、0 late frame**；27–32 条带描边的中文彩色弹幕在 16 条车道滚动，屏幕抓帧证明无底色、无阴影、关闭后背景逐位恢复。
- 接入位置的关键实验：DComp 绑定父宿主窗口且 `topmost=TRUE` 时，能盖住**另一进程 mpv.exe 用 `--wid` 自建在宿主下方的子窗口**；`topmost=FALSE` 会被 mpv 子窗完全遮住。这条对应推荐接入点：**绑在 `BplayerMpvHost` 上，弹幕位于 mpv 画面之上、透明 WebView2 之下**，因此理论上 DOM 控制栏/面板/设置页仍在弹幕之上，不需要把弹幕做成抢焦点的顶层窗口。
- 性能方面只拿到**有外部 GPU 干扰的 A/B**：叠加轮比同条件无叠加轮屏幕更新多 **2.26×**，overlay 自身 GPU 3D 平均约 **5.2%**；但外部 Edge 页面同时占用 50–98% 3D，导致无干扰的对照没跑成，mpv 丢帧增量不能归因于 overlay，也**没有干净数据回答“原生叠加后 4K HDR mpv 是否掉帧”**。
- 最大的未验证项：真实 Bplayer 里 **透明 WebView2 在最上面**时，能否稳定透出宿主 HWND 内由 DComp 合成的弹幕层；以及真实 4K HDR 播放 + 2560×1440@165 下的稳定帧率与 mpv 丢帧。这两个必须在接入验证里先测。

## 已完成的验证

### 1. 独立透明覆盖层（`prototype/results.json`、`prototype/evidence/`）

硬件：Intel UHD Graphics 770，2560×1440 主屏；D3D feature level `0xB100`。

| 项目 | 结果 |
|---|---|
| 窗口 | `WS_POPUP` + `WS_EX_NOREDIRECTIONBITMAP` + `WS_EX_TOPMOST`，exStyle `0x00200008` |
| 交换链 | `CreateSwapChainForComposition`，`B8G8R8A8_UNORM`，`PREMULTIPLIED`，`FLIP_SEQUENTIAL`，2 buffers |
| 合成 | `DCompositionCreateDevice` → `CreateTargetForHwnd(hwnd, TRUE)` → visual SetContent → SetRoot → Commit，全部 `S_OK` |
| 帧率 | 60 fps 目标，3.007 s / 180 帧 = **59.852 fps**；间隔 p99 16.77 ms、max 17.06 ms；late 0；Present 平均 0.197 ms、max 0.93 ms |
| 弹幕 | 1600×900，32 条库、同屏 27–32 条（精确 27 条变体恒 27）、16 车道、微软雅黑 UI 28 px、3.4 px 圆角描边、彩色填充 + 暗描边 |
| 透明性 | 与只有背景的抓屏相比，**90.578%** 像素逐位相同，墨迹覆盖约 8.8%，空白上下条带 max diff = 0；没有不透明底、半透明底、阴影 |
| 运动 | 两次抓帧间隔 0.71 s 的所有 16 车道都测得左移；平均位移误差 2.38 px（首段）、0.52 px（二段） |
| 生命周期 | 移动窗口后旧区域恢复为背景、新位置出字；关闭后原矩形与背景逐位一致，进程 exit 0 |

证据：`prototype/evidence/t0_full.png`、`t1_full.png`、`t2_full.png`、`moved_full.png`、`after_close_full.png`、`variant27_backdrop_crop.png`。  
实现：`prototype/src/`（C++ D3D11/D2D1/DirectWrite/DComp），构建脚本 `prototype/build.ps1`，说明 `prototype/README.md`。

### 2. 宿主绑定 `topmost` 验证（`prototype/host_dcomp_results.json`）

- 自建普通父宿主窗口（模拟 `BplayerMpvHost`），启动项目自带 `mpv.exe v0.42.0` 子进程，通过 `--wid=<宿主>` 挂上去，显示静态暗色测试帧。
- DComp `CreateTargetForHwnd(host, topmost=TRUE)`：屏幕抓帧饱和像素 35050 → 37675 → 37809，连续帧间变化约 19.3 万像素，30+ 条弹幕可见；`host_dcomp_top_true.png` 可见。
- 同一宿主改 `topmost=FALSE`：饱和像素 0、帧间变化 0，完全被 mpv 子窗口遮挡；`host_dcomp_top_false.png` 可对照。
- **边界**：这是静态图像底、真实另一进程 `mpv.exe` 的 `--wid` 子窗口；不是 4K HDR 视频，也没有在它上面再叠一层真实 Bplayer 的透明 WebView2。`api-research.md` 说明 DComp 绑定的是本进程传入的 HWND，所以接入时应在 Bplayer 进程内绑 `BplayerMpvHost`，不能另起进程绑它的 HWND。

### 3. 性能基线（`notes/bench-baseline.md`、`notes/bench-overlay.md`）

方法：Bplayer 同款 mpv 参数去掉 `--wid`、加 `--fullscreen --start=60 --mute=yes --ao=null`；`3840×2160` Dolby Vision profile 8.1 / HEVC Main10 片源，`2560×1440@165`；20 s / warmup 3 s；mpv `frame-drop-count`、`vo-delayed-frame-count`、`estimated-vf-fps`，`ddagrab` 120 fps 抓屏，GPU 用 `GPU Engine(*engtype_3D)` 采样。

- 安静基线两轮：`frame-drop-count` 20 s 只增约 11–12；mpv 3D avg 50.88% / 53.83%；屏幕顶部条带更新约 15.5–16.0/s（60–84 s 段片源有暗场/静止帧，只宜与同段对比）。
- `overlay-60s-r1` 作废：抓屏区域默认只覆盖 overlay 顶部 140 px，且当时外部 Edge GPU 干扰高。
- 第一对可用但**有噪声**的同区域 A/B（抓屏 260,180,1600,900）：

| 轮次 | 外部 Edge GPU 3D | mpv 丢帧增量 / 20 s | mpv 3D avg | overlay 3D avg | 屏幕更新 ≥30 px |
|---|---|---|---|---|---|
| A 无 overlay | 50.6% | +108 | 37.97% | — | 14.89/s |
| B overlay（32 条，60 fps 请求） | 42.7% | +213 | 27.62% | **5.20%**（max 5.67%） | **33.59/s（2.26×）** |

  B 轮 20 s 内 overlay 持续存活、stderr 空，被 harness 正常收尾（它自己设定跑 35 s，harness 20 s 时 taskkill，exit code 1 不是崩溃）；它自报约 52.5 fps（受干扰未满 60），present 平均 0.33 ms。屏幕更新从 14.89/s 升到 33.59/s（包括 A 轮暗场秒也持续出更新），证明 ddagrab 真实看到了覆盖层的动画。但两轮 Edge 3D 差 8.1 个百分点、mpv 3D 反向变化，丢帧增量不能全部归叠加层，不能作为干净结论。
- 尝试抢干净窗口：19:07:40 采样 Edge pid 7496 曾回落到 1.1%，但 19:08 启动新一轮后 Edge 又升到 81.3%：A 轮 `clean-1908-nooverlay-a1` 的 mpv 丢帧 +414、mpv 3D 仅 7.5%、屏幕更新 9.29/s，同样作废；没有启动配对 B。未关闭用户 Edge（副屏页面）。

**因此：原生覆盖层“跑得动、开销看起来很小”有初步证据，但“叠加后不拖累 4K HDR mpv”尚无干净实测。**

## 推荐接入方案（下一步，不在本次直接改仓库）

**首选：在 Bplayer 进程内，把 DComp `topmost=TRUE` 绑到 `BplayerMpvHost`（Rust 侧引入原生弹幕渲染模块）。**

理由与边界：
1. 现有层级是 `Tauri 主窗 → BplayerMpvHost（始终 HWND_BOTTOM）→ mpv 子窗`；透明 WebView2 是宿主之上的兄弟层。绑主窗 `topmost=TRUE` 会盖住全部 WebView2 控件/面板，绑主窗 `topmost=FALSE` 则被宿主/WebView2 挡住；绑宿主 `topmost=TRUE` 只盖住宿主里的 mpv 子窗，**理论上**位于 WebView2 之下。独立顶层 overlay 还要处理抢焦点、鼠标穿透、全屏与其他应用，不适合作为首选。
2. 数据管线先原样保留在前端：解析、过滤、去重、密度抽样、±180 s 时间窗口仍用 `src/index.html` 里的纯逻辑；只把当前窗口内应显示的活动弹幕和事件下发原生侧。不要在原生侧重写屏蔽/去重规则。
3. 原生侧负责逐帧位移、车道、DWrite 字形/描边、D2D 绘制、DComp Present。时钟用 mpv `time-pos` + 播放倍速外推（暂停/seek/换源必须重置），不能再依赖网页 rAF；现有插件 `seekTo` 的补场规则可作为原生事件模型参考。先按 1600×900 60 fps 目标验证，再按实际窗口 2560×1440@165 跑。
4. `topmost=TRUE` 已对跨进程 mpv 静态子窗做过最小验证；接入时还需验证：真实 4K HDR 视频下是否同样可见、**透明 WebView2 是否稳定透出宿主 DComp 层**、WebView2 重建/全屏/拖拽/最小化/DPI 缩放/多显示器/mpv 崩溃重建后 z-order 与可见性、控制栏与面板是否盖在弹幕上、点击/滚轮/拖放是否仍直达 WebView2。
5. 原生层须跟 `mpv_video_visible` 同生命周期，关闭/离开播放页即隐藏或暂停绘制；资源失败时降级为不显示原生层并提供开关，避免影响现有播放。

推荐先做一个**独立 worktree 的接入探针**（从 `mpv-engine` 新建，不动当前主工作树）：先把硬编码 27 条弹幕按宿主矩形画在真实 Bplayer 的 `BplayerMpvHost` 上并播放 Oppenheimer，验证透明 WebView2 与 z-order、拖动/全屏，再决定是否接前端 IPC 与完整数据管线。

## 证据与文档索引

- `notes/api-research.md`：DComp `CreateTargetForHwnd(topmost)` 官方语义、透明交换链、点击测试、D2D/DWrite 坑、风险清单。
- `notes/integration-map.md`：本仓库 HWND 层级、可复用 JS 纯函数与耦合点、推荐 spike 与验收清单。
- `notes/bench-baseline.md`、`notes/bench-overlay.md`：两轮安静基线、有噪声 A/B、作废轮与失败尝试。
- `prototype/results.json`、`prototype/host_dcomp_results.json`、`prototype/evidence/`：原型与宿主绑定证据。
- `harness/runs/`：每轮日志、抓屏、GPU CSV 与 summary。

## 明确未覆盖

- 真实 Bplayer + 透明 WebView2 下的宿主 DComp 层可见性/输入穿透。
- 真实 4K HDR mpv + 原生 overlay 的干净 A/B（相邻轮只差 overlay），以及全屏 2560×1440@165 的稳定帧率与 mpv 丢帧。
- 真实 XML/JSON 弹幕接入、滚动/顶部/底部多类型混合、暂停/seek/倍速/换片/窗口尺寸变化。
- DPI 缩放、多显示器、HDR 显示器下的颜色管理（当前原型是 SDR 桌面上的 BGRA sRGB 覆盖层）。
