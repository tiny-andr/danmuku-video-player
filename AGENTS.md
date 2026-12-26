# AGENTS.md

<!-- NSIS-RUNNING-APP-2026-12-26 -->
> **2026-12-26 卸载/覆盖安装不再卡 30 秒（工作区改动，未提交）**：`win11-apps-test` 实测原包装卸载运行中的播放器时，进度页卡约 30.98 秒；Application 日志是 RestartManager `10000` 会话开始 → 30 秒后 `10006` 无法关闭 → 才 `10002` 关闭并继续。根因是 Tauri 自带 `CheckIfAppIsRunning` 走 `RmShutdown`，而播放器不响应 `WM_ENDSESSION` 自行退出，只能等系统超时强杀。现新增 `src-tauri/nsis-hooks.nsh`，并在 `tauri.conf.json` 挂到 `bundle.windows.nsis.installerHooks`；`NSIS_HOOK_PREINSTALL` 和 `NSIS_HOOK_PREUNINSTALL`（都在内置检查之前执行）用 `nsExec::ExecToStack` 调 `%SystemRoot%\System32\taskkill.exe /F /T /IM danmuku-video-player.exe`，立即结束主进程和 mpv 子进程。实机：非静默卸载点 `Uninstall` 后 `0.13s` 主程序/mpv 已消失、`0.25s` 安装目录删净（之后是 Finish 页等用户关闭）；交互式静默卸载 `0.79s`；运行中覆盖安装 `4.07s`、无残留进程。`tests/installer-filename.mjs` 检查两个 hook 与 taskkill 参数；`tests/test-mode-gate.mjs` 只放行 `installerHooks="nsis-hooks.nsh"` 和已放行的 VC 资源映射，其余配置/权限仍须等于 main。最终 `npm run build` 包：`dist/Danmuku.Video.Player_2.0.2_x64-setup.exe` 39,941,187 字节，SHA-256 `F34ABD014FF8C43361ABBC925C91412248CAB2CB7D7A1E1395FADD1C17D12C38`。`cargo test --lib` 82/82、`npm run test:regression` 17/17。

<!-- VCRT-BUNDLE-2026-12-26 -->
> **2026-12-26 新系统缺 `MSVCP140.dll` 修复（工作区改动，未提交）**：干净 Windows 11 没装 VC++ 运行库，C++ 原生弹幕层由 `cc` 默认 `/MD` 编译，exe 直接导入 `MSVCP140.dll`。现把 VS 2022 Build Tools `Microsoft.VC143.CRT` 的 x64 `msvcp140.dll` / `vcruntime140.dll` / `vcruntime140_1.dll`（14.44.35211.0，微软有效签名）放 `src-tauri/resources/vcrt/`，在 `tauri.conf.json` 的 `bundle.resources` 显式映射到 `$INSTDIR` 根（exe 同目录）；`msvcp140.dll` 依赖另外两份运行库，**不能只带一个，也不能塞进子目录**。`tests/installer-filename.mjs` 检查映射与体积；`tests/test-mode-gate.mjs` 只放行这三个资源映射，其余配置/权限仍须与 main 一致；`THIRD-PARTY.md` 已登记。`npm run build` 产出 `dist/Danmuku.Video.Player_2.0.2_x64-setup.exe`（最终含卸载 hook 的包体量/摘要见上一条 NSIS 记录）；在无 VC++ 运行库的 `win11-apps-test` 经 PowerShell Direct 实测安装并交互启动成功，三份 DLL 从安装目录加载，Tauri 主窗/WebView2/mpv 正常。`cargo test --lib` 82/82、`npm run test:regression` 17/17。

<!-- WIN32-A11Y-2026-12-26 -->
> **2026-12-26 Windows UIA / 后台输入无障碍层（当前工作区改动，未提交；只重编 release exe，未重打 NSIS；真实 NVDA/讲述人主观验收待做）。** `src/index.html` 的厂商 Artplayer/弹幕插件仍不改源码，由启动后的适配层补齐语义与原生控件：① 全局：emoji 装饰 `aria-hidden`，placeholder 改原生可聚焦打开按钮，通知 `role=status`，播放列表关闭时 `inert` 并从 UIA 树消失；Settings/Update 遮罩设 `role=none`（避免点击遮罩关闭用的匿名 Invoke Group），设置/更新是真正 `aria-modal=true` 模态（背景 `#appMain` inert、Tab 首尾循环、Esc/关闭归还触发按钮），弹幕密度/屏蔽/音轨/字幕是 `aria-modal=false` 非模态浮窗（打开聚焦首控件、Esc/关闭归还触发、选中即收起的轨道用 `closePanelAccessible` 归还焦点）；设置模态内另设 `#settingsLive` 播报，因为背景 inert 后 toast 已不在可访问树。设置复选框、自动启动失败/更新检查状态用 live region；两个下载进度容器带 `role=progressbar aria-label/valuenow`。② Artplayer：播放/暂停、静音/取消静音、窗口/原生全屏、适配/停止/下一集、齿轮与弹幕开关/设置/样式/发送全部有名称；**进度与音量必须保留叠在厂商控件上的原生 `<input type=range>`**（实测只加 `role=slider aria-valuenow` 时 UIA `RangeValue.SetValue` 返回成功但真实时间和音量都不变；原生 range 的 `SetValue` 与后台鼠标才真正改 `art.currentTime/volume` 和 mpv）。滑块包装容器（`.art-control-progress`/`.art-volume-slider`/`.apd-slider`）设 `role=none` 避免匿名 Invoke 父组；隐藏的音量浮层和弹幕设置/样式浮层用 `inert`+`aria-hidden` 移出树，`:focus-within` 可展开音量。齿轮菜单条目映射 `menu/menuitem/menuitemradio` + `aria-checked`，方向键/Home/End/Enter/Esc；厂商会在点击后改写齿轮名称（`隐藏设置`/`显示设置`），这是动态动作名，不要依靠固定名称找收起按钮，用 `aria-expanded`。③ 弹幕插件：复选项 `role=checkbox aria-checked`、描边/投影/样式/颜色 `role=radio aria-checked`，透明度/字号/速度/区域/描边用原生 range 并经 `p.config()` 改真实插件状态；配置/样式图标 `aria-expanded`，点击后 `.a11y-open` 固定展开并让另一浮层收拢，Esc/外部点击关闭归还焦点。**不要给 `ctlFit` 加 `aria-pressed`**（会从 Invoke 变 Toggle 且语义不对）；带 `aria-expanded`/`aria-haspopup` 的按钮在 UIA 只暴露 ExpandCollapse，读屏/自动化用 Expand/Collapse 激活（DOM click 照常触发）。④ 回归：`tests/test-ids.mjs` 加静态语义护栏（含 role=none/原生 range 适配器不得删）；`npm run build -- --no-bundle`、`cargo test --lib` 82/82、`npm run test:regression` 17/17。隔离 test-mode release（mock mpv + 独立 WebView2 profile）上的独立 .NET UIA 动作 46+31 项、Win32 `PostMessage` 后台鼠标/键盘 41 项均通过，记录在 `tmp/a11y/`（gitignored）与外部报告；这只证明真实 WebView2 UIA/窗口消息路径，不等同于人工读屏听感和所有真实片源/全屏/安装包验收。

<!-- WHITE-OUTLINE-CALIBRATION-2026-12-26 -->
> **2026-12-26 白底字形校准（当前工作区改动，未提交；需重启程序才加载新 exe）。** 用户用纯白片源实测默认白/亮色弹幕发灰、发糊、描边不粗。旧 CPU `SpriteBaker` 确实是“从填充覆盖率向外膨胀”而非居中 stroke，但只做固定 3×3 邻域 max（约 1 物理 px），根本没使用传入的 `outlineWidth`；25 px 细中文字笔画峰值覆盖不到满值，环带只有半透明灰，白字在白底上填充与背景同色，只剩一圈细灰线（亮黄/青等亮色同样对比不足）。现在先让 DirectWrite 以**白墨透明底**产出一张干净灰度覆盖蒙版，再做白墨覆盖率的圆盘形态学膨胀：基准半径 `max(2, 物理fontSize×0.10)` 再乘用户强度；设置弹窗的「弹幕描边」开关和「描边强度」滑块对用户显示 **50%–100%，默认/最大100%**；`nativeDanmakuStyleFromPlugin` 再把界面值乘 **0.75** 下发原生物理倍率（`0.375..0.75`），所以界面100%的实际效果就是旧版75%档。25 px@DPR1 基准 2.5 px、界面100%的有效半径 1.875 px；此前 100%（2.5 px）的截图只是校准过程证据，不是现行默认；`BakedSprite/TextCacheEntry.padding = max(4, ceil(radius)+1)` 随字号增长，GPU/CPU 绘制都用该 sprite 自身的 padding 定位，不能再写死 4。输出 PBGRA：`RGB = 请求颜色 × 填充覆盖率 F`，`Alpha = F + S×(1-F)`（S 为膨胀剪影覆盖）；黑轮廓只在填充外/下，不压细彩色笔画。旧的 `OutlineCollector/GlyphOutline/D2D1StrokeStyle` 在本轮已从代码删除，不要再把历史 GPU geometry realization 描述当现行路径。纯白校准片和前后截图见下条与 report 顶部；用户主观验收未做，未重打 NSIS。
>
> **校准素材（留在 `tmp/white-calibration/`，gitignore 临时资产）**：`white-calibration.mp4`（ffmpeg `color=c=white:s=1920x1080:r=60:d=45`, H.264 yuv420p, 232,949 字节）+ 同名 `white-calibration.xml`（36 条：白/亮黄/青/粉/红/绿/蓝，滚动+顶/底，含中英数字标点）；`before-white.png` / `after-white.png` 为同类型 25px、DPR1 的真实桌面截图。校准阶段 release 12,494,848 字节，2026-12-26 00:32:42（后续加入 UI 已重新构建），SHA-256 `BD87399DE4CF93F2276D75EBF524D5FCDDFE64D1A60FE74F76A68BD05B7BFE01`；`cargo test --lib` 81/81、`test:regression` 17/17。校准阶段白底截图（当时默认100%）白色/亮黄/青等均有实心纯黑外沿，填充保持原色；改前文本区域 exact black=0，改后17902。真实电影高光/HDR只作为下一步用户实机验收，不能拿纯白合成片和色卡代替。

<!-- REAL-CLIP-CPU-CORRECTION -->
> **2026-12-25 最新：弹幕 Z 序修复（提交 `90582e5`，用户已验收通过）。** `f025408` 的 CPU 分层窗是无 owner 的桌面级 `WS_EX_TOPMOST`，会浮在 Bplayer 和所有普通第三方软件之上——用户确认实际现象是这个，不是“躲在 Bplayer 背后”，并且这是要修的 bug。现在改为普通非 topmost 的 `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` 工具窗，由提交线程用 `placeCpuLayerAboveHost` 维持它紧挨 Bplayer 主窗正上方：mpv 视频在其下，盖住 Bplayer 的普通应用窗口在它之上；宿主最小化/隐藏就隐藏，重新激活时下一帧或空闲看守（≤40 ms）把它提回主窗正上方。**不要再给跨线程分层窗设 Win32 owner**：此前关窗死锁，2026-12-25 实测 `CreateWindowExW(..., owner=主窗)` 后进程卡死、连 `BringWindowToTop` 激活都挂住；也不要加回 `WS_EX_TOPMOST` / `HWND_TOPMOST` 或把 topmost 句柄传给 `SetWindowPos` 的 `hWndInsertAfter`。实测与细节见 `docs/danmaku-renderer-smoothness-report.md` 顶部 2026-12-25 段、`docs/modules.md` §3.16。
>
> **2026-12-25 后续 UX 优化（工作区改动，未提交、未重打安装包，控件手感与缩放实机验收待用户确认）**：① Artplayer 控件条是透明 WebView2 里的 DOM，与原生弹幕/视频共享合成。`src/index.html` 去掉 `.art-bottom` 恒为 1 的 opacity `transition:all`，只给真正滑动的 `.art-bottom .art-controls/.art-progress` 常驻 `will-change:transform` 并把 `translateY` 过渡调为 160 ms；默认 CPU 弹幕线程改用 `updateCpu` 的 HighQoS+`ABOVE_NORMAL`、提交线程 `ABOVE_NORMAL`，热路径只清上一帧画过的 sprite 脏矩形，不再每帧整屏 memset。② 缩放/全屏露壁纸：补了独立顶层原生黑窗 `BplayerBlackBackdrop`（普通非 topmost、无 owner、`BLACK_BRUSH`），主窗 WndProc 子类按新客户区同步摆放，始终紧贴主窗背后。最终 release 探针：mpv 宿主隐藏时洞内采样 12920/12920 全为统一近黑 `#0f1116`；主窗 `SetWindowPos` 返回时黑底已等于新客户区而 mpv 宿主仍是旧矩形；最小化隐藏、还原跟随、正常退出无残留。控件 rAF 合成探针与 81 条 Rust 单测、17/17 Node 回归通过；均不是用户实机手感或真实高密度 4K 流畅度验收。细节见 report 顶部 UX 段与 `docs/modules.md` §3.5/§3.16。
>
> **2026-12-24 晚实测更正（历史）**：下文 geometry realization/D2D、DComp/Display「提交」等描述属于 19:14 旧 GPU 尝试或 `BPLAYER_NATIVE_DANMAKU_CPU_LAYER=0` 的回退实验，默认路径不初始化它们；真实 4K HDR HFR 片在旧 GPU 构建最大化仅约 64.6 fps，不得再当验收。默认是 `overlay_core.cpp` 的 CPU 预乘 sprite + 双 DIB + 独立线程 ULW 流水。旧 CPU 候选的 8192 帧真实后台轨迹约 164.9 fps、5 次单拍漏帧只是历史候选数据，不是最终可见修正版或 Z 序修复版的独立复测。

> **改完代码、验证通过后立刻维护本文件（AGENTS.md）——不要等提交。** 新增/修改模块的细节写进 [docs/modules.md](docs/modules.md)，新踩的坑写进 §5「硬性约束」，行为有变就同步改已有描述。提交前再复核一遍，确保描述与最终代码一致。

给在这个仓库里改代码的 AI / 人类协作者。只写容易踩错、又不好从代码里一眼看出来的东西。

## 1. 这是什么

Tauri 2 桌面播放器：打开本机视频，自动配同目录的弹幕 XML 与字幕一起播。

- 前端**没有构建步骤**：`src/index.html` 是唯一入口，CSS 与 JS 全部内联，`src/vendor/` 下的 Artplayer 与两个插件是本地化副本，不走 CDN。
- 后端是 Rust，12 个文件（`lib.rs` + 10 个模块 + `main.rs`）：**没有转码/解析模块** —— 解码、渲染、字幕全交给 `mpv.exe` 子进程，Rust 侧只做 mpv 进程 / JSON IPC / Win32 宿主子窗口，以及文件系统、注册表命令与测试控制面的薄封装。弹幕的原生覆盖层是 C++/D3D11/D2D/DirectComposition，由 `native_danmaku.rs` 通过 C ABI 管理。

## 2. 代码地图

| 文件 | 职责 |
|---|---|
| `src/index.html` (~3410 行) | 整个前端。播放器装配、弹幕（去重/密度；原生模式整份下发一次，DOM 回退仍窗口化/跳播补场）、mpv 轨道菜单（字幕/音轨）+ 字幕样式下发、画面适配、循环方式/下一集/打开文件夹自动开播、停止播放、断点续播、设置页、拖放 |
| `src/native-player.js` | mpv 接线层（`DesktopNativePlayer` / `DesktopMpv`）：异步 IPC + 事件，给 Artplayer 一个假 `<video>` 的 provider |
| `src/native-timeline.js` | 假 `<video>` 垫片：时间轴/事件由 mpv 的 250ms 状态推送伪造 |
| `src/vendor/artplayer.js` | 播放器内核，本地副本，**不要改** |
| `src/vendor/artplayer-plugin-danmuku.js` | 弹幕插件，本地副本，只在必要时打补丁（`.orig.js` 保留原版） |
| `src-tauri/src/lib.rs` | 命令注册与薄壳：文件系统命令（`fs_stat` / `scan_folder` / `scan_subtitles` / `pair_danmaku` / `read_text` / `reveal_path` / 选文件）、29 条 `mpv_*` 命令、`window_set_fullscreen`（mpv 原生全屏桥）、`MpvState` 与 250 ms 状态推送、旧缓存产物过滤（`CACHE_TAG` / `is_cache_name`） |
| `src-tauri/src/native_danmaku.rs` | 原生弹幕覆盖层的 Rust 外壳：DComp 句柄生命周期、队列清洗/稳定排序、样式校验、C ABI 统计 POD；`mpv_native_status/queue/style/sync/frame_limit` 五条命令（`BPLAYER_NATIVE_DANMAKU=0` 可禁用）；容量上限 200,000 条 / 单条 512 UTF-16 / 全列表 8,000,000 UTF-16 |
| `src-tauri/native/overlay_core.cpp` / `overlay_api.h` | C++ 原生覆盖层：独立渲染线程 + 后台 LayoutWorker；D3D11→D2D1→DirectWrite→DirectComposition；默认由 `Present(1,0)` 跟刷新率、可限帧；缓存文字布局并直绘滚动/顶部/底部弹幕；不可变 Timeline 快照、图形设备有界恢复、可选帧轨迹与固定 POD 健康统计 |
| `src-tauri/native/overlay_clock.h` / `overlay_recovery.h` / `overlay_timeline.h` + `.cpp` | 无 Win32 依赖的纯算法：平滑单调的 `PlaybackClock`（残差渐变纠偏、暂停冻结/缓存补报、恢复/倍速/seek/停滞）、可恢复 HRESULT 分类与退避、`buildTimeline`（稳定排序/去重测宽/一次定道）及只读 `active(t)` 二分查询 |
| `src-tauri/src/ipc.rs` | mpv JSON IPC 客户端（Windows 命名管道，`PeekNamedPipe` 轮询读）：命令收发、`request_id`/`event` 分发、断线感知 |
| `src-tauri/src/proc.rs` | mpv 子进程：16 条启动参数、`CREATE_NO_WINDOW`、Job Object（`KILL_ON_JOB_CLOSE`）、看门狗、`quit`→`kill` 收尾 |
| `src-tauri/src/hostwnd.rs` | Win32 宿主子窗口（mpv 的渲染容器）：`CreateWindowExW` / `MoveWindow` / `SetWindowPos(HWND_BOTTOM)` / 显隐 / 销毁；另有独立顶层黑底窗 `BplayerBlackBackdrop` 与主窗 WndProc 子类，按原生客户区同步垫在主窗背后（见 §3.5） |
| `src-tauri/src/blocking.rs` | `blocking()`：把阻塞 IO 丢进 spawn_blocking 线程池，命令薄壳统一用它 |
| `src-tauri/src/open_file.rs` | 从命令行参数/文件关联打开视频：argv 解析、待打开文件 state、`take_open_file` 命令、`bplayer://open-file` 事件 |
| `src-tauri/src/autostart.rs` | 注册表 `Run` 项自启动 |
| `src-tauri/src/updater.rs` | 软件更新：读取 GitHub Release 静态 `latest.json`、下载安装包到临时目录并校验大小 + SHA-256、启动 NSIS 静默安装并重开；`updater_check/download/install/open_releases` 四条命令 |
| `scripts/tauri.mjs` / `scripts/installer-name.mjs` / `scripts/release-manifest.mjs` | Tauri CLI 包装器 + GitHub 合规安装包文件名规则；打包成功后把本次新生成的 NSIS `.exe` 改名并归档到仓库根 `dist/`（同版本覆盖），并在 `dist/` 生成随 Release 上传的 `latest.json`（版本、更新说明、安装包名/大小/SHA-256/地址） |
| `src-tauri/src/testmode.rs` | 测试口子策略层：环境变量解析（默认关、半配置整体禁用的 fail-closed）、受门控命令 guard（updater 四条 / `set_autostart` / `reveal_path` / `pick_video` / `pick_folder`）、路径脱敏、`media_id`、`ready_action` 窗口策略、测试模式单实例旁路、`info_for` 握手信息 |
| `src-tauri/src/testctl.rs` | 仅回环 HTTP 控制面（`std::net` 手写、`127.0.0.1:0`、Host/Bearer/Content-Length/并发上限校验、discovery 原子写删）+ `PendingRpc` / `RpcCore` / `TauriControl` RPC 桥、`TestRuntime`、`/v1/shutdown` 收敛 |
| `tests/fixtures/mock-mpv.mjs` + `tests/helpers/test-app.mjs` | 测试模式协议级 mock mpv（Node 命名管道 JSON IPC，由 Job Object 兜底回收）；测试启动器（隔离 runDir / WebView2 user data、discovery/uiReady 等待、`raw`/`rpc`/`shutdown`/`cleanup`、可选 CDP 端口） |
| `tests/mock-mpv.mjs` / `tests/test-mode-gate.mjs` / `tests/test-ids.mjs` / `tests/test-mode-e2e.mjs` / `tests/test-mode-focus.mjs` / `tests/playwright-smoke.mjs` / `tests/run-regression.mjs` | 测试口子验收：mock 协议自测、前端门控与生产一致性静态门、DOM testid/aria、回环 HTTP/RPC 端到端、不抢焦点、可选 Playwright CDP 冒烟、Node 回归汇总 |
| `tests/native-clock.cpp/.mjs`、`tests/native-timeline.cpp/.mjs`、`tests/native-trace.mjs`、`tests/helpers/msvc.mjs` | MSVC 编译运行纯时钟/时间轴测试（只写系统临时目录）；`native-timeline.mjs --bench` 输出合成性能基线；轨迹分析器离线解析 CSV，`--selftest` 合成序列验证 S1/S2/S5 判定 |

## 3. 模块实现

逐模块的实现细节（职责、接口、数据流、失败语义）见 [docs/modules.md](docs/modules.md)；硬性约束与踩过的坑见 §5。

## 4. 构建与验证

```powershell
npm run build -- --no-bundle        # 只编 exe（src-tauri/target/release/danmuku-video-player.exe），不出安装包
npm run build                       # 出 NSIS 安装包：归档到仓库根 dist/，同目录生成 latest.json
```

**打包产物统一放 `dist/`**：Tauri 原生只会把 NSIS 包写到 `src-tauri/target/release/bundle/nsis/`（中间目录，不再是交付位置），包装器 `scripts/tauri.mjs` 在构建成功后把本次新生成的 `.exe` 规范化文件名并移入 `dist/`，再在 `dist/` 写 `latest.json`；`dist/` 已写入仓库 `.gitignore`，不入库、不提交。历史安装包也已集中到 `dist/`。发版时从 `dist/` 取同版本安装包与 `latest.json`。

**验证界面改动必须把程序真跑起来看截图**，别只断言 DOM 状态。

调试用 CDP：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'
Start-Process 'src-tauri\target\release\danmuku-video-player.exe'
# 然后 http://127.0.0.1:9333/json 拿 webSocketDebuggerUrl，用 Runtime.evaluate 驱动
```

注意：`document.getElementById('someRange').value` 在面板**没打开过**时读到的是 HTML 初始值，不是运行时配置。验证默认值必须先把面板打开。

```powershell
cargo test --lib                     # Rust 单测 81 条（都不需要片源或真 mpv）
```

81 条构成：`lib.rs` 18、`open_file` 9、`ipc` 5、`proc` 3、`hostwnd` 2、`blocking` 1、`native_danmaku` 8、`updater` 9、`testmode` 13、`testctl` 13。`native_danmaku` 原有颜色/文本/模式清洗外，新增 61,566 条稳定顺序全保留、item 上限边界、UTF-16 总量截断不 panic、C ABI `BplayerOverlayStats` 布局 160 字节/对齐/常量一致。`testmode` 覆盖默认关、缺/坏 token、HTTP discovery fail-closed、全部启用、缺 mock 只禁 mpv、guard、脱敏、ready_action/单实例三态；`testctl` 覆盖 Bearer/Host/体积/并发/discovery/RPC 错误映射/shutdown；`proc` 覆盖 spawn 参数顺序。真实解码/呈现、GPU 同步与设备丢失不在 Rust 单测范围。

前端回归（从 `src/index.html` 抠真函数跑，不启动播放器）：

```powershell
npm run test:danmaku    # 同屏去重：danmakuKey/dedupeOnScreen/队列顺序
npm run test:seek       # 跳播补场判据 + 窗口化弹幕 + mpv 窗口 load 竞态
npm run test:loop       # 循环方式 + 手动下一集 + 设置存档 v5→v6 迁移
npm run test:next       # 控制栏下一集按钮：挂载、禁用、点击穿透、状态刷新
npm run test:folder     # 打开文件夹自动开播决策 folderStartIndex
npm run test:subtitle   # 字幕面板：无保存/位置/说明，改动与重置即保存，延时不落盘，mpv sub-pos 95/100，自动挂载优先级/手动令牌，设置弹窗无旧说明页脚
npm run test:native     # 原生弹幕桥：颜色/样式/DPR、整份队列及过滤顺序、设置变化重发、同步去重、DOM 回退窗口化
npm run test:lanes      # 原生车道纯 C++ 算法：入场定道、滚动避碰、丢弃不冒头、固定互斥、轮转
npm run test:clock      # MSVC 纯 C++：PlaybackClock 单调外推、残差纠偏、暂停/恢复、倍速、seek、停滞/reset
npm run test:timeline   # MSVC 纯 C++：Timeline 排序、测宽去重、几何/车道、随机只读查询、代际、取消
npm run test:trace      # 帧轨迹分析器合成自测：S1 错拍、S2 倒退/冻结/巨跳、显式 seek/换代/缩放复位、暂停、S5
npm run test:fullscreen # 标准全屏走 Tauri 原生全屏；窗口全屏走 bplayer-web-fs 铺满程序窗口并重算宿主矩形
npm run test:packaging  # 打包脚本：GitHub 合规文件名、新包移入 dist 且同版本覆盖、旧包不被误改、latest.json 生成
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
npm run test:regression  # 各 Node 回归 + native-clock/native-timeline/native-trace/test-mode-gate/test-ids/mock-mpv 顺序汇总（纯 C++ 脚本需 MSVC）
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

**DOM 回退的弹幕队列必须按时间窗口注入，全量喂给 Web 插件会每帧扫全片（2026-11-19 真片实测；原生激活走上条全量时间轴，不走此窗口）**：用户拿一部 143 分钟、**61566 条**弹幕的片子（`All.Wishes.Come.True.2026.2160p...mkv`）测出来弹幕"走两步停一步"，而 mpv 画面不掉帧（开/关弹幕时 mpv 8 秒丢帧 24 vs 23，几乎一样）—— 卡的只有 WebView 这层。根因在弹幕插件 `update()`：它每帧遍历自己的 `wait`/`ready`/`emit` 三个状态数组，全量注入时等于每帧扫 61566 条，实测**每帧 JS 5–21ms、rAF 从 165fps 掉到 86fps**。修法是 `applyDanmaku()` 只注入**当前时间窗口**（`danmakuWindowSlice`：`[t-180s, t+180s]`），播放中每 150 秒滚一次窗口重新 `p.load()`，插件内部常驻 2–3 千条。**这不是"截断"**：全量仍留在 `danmakuList` 里，任意时间点都能看到该时段的弹幕（用户明确否决过"按顺序截断前 N 条"的做法 —— 那样只有片头有弹幕）。参考 B 站官方接口同样是分段加载：`x/v2/dm/web/seg.so`，`segment_index` 按 **6 分钟**一包、**每包上限 6000 条**（见 bilibili-API-collect 的 `danmaku_proto.md`），不是把整片弹幕一次下发。滚动 reload 会让屏幕上正在飞的弹幕闪一下，这是窗口化的必然代价，用"2.5 分钟闪一帧"换"每帧卡 10ms"。
**弹幕卡顿＝垫片时钟只有 4 Hz（2026-11-19 用户实测）**：`DesktopNativeTimeline.create()` 默认 `mode: 'interval'`，`currentTime` 每 250 ms 才跳一次；弹幕插件按它逐帧取时间，表现是「走两步停一步」（老版本用真 `<video>`，时间轴是浏览器逐帧推进的，所以没这问题）。**必须传 `mode: 'raf'` + `pollHz: 4` + `extrapolate: true`**：每帧用「锚点 + 墙钟 × 倍速」外推、250 ms 拉真实值校准。验收判据：连采 60 个 rAF 帧，`currentTime` 变化帧数应 > 55、最大单帧跳变 < 16 ms（修复前是 60 帧里只有 ~4 次变化）。

**原生弹幕层的边界（以下 DirectComposition 段为 2026-12-17 旧 GPU 路径记录，现仅 `BPLAYER_NATIVE_DANMAKU_CPU_LAYER=0` 回退实验启用）**：覆盖层绑定到 `BplayerMpvHost` 宿主窗口；DComp target 的 `topmost=TRUE` 不能省，`false` 会被 mpv 的视频子窗口整个盖住。覆盖层必须在宿主创建之后、且与宿主同进程；C++ 线程自己建 D3D11/D2D1/DComp 设备，每次 `Draw` 都要 `BeginDraw/EndDraw` 并 `Present(1,0)`，只画弹幕字形，透明处不填背景，否则会遮挡视频或形成全屏黑层。**前端先在 JS 做完屏蔽/去重/密度**，原生层不再抽样，否则相对 DOM 会多出重复或超密弹幕；原生激活时下发整份已过滤列表，DOM 回退才按 ±180 s 窗口注入。激活时清空插件 `danmuku` 队列并切掉 `.art-danmuku`，否则 DOM 和原生弹幕会双份显示。`BPLAYER_NATIVE_DANMAKU=0` 时必须能完整回退 DOM（实测 `.art-danmuku` 恢复 `display:block` 且插件有队列）。原生层不接管普通字幕、不依赖 libass 动画，暂停/拖动/倍速通过 `mpv_native_sync` 喂平滑媒体时钟，不要改回 mpv `osd-overlay`（外部 overlay 在 mpv 0.42 只随视频帧重绘，4K HDR 实测最高约 23–28 更新/秒，60 Hz 面板也上不去）。**原生弹幕字号是物理像素，必须乘 `devicePixelRatio`**：`overlay_core.cpp` 的 D3D/D2D/DWrite 画布固定 96 DPI（1 字号单位 = 1 物理像素），而插件 `fontSize` 是 CSS px（默认 25）。`nativeDanmakuStyleFromPlugin()` 必须先按插件语义把逻辑字号取整，再乘 `window.devicePixelRatio` 下发；否则 100% 屏正常，150% 屏上弹幕相对视频只剩 2/3 大。`syncMpvRect()` 每次同步都要调 `nativeDanmakuSendStyle()`：窗口跨到缩放率不同的屏幕时逻辑尺寸可能不变、DPR 会变，靠完整样式的 `styleKey` 去重触发重发。**100% 缩放屏是设计基准**，其他缩放都以它为参照保持弹幕相对播放器画面的比例；边距是比例、速度是秒数，不乘 DPR。**原生弹幕车道只能入场时定一次**：`LayoutWorker` 对完整列表调一次 `buildTimeline` → `planDanmakuLanes`，把每条的车道和坐标写进不可变 `PlannedComment`，渲染线程只按媒体时间读取；不要为了“避让”每帧重选，否则前条离场会让后条整体跳行。DOM 回退是独立路径，不能因为原生重构删掉其窗口化/补场。**窗口全屏（Artplayer `fullscreenWeb`，按钮文案「窗口全屏」）只铺满应用程序窗口，绝不能调 Tauri 原生全屏**：原生全屏是标准全屏的路，会把整个显示器占掉。它必须与 1.3.6 的 WebView2 版一样盖住应用顶栏/信息栏：mpv 分支的 `#player` 在 `.stage` 里被 `overflow` 裁切，只让 Artplayer 给 `.art-video-player` 加 `.art-fullscreen-web` 不够（视频只铺满 stage，顶栏/信息栏和旧尺寸仍露着）。前端 `art.on('fullscreenWeb', ...)` 必须增删 `body.bplayer-web-fs`：CSS 把 `.stage` 提为 `position:fixed; inset:0; width:100vw; height:100vh; z-index:1`，藏 **应用自己的** `.toolbar`/`.infobar`，`#pageBg` 换黑但保留 clip-path 挖洞，然后 `syncMpvRect()` 重算宿主矩形。**不要隐藏 Artplayer 的 `.art-controls`/`.art-bottom`**：播放器自带控制栏（进度条/暂停/音量/弹幕设置等）是 1.3.6 窗口全屏里要保留的部分；之前的错误是误把应用顶栏 `.toolbar` 当成 Artplayer 控制栏，删掉 `bplayer-web-fs` 后用户实测退回“顶栏/信息栏仍在”的旧样子。标准全屏（原生）仍走自己的 `bplayer-native-fs`，与 `bplayer-web-fs` 各自独立。Artplayer 的 i18n 覆盖**必须放到 `'zh-cn'` 语言键下**：它的 `mergeDeep` 从空对象开始，顶层写 `'Web Fullscreen'` 不会改到语言表，tooltip 仍是旧文案。

**原生渲染的节拍、时钟和快照代际（2026-12-24 重构）**：`overlay_core.cpp` 默认 `frameLimit=0`：交换链必须带 `DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT`，`IDXGISwapChain2::SetMaximumFrameLatency(3)`，`BufferCount=4`；每帧先 `WaitForSingleObjectEx(frameWait_,100,FALSE)` 等到呈现信号，再取当前媒体时间、`BeginDraw→…→EndDraw→Present(1,0)`。**实测 latency1/buffer2 与 latency2/buffer3 在后台/去焦时周期性少一帧；最终 latency3/buffer4+下面QoS的 release 在失焦可见合成 smoke 的首循环稳态（相对保留首条 500–20500 ms，选中3300帧）达到165.0003 Hz、漏拍1/3300（0.0303%）、最长连错1，draw CPU P95 0.489 ms；调试轮次另有后台稳态164.95 Hz/漏拍0.058%。这是低密度合成片源指标，不是高密度真片或相对PotDanmaku的验收。** 代价是最多3帧在途（延迟换平稳）以及比双缓冲多两个 BGRA 缓冲（4K 约多66MB显存/图形内存），不要无证据再加缓冲。设备级 `SetMaximumFrameLatency` 不覆盖 waitable 交换链，已移除。**默认热路径不要软件 sleep/定时器反复 Present；只有显式 `mpv_native_frame_limit(fps)`（白名单 `0/60/120/144/165/240`，非法 Rust 返回 Err）才用高分辨率 waitable timer 按「上一帧开始 + 1/fps」控拍。** 默认 CPU 路径的 `RenderThreadQos::updateCpu` 在 `active && playing && !occluded_` 时只对渲染线程 `SetThreadInformation(ThreadPowerThrottling, EXECUTION_SPEED=0)` 请求 HighQoS，并把线程优先级设 `THREAD_PRIORITY_ABOVE_NORMAL`；暂停/隐藏/空闲或退出恢复系统自动，不请求合成器 boost、不用 `TIME_CRITICAL`，`runCpuPresenter` 提交线程也只用 `ABOVE_NORMAL`（不提升 WebView 整进程）；旧 GPU 回退仍走 `update()` 的 HighQoS + `DCompositionBoostCompositorClock` + `TIME_CRITICAL` 实验参数。**失去焦点后 Windows 会把窗口线程降成 Medium/Low；不加这条调试/直绘CPU耗时从约0.5ms飙到2–8ms、掉到60–120fps，实机反馈与复测都确认。不要用全局高优先级/关闭系统节能或 timeBeginPeriod 代替。** 渲染线程只排空 `sync` 样本喂 `PlaybackClock`、`read(now)`、`timeline.active`、取在屏条目布局并画；不得在热路径整片测量/分道或持 shared 锁绘制。`overlay_clock.h` 连续段按旧有效速率外推，每 0.5 s 朝样本残差纠偏但有效速率限制在 ±12%；残差超 `max(0.20, 0.18*max(old,new rate))` 才算真实不连续。暂停冻结在最后 `read` 返回值，0.75 s 窗内前向/略滞后缓存补报只吸收，超界/过期或恢复时大幅偏差才重同步并计 `discontinuity`；正常暂停不清透明，隐藏/停止才清。**普通样式/seek/队列更新不能 `clock.reset()`**；只有 `sync` 的 active 开关导致 `visibilityEpoch` 改变才清。0.75 s 无新进度会停滞封顶，不能把 250 ms 重复样本提前当停滞。`set_queue` 换代立即撤旧 snapshot、透明等新结果；样式/resize 保留旧 snapshot 继续画（新目标尺寸可以先用旧排布几何直到原子替换），样式/缩放改动后台合并约 180 ms，内容变化立即排；发布必须同时匹配 `changeCounter/queueGeneration/layoutGeneration` 且未取消，取消/迟到结果只计数丢弃。销毁先 stop+取消+唤醒，renderer 退出后先 join LayoutWorker 再释放图形。

**SpriteBaker 形态学外描边与有界缓存（2026-12-26 当前实现）**：`LayoutWorker` 用独立共享 `IDWriteFactory` 测宽；CPU 默认路径与旧 GPU 纹理回退共用 `SpriteBaker` 产出的 PBGRA sprite。**现行不是 `OutlineCollector`/D2D stroke/geometry realization**（那套残留已删，旧 GPU DComp 段落仅历史/实验，不是默认热路径）：`DrawTextLayout` 只用白墨透明底产出灰度覆盖 F，颜色由 `RGB=请求颜色×F` 自己着色；黑色轮廓来自 F 的圆盘形态学膨胀 S，`A=F+S×(255−F)`。不要退回四份整字偏移，也不要退回固定3×3的1px膨胀（亮底发灰的根因）。半径 `outlineWidth = enabled ? min(24, max(2,fontSize*0.10) × outlineStrength) : 0`：基准为物理像素、随字号/DPR 放大，插件界面 `outlineStrength` 只取 **0.5..1，默认1即显示100%**；前端乘0.75后才把物理倍率 `0.375..0.75` 交给原生（Rust/C++ clamp 同范围、默认0.75）。25px@DPR1 基准2.5px、界面100%有效1.875px；旧存档缺 `outlineScaleVer:2` 时按 `旧值/0.75` 迁成界面值，不能重复缩放。关闭时走无黑底的 `Alpha=F`，不能套 `S=F` 的叠加公式。**斜45度投影** `projection45`（默认false）与描边互斥：弹幕菜单在「弹幕描边」右边放「斜45度投影」，点任一选项显式设 `{outline:true,projection45:false}` 或 `{outline:false,projection45:true}`；投影开启时原生 `Style.outlineEnabled` 强制为false，界面沿用 `[data-danmuku-outline=false]` 把描边强度滑块置灰且 `pointer-events:none`，强度保留但不参与投影。原生烘焙把白墨覆盖 F 整体向右下平移整数 `offset=max(2, round(物理fontSize×0.08))` 像素（25px@DPR1 为(2,2)，dx=dy 严格45°）得到硬投影 S，无模糊、无圆盘膨胀，`Alpha=F+S×(1−F)`；padding≥offset+1。DOM 回退投影为 `text-shadow: offsetpx offsetpx 0px rgba(0,0,0,1)`（CSS px），不用描边强度。每项 padding=`max(4,ceil(radius)+1)`，sprite 定位必须读缓存项自己的 padding。整字布局/缓存 LRU 只给在屏项创建，容量2048；`CreateTextLayout`/烘焙失败缓存空项、跳过并计数，不能每帧重试或崩线程；烘焙临时多两张 w×h 字节蒙版，背景线程完成，不在出帧热路径。Rust 接受全部条目（上限200,000），每条截512 UTF-16、总量8,000,000单元；原生保存清洗队列+不可变排布记录，整片解析/滤镜队列另占内存，**不是零拷贝**，别随意抬高上限/缓存。**用户改描边/字号/开关时** `ensureTextStyle` 必须清整批旧 sprite 并更新 `outlineEnabled/outlineStrength/projection45`；渲染线程按 `requestId` 丢弃在途旧结果。暂停时首次重绘遇到后台 `Pending` sprite，必须短轮询继续泵结果直到全部 `Ready/Failed`，否则清屏后要等恢复播放才重新出现弹幕；没有待烘焙项仍无限等待，不能改成常驻轮询。DOM 回退（`BPLAYER_NATIVE_DANMAKU=0`）不是这套圆盘描边：`outlineShadow` 用界面强度×0.75 缩放原有单层 `0px 1px 2px rgba(0,0,0,.85)`（关闭 `none`），用 `style.setProperty("text-shadow", …, "important")` 才能压过 `index.html` 的 `!important`，并需同时刷新 `emit` 与暂停后的 `stop` 状态条目。设备丢失恢复与帧槽细节属旧 GPU 回退，只做分类/退避纯单测，真实 GPU 丢失未实测。

**CPU 弹幕不能把同进程 WebView 的交互线程压死，清屏只清自己的脏矩形（2026-12-25 UX）**：控件条（进度条、播放/音量/设置按钮）是透明 WebView2 里的 DOM，与 mpv 视频、CPU 弹幕共存；旧 GPU 实验的 `TIME_CRITICAL` + `DCompositionBoostCompositorClock(true)` 和提交线程 `HIGHEST` 会压住控件输入/滑出，默认 CPU 路径禁用，仅保留失焦可见所需的 HighQoS + `ABOVE_NORMAL`。`src/index.html` 的控件优化只常驻提升 `.art-controls` 和 `.art-progress` 两个底栏高度的层并去掉 `.art-bottom` 的 `opacity` 过渡，别给整块播放器/`.art-bottom` 加 `will-change`（多一块全播放器合成层，吃显存）。`drawAndPresentCpu` 只对奇偶交替的两块 DIB 分别记录上一帧实际写入的 sprite 矩形（含裁剪后的 `copyW/copyH`），复用时只 `memset` 这些行；不能整屏清零（4K 每帧 33 MB × 165 Hz ≈5.5 GB/s 写带宽）。每处写像素前必须先 push 精确矩形；`ensureCpuTarget` 新建/重建 DIB 已整块清零并清空两套脏表，`releaseGraphics` 也清。若以后加第二类绘制，必须同样记账，否则换尺寸/透明度/离场后会留残影。**rAF 探针不是实际呈现延迟**：合成探针无晚帧只说明 WebView 主线程没被堵死，不能替代用户对控件跟手性的实机验收。

**透明主窗的黑色衬底必须是独立的普通顶层实心窗，不能是 GDI 子窗（2026-12-25 UX）**：`transparent: true` 的 Tauri 主窗靠 `#pageBg` 的 `clip-path` 挖洞透出 mpv；宿主矩形由前端 resize 事件→JS→IPC→`MoveWindow` 异步追，原生窗口已经变大而洞/宿主还停在旧尺寸的瞬间会直接露出桌面壁纸。修法是 `hostwnd.rs` 的 `BplayerBlackBackdrop`：`WS_POPUP` + `WS_EX_TOOLWINDOW|WS_EX_TRANSPARENT|WS_EX_NOACTIVATE`、`BLACK_BRUSH`、无 owner、**不能 topmost**。它只在 `create_host` 所在主线程创建；`main_subclass_proc` 转发原 WndProc 后在 `WM_WINDOWPOSCHANGED/WM_SIZE/WM_MOVE/WM_ACTIVATE` 和 `WM_SHOWWINDOW` 里调 `sync_backdrop`，每次按 `GetClientRect`+`ClientToScreen` 重设位置并把 `main_hwnd` 作为 `SetWindowPos` 的 insertAfter（紧贴主窗下）；主窗不可见或 `IsIconic` 就隐藏。`create_host` 可能在主窗已经显示后才执行，装完子类要立刻显式 `sync_backdrop(main,false)`；`WM_SHOWWINDOW` 的 wParam!=0 时 `IsWindowVisible` 可能还没变真，必须走 `becoming_visible=true`。`WM_NCDESTROY` 恢复原 WndProc 并销毁黑底。实测把同样的 `BLACK_BRUSH` 做成主窗的 `WS_CHILD`（哪怕可见、z-order 在底、强制 `InvalidateRect/UpdateWindow/RedrawWindow`）在透明洞下仍不显形，壁纸/后面应用的文字照样透出；不要改回子窗。`keep_bottom` 只压 mpv 宿主子窗，不移动顶层黑底；也没有引入轮询线程或自管位图，DWM 给这个全客户区实心窗的合成表面内存代价未单独测。原生探针和细节见 report 顶部 2026-12-25 UX 段。

**原生诊断与真实采样口径**：默认启用原生（`BPLAYER_NATIVE_DANMAKU=0/false/off/no` 才回退DOM）；`mpv_native_status` 返回 `stats`（frames/framesWithContent/lastActive、512 个有效提交间隔的 P50/P95、queue/layout generation/builds/cancelled、deviceRebuilds、droppedSamples、lastHr hex、accepted/rejected/stored/requested、presentFailures 等）；`BplayerOverlayStats` C/Rust 镜像 160 字节须同步。`BPLAYER_NATIVE_DANMAKU_TRACE=<路径>` 才创建 8192 帧有界内存环并于退出写 CSV，未设不分配/不写文件；当前 CPU 版实际 26 列，前 21 列同分析器 `TRACE_COLUMNS`，末尾追加 `pump_ms,uploaded_sprites,enddraw_ms,gpu_priority_hr,render_qos`；CPU 路径 `wait_ms` 是等合成器时钟、`present_call_ms` 是上一帧异步 `UpdateLayeredWindow` 耗时，`draw_cpu_ms=pump+paint`，`present_count/present_refresh_count` 仅旧 DXGI 路径有值。旧文/`docs/modules.md` 部分段落仍写 21 列，是过期口径。`tests/native-trace.mjs` 离线统计，`--refresh-hz` 必须用实测刷新率；`--steady-from-ms/--steady-to-ms` 相对保留下来的首条 qpc 选连续稳态窗口（默认全段，原始CSV不改；环满只保留最新8192帧，首条`frame`可非0），启动/首排布/自动重播边界/结尾停顿单列勿混进稳态；S1 至少3000选中帧看中位/有效FPS/晚帧率/漏拍率/最长连错；S5 只包 BeginDraw 到 EndDraw 后 Present 前；`wait_ms`是等帧槽、`present_call_ms`只包Present调用，均不是整帧延迟。**最终 release 后台首循环稳态 S1/S2/S5 全过，但全段含自动重播边界（相邻带内容帧约189/181ms）及采集期间的工具干扰而 fail；不要只贴窗口通过而隐去全段，也不能把低频合成片结果外推到真实高密度4K。****不要边播边高频CDP轮询/启停其他程序再测性能**：实测Node采样本身可造成毫秒级hitch；干净短测在启动并切走焦点后静置约20秒再正常退出。**S2坐标连续不能替代S1**：旧/首版即使缺帧，按媒体时间均匀外推的x比例仍可全通过；反之FPS/平均帧数好看也不能掩盖12ms空拍。后台失焦专项必须核对OS实际前台不是Bplayer且窗口仍可见，录到`document.hasFocus()==false`或等价的OS前台证据，并比较同构建前台/后台两段；只测前台不算通过失焦验收。**轨迹的 `viewport_w/h_px` 必须是实际参与 `xAt` 的 snapshot 尺寸**，不能用 resize 后新目标尺寸：旧 snapshot 尚在画时坐标仍按旧宽高，目标尺寸会制造假巨跳；反过来换代/视口/宽高/时长变化时旧新坐标原点不同，不可直接比较。所以 `generation/视口/宽高/时长` 改变会重起 S2 连续段；时钟确认并重新同步后的首个成功 Present 帧带 `discontinuity=1`，该跳入帧不能计入速度误差，但伪造/漏标会漏报真实 seek 异常。`playing=0` 只用于暂停统计、不参与位移；正常暂停不持续提交因而 S3 的显式 paused 行很少，不能据此宣称真机暂停验收。**S1/S2/S5 全过才是指标证据，单测通过或平均 FPS 好看不算流畅度通过**；采集时先确认目标程序前台可见、无同时抢 GPU 的其他播放器/遮挡，并区分启动、首排布、窗口 resize、结尾与稳态。未取得干净有效的 S1–S7 证据前，交付只写「可测构建/自动化通过，真实流畅度待用户验收」。

**同屏去重不能用插件的 `beforeVisible` 钩子做**：`beforeVisible` 返回 false 只是这一帧不显示，条目仍留在 ready 池里每帧重试，前一条飞走后又会晚点冒出来。必须在装进插件前（`dedupeOnScreen`）直接不进队列；`option.filter` 也只判一次、被拒条目仍留 wait 池。去重与窗口化的唯一入口是 `danmakuQueue()`，密度面板统计和真实注入不能各算一遍。

**DOM 回退的弹幕跳播两条触发路径判据不同，别合并（原生激活时钟自行重同步，不重发队列/不跑插件补场）**：`art.on('seek')` 只由 Artplayer seek setter 发出（进度条/快捷键/点遮罩/自动续播），可直接受理；原生 `<video> seeking` 在长视频缓冲卡顿时也会发、位置几乎没动，必须经 `scheduleDanmakuFlushOnSeek()` 的「相对最近一次 `timeupdate` 超过 3 秒」判据。程序化赋 `art.currentTime`（断点续播、换源）不发 `seek`，靠原生 seeking 兜住。补场的几何全在插件 `seekTo/refit/roll`，不要在前端 `visible` 回调里改 transform；窗口化后跳播要等 `p.load()` 完成再 `seekTo`，晚到的旧 load 由代际号丢弃。

**全屏弹幕卡顿＝mpv 和透明 WebView2 抢 GPU（2026-12-15 用户实测）**：大分辨率片源全屏、高刷新率显示器下（本机 165 Hz），弹幕采用 CSS transition 走合成线程，等于每秒让透明 WebView2 整窗重合成 165 次；mpv 默认 `lanczos` 缩放 + HDR tone mapping 同时占 3D 引擎约 60%，两者相加超过可用帧预算，rAF 从 6 ms 掉到 27–40 ms，弹幕看起来一顿一顿。排查时先隐藏弹幕 / 暂停 mpv 做对照，并同时看 GPU 引擎计数与 CDP rAF 采样——弹幕时钟和队列长度此时都正常，不要误修回旧问题。`--scale=bicubic` 能把 mpv 3D 从约 61% 降到约 42%，明显缓解；要根治需把弹幕位移从 CSS transition 改为约 60 fps 的 JS 驱动（165 Hz 下的合成测试 0 次掉帧，lanczos 负载也能扛住），不要靠关弹幕或全局降低画质。

**mpv 通路全屏必须走 Tauri 原生窗口，不能触发 WebView2 HTML 全屏**：用户实测全屏有声音、有弹幕但整屏黑。Artplayer 原生全屏走 Fullscreen API；WebView2 真的进入 HTML 全屏后，整块 webview 变成不透明黑层，盖死下面独立的 `BplayerMpvHost` 子窗口（即使宿主 rect 正确、fake `<video>` 隐藏也黑）。修复是在 mpv 模式 `installMpvFullscreen()` 重写 `Element.prototype.requestFullscreen` / `Document.prototype.exitFullscreen`，改调 Rust `window_set_fullscreen` 切 Tauri 主窗口原生全屏；同时重写 `Document.prototype.fullscreenElement/fullscreenEnabled` 让 Artplayer 仍认为全屏成功（图标、`.art-fullscreen`、resize 事件照常）。全屏布局靠 `body.bplayer-native-fs`：藏 `.toolbar/.infobar`、`.stage` 固定铺满 `100vw×100vh` 且 `z-index` 只能高于背景、必须低于外侧浮层（当前 `1`；`.block-panel` 是 `70`、设置遮罩 `90`、播放列表 `60`，**不能设 9999** 否则全屏里点弹幕密度等按钮时面板会被 stage 盖住）、`#pageBg` 仅换黑底**不能去掉 clip-path 挖洞**（JS `setPageHole` 仍要在它上面挖出宿主矩形）。**不要用 `.art-video-player{position:fixed;...}` 或移动 DOM**：实测 fixed 根节点会被 stage 的 overflow/层级裁切并导致黑屏/工具栏残留，移动 DOM 又会让 `#player video` 等选择器取不到元素。原生全屏没有 Esc 自动退出，前端捕获阶段监听 Esc。退出后 Tauri 恢复原窗口位置/尺寸，需验证；不要用 `window.__TAURI__.window.getCurrentWindow().setFullscreen`（默认 ACL 拒绝 `plugin:window|set_fullscreen`）。

**音轨规则（mpv 内核）**：mpv 自己解码每一条音轨，默认按容器 `default` 标记选轨；前端只做菜单（`setAid`），**不要**再引入"探测内核能不能解 / 转码 / 隔离"这类逻辑 —— 那套（`probe_mkv_tracks` / `classifyAudio` / `pin` / `ensureAudioTrack`）已随 P3 整体删除。

**Windows 同步命名管道：一个线程阻塞读 + 另一线程写 = 死锁**（IPC 第一版就死在这）：Windows 的**同步**（非 `FILE_FLAG_OVERLAPPED`）句柄在同一 file object 上会串行化 I/O —— 一个线程挂在阻塞 `ReadFile` / `read_line` 上，另一线程的 `WriteFile` 就排队，32 字节的写也永远不返回（实测 `write_all` 8 秒不返回，不是慢是死锁）；`File::try_clone()` 复制的是新句柄但**同一个 file object**，躲不开。解法：读线程只 `PeekNamedPipe` 看有没有数据，有才 `ReadFile`，没有睡 2 ms —— 没有挂起 I/O，写永远不会被挡。**不要改回阻塞读**。

**`--wid` 只吃 uint32 十进制，嵌进去的子窗口是 `WS_DISABLED`**：`--wid` 在 win32 下就是 HWND，必须 `(hwnd as usize) as u32` 再按十进制给，带负号 / 十六进制 mpv 直接拒。mpv 会把宿主窗口里的子窗口 `EnableWindow(0)`，并且内嵌时**忽略 `--border` / `--fullscreen` / `--geometry`** —— 键盘鼠标进不去，全屏 / 加载 / 暂停一律得走 IPC（前端 → `mpv_*` 命令）。别再试图把快捷键 / 滚轮 / 右键菜单接回 mpv 默认绑定。

**`mpv.exe` 是 GUI 子系统，且硬依赖同目录 `vulkan-1.dll`**：PE Subsystem 实测 = 2（没有自己的控制台；同构建的 `mpv.com` 是 Subsystem=3 的控制台外壳），所以 `--version` 在 PowerShell 里重定向能拿到（实测 441 字节）也别指望它有控制台。**导入表里静态列着 `vulkan-1.dll`**（2026-11-19 实测），Windows 不带这个 DLL：打包时 `resources/mpv/` 必须带上它，漏了就是双击没反应（加载器在进程启动前就失败，没有报错窗口）。

**卸载/覆盖安装前必须保留 NSIS 强制结束进程 hook**：`src-tauri/nsis-hooks.nsh` 在 `NSIS_HOOK_PREINSTALL`/`NSIS_HOOK_PREUNINSTALL` 里用 `taskkill /F /T /IM danmuku-video-player.exe` 结束主进程和 mpv 子树。删掉它或把 `/T` 去掉，Tauri 自带的 Restart Manager 检查会因应用不响应 `WM_ENDSESSION` 而在卸载进度页等约 30 秒，还可能留下锁文件的 mpv；不要让 hook 晚于内置 `CheckIfAppIsRunning` 执行。保留的两个钩子由 `tests/installer-filename.mjs` 和 `tests/test-mode-gate.mjs` 看守。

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

**发版**：GitHub Release / tag / 上传资产要**每轮单独拿同意**，跟 git push 是两个独立的门。版本号要同时改 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处。发版资产里必须带上 `dist/` 中打包脚本产出的 `latest.json` 和同版本安装包（`latest.json` 的 `url` 指向同 tag 的安装包；GitHub 资产名空白已转成点号）。

**软件更新不能绕过摘要**：客户端只读可信清单（GitHub Release 固定资产），下载前 `asset_is_verifiable` 必须同时要 64 位 hex SHA-256、`size > 0`、合法安装包名与 HTTPS URL，缺一项就拒绝下载且不落盘；下载后必须同时核对字节数与 SHA-256，不符删除半成品；`updater_install` 只执行 `VerifiedDownload` state 里校验过的路径。install 走 NSIS `/S /R` 并先 `timeout /t 2` 等当前进程退出，不要改回直接覆盖运行中的 exe。`bplayer_update` 存档必须带 `ver` 并白名单回落；跳过版本只抑制启动弹窗，不能连手动检查一起隐藏。

## 6. 代码风格

- 注释用中文，解释**为什么**这么做（尤其是绕过某个引擎缺陷的地方），不要复述代码在做什么。
- 前端是 ES5 风格的 IIFE，别引入构建链或框架；新逻辑跟着现有的 `$()` / `toast()` / `invoke()` 走。
- Rust 侧错误一律 `Result<_, String>` 给前端直接显示，不要吞成 `Option`。
- 仓库只放代码。片源在各自视频旁边，别复制进仓库；临时脚本与测试素材放仓库外（`H:\tmp\`），仓库里不留 `tmp/`、`test*` 这类痕迹。
