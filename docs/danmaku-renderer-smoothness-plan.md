# 原生弹幕滚动流畅度重构计划

> **供执行代理使用：** REQUIRED SUB-SKILL：使用 `superpowers:executing-plans` 逐任务执行本计划，或使用 `superpowers:subagent-driven-development` 分派任务；每一步用 `- [ ]` 追踪。不要只阅读计划就宣称完成。

> **落地状态（2026-12-25 最新，Z 序修复已提交且用户验收通过）：** 用户纠正了上一版状态段的误判：实际不是“弹幕只显示在 Bplayer 背后”，而是 **`f025408` 的弹幕浮在所有软件顶层**——切到终端/浏览器时弹幕仍盖在它们上面，这是用户反馈要修的 bug。现已把默认 CPU 分层窗从无 owner 的桌面级 `WS_EX_TOPMOST` 改为普通非 topmost 工具窗，由提交线程保持它紧挨 Bplayer 主窗正上方：视频在其下、盖住 Bplayer 的普通窗口在它之上、最小化隐藏、重新激活即贴回；详见 report 顶部 2026-12-25 段与 `docs/modules.md` §3.16。该修复已提交（`90582e5`）并由用户实机验收通过（2026-12-25，“那个 bug 验收通过”）；未重打安装包、未重采流畅度轨迹；分支 `Danmaku-Plugin-Optimization` 未 push、未发版。
>
> **后续 UX 候选（2026-12-25，工作区未提交，待用户实机验收）**：① 播放控件条（透明 WebView2 内的 Artplayer DOM）卡顿：去掉底栏无意义的 opacity `transition:all`、只常驻提升 `.art-controls/.art-progress` 两个滑动层并缩短 transform 过渡；原生 CPU 弹幕线程降为温和 QoS/`ABOVE_NORMAL`，热路径从整屏 `memset` 改为按两块交替 DIB 各自上一帧 sprite 脏矩形清零。合成探针最终各阶段 rAF P50≈6.10 ms、最大≤6.7 ms、>8 ms 0 帧；原生探针 P50≈6.06/P95≈6.13 ms、presentFailures=0。rAF 不等于真实呈现或手感，待用户试用。② 拖拽缩放/切全屏瞬间露桌面：原生独立顶层非 topmost 黑底 `BplayerBlackBackdrop` 由主窗 WndProc 子类按客户区同步贴着主窗背后，不盖视频；mpv 宿主隐藏/滞后时洞内实采统一近黑 `#0f1116`，主窗 resize 返回当拍黑底已到位而 mpv 宿主仍为旧矩形。细节与实测边界见 report 顶部 UX 段、`docs/modules.md` §3.5/§3.16。最终 release 单测 81/81、Node 回归 17/17；这两个 UX 项目前是“已实现+自动化/探针通过，真实手感与缩放瞬时观感待用户验收”。
>
> 滚动效果本身：用户 2026-12-24 已实际使用确认基本达到 PotDanmaku 的阶段；以下是该版本（桌面置顶形态）的历史状态。本计划下方 Task 1–8 正文保留为开工时的原始设计、步骤与验收底稿（未逐项回勾）；历史 D3D/D2D/DComp 热路径在开发中被实测推翻并由 CPU 合成方案取代，失败证据与未决项以 report 及本状态段为准。

## 当前落地状态（2026-12-24 滚动效果；Z 序于 12-25 更正）

| 计划部分 | 当前状态 | 落地说明 |
|---|---|---|
| 跟随刷新节拍、平滑滚动 | **基本实现，用户已确认效果接近 PotDanmaku** | 默认由系统合成器时钟推进；平滑 `PlaybackClock` 吸收 mpv 250 ms 样本抖动。真实 4K HDR HFR 片、约最大化 2530×1058 的旧候选轨迹为 164.90 fps；最终可见版修正了字形、Alpha、置顶与宿主显隐，未把旧轨迹冒充最终独立复测 |
| 完整时间轴、后台排布、稳定车道 | **已实现** | `LayoutWorker` 后台构建不可变 `Timeline`，一次测宽/定道；渲染线程只二分取在屏条目 |
| 原生队列、跳播/暂停/倍速、DOM 回退 | **已实现并保留** | 前端完成屏蔽/去重/密度；原生路径整份下发，DOM 回退保留窗口化；`cargo test`/Node 回归曾通过，最终可见版未重新全套复测 |
| 彩色弹幕的实际绘制 | **已实现，路线改为 CPU 预乘精灵** | 后台 DirectWrite `DrawTextLayout` 生成实心彩色字形，恢复覆盖率后重建合法预乘 Alpha；黑色描边由字形覆盖率向外膨胀生成，只垫在填充下面。渲染线程把彩色精灵混合进两块交替 DIB，独立提交线程异步 `UpdateLayeredWindow`，不再让 D3D11/D2D/DXGI `Present` 的失焦背压卡住出帧 |
| 覆盖层 Z 序与生命周期 | **`f025408` 为桌面置顶（已认定为 bug）；`90582e5` 改为贴着 Bplayer 的普通层，用户验收通过** | `f025408` 的分层窗无 owner 且带 `WS_EX_TOPMOST`，实测压在 Bplayer、WindowsTerminal、Edge 等所有普通应用之上（旧状态段误称“有意保留”）。现改为 `WS_EX_LAYERED｜WS_EX_NOACTIVATE｜WS_EX_TRANSPARENT｜WS_EX_TOOLWINDOW` **不含 topmost**，提交线程按宿主 Z 序把它插在 Bplayer 主窗正上方：mpv/WebView 在其下，普通第三方应用前置时在其上并与 Bplayer 一起遮挡弹幕，不抢焦点不拦截鼠标。宿主最小化时层 `visible=False`，恢复/回前台后贴回主窗上方；关闭实测约 0.3 s 正常退出、无残留窗/进程。跨线程设 Win32 owner 的试验会挂死，已弃用。多显示器跨 DPI、其他 topmost 窗仍由系统 Z 序决定，未全量验证 |
| 2026-12-25 后续 UX（控件条/全屏露底） | **候选已实现，自动化与真实窗口探针通过；用户实机手感/缩放待验收，工作区未提交** | 控件 CSS 合成优化 + CPU 弹幕温和 QoS/脏矩形清屏；原生黑底顶层窗随主窗客户区同步移动/隐藏。详见 report 顶部 UX 段；不改弹幕算法/队列/DOM 回退 |
| 诊断、文档与失败史 | **已记录** | 保留有界帧轨迹、时钟/时间轴/轨迹自测、计划与报告；报告顶部已记录旧 D3D/D2D 构建真实片仅约 64.6 fps、用户截图的灰白空心字、落在窗口背后及关闭残留问题与修正 |

**当前产品边界（2026-12-25 修复后）：** 弹幕层仍是独立分层工具窗而非 mpv/子 HWND 内的绘制，但它现在只贴在 Bplayer 主窗正上方，随宿主一起被普通前置应用遮挡、最小化即隐藏；**不再悬在其他软件顶层**。残留的旧 GPU 回退（`BPLAYER_NATIVE_DANMAKU_CPU_LAYER=0`）仍是 DComp 路径，另有自己的宿主边界，不在本次 CPU 默认修复与实测范围内。

**仍需诚实保留的验收项：** 用户主观滚动效果已基本过关；最终可见修正版有真实桌面合成截图确认字形和层级，但修正后没有重做 2 小时以上长测、所有 S1–S7 独立证据、150% DPI、多显示器及 GPU 设备丢失实测。2026-12-25 Z 序修复做了真实桌面截图/像素与窗口状态验证、自动回归和正常退出实测，但未重采帧轨迹，不能据此宣称流畅度指标复测。内存上 CPU 精灵缓存仍以条目 LRU 为主，字节硬上限是后续优化项。不得把“基本实现效果”改写成“所有边界全部验收通过”。

**目标（原始愿景，已基本达成）：** 让 Bplayer 的原生弹幕在默认跟随显示器刷新率时，达到接近 PotDanmaku 的滚动流畅度：出帧节拍稳定、位置连续、暂停/恢复/跳播不拉回，并保留现有功能与 DOM 回退。

**架构（原始设计 → 实际落地）：** 保留 Tauri + Rust + C++ 进程内原生核心，不引入 .NET/WPF；同步播放时钟、完整时间轴后台预排布、彩色字形缓存和显示刷新节拍均已落地。原计划的 D3D11/D2D/DComp 直绘 + `Present` **没有**成为最终默认热路径；实际是 CPU 预乘字形 + 双 DIBSection + 独立异步分层提交线程，原生覆盖层由 Bplayer 宿主进程创建。Z 序在 `f025408` 误做成桌面级 TOPMOST，2026-12-25 提交已改为非 topmost、紧贴 Bplayer 主窗正上方的工具窗。

**技术栈（实际）：** C++17、Win32、DirectWrite、WIC（后台烘焙）、GDI DIBSection + `UpdateLayeredWindow`（提交）、系统合成器时钟；Rust/Tauri 薄封装；无构建步骤的 ES5 前端；Node 回归脚本 + MSVC 纯 C++ 单测。旧 D3D11/DXGI/DirectComposition 代码暂留作实验回退，默认 CPU 模式不初始化。

**Spec：** 本文件原「目标、现状判断与验收门槛」保留为规格与历史；当前状态以本段为准。

**分支与提交：** `Danmaku-Plugin-Optimization`，起点 main `1e43720`；`f025408` 为上一提交；2026-12-25 的 Z 序修复与文档更新已另提交，仍未 push、未发版。

## 全局约束

- **提交门：** 用户未在本轮明确说「提交 / commit」前，不执行 `git add`、`git commit`、`git commit --amend`、`git merge`、`git reset`。每个任务结束后报告改动、测试和未决项，提交留到用户另行授权；本计划中的所有提交门均为停手点，不是自动执行步骤。
- **许可证：** PotDanmaku 无开源许可证。只把它当行为参照；不复制、翻译粘贴其 C# 源码到仓库，不把其可执行文件作为依赖。使用公开的 Win32/DirectX API 与本文定义的行为自己实现。
- **不扩大范围：** 不引入 C#、WPF、Vortice 或新运行时；不换掉 mpv/Tauri；不改 `src/vendor/*`；不重写弹幕解析、屏蔽词、同文去重、每秒密度、字幕、音轨。目标是滚动流畅度，不顺手添加 PotDanmaku 的新设置项。
- **功能基线：** 现有 `danmakuQueue()` 是屏蔽 → 同文去重 → 每秒密度抽样的唯一入口，原生层不得再抽一次。默认原生层开启；`BPLAYER_NATIVE_DANMAKU=0/false/off/no` 必须仍回退到 Artplayer DOM 插件。保留现有字体、颜色、透明度的视觉基线；改变描边观感必须附前后截图说明。
- **内存：** 整片队列只在换片、屏蔽/去重/密度变化、播放倍速影响去重跨度时下发；不得每个状态样本或每次 seek 重发。拖尾帧轨迹、历史快照与文字缓存必须有固定上限；临时测量默认不写文件。
- **测试素材：** 真实视频/XML 不复制进仓库；临时轨迹、脚本产物放 `H:/tmp/` 或仓库 `tmp/`，结束清理。超过 2 小时的长测不在本计划内，要单独征得用户同意；本计划只做短时稳态测量和短回归。
- **完成定义：** 纯单测通过不算完成流畅度目标。必须构建真实程序、用屏幕上的弹幕验证，并附实际轨迹统计和截图；未达到门槛就继续定位，不把「预计会顺」写成已完成。完成后同步 `AGENTS.md`、`docs/modules.md`、`docs/testing.md`。

## 现状判断：为什么不是只改一个参数

本轮只做了静态代码审阅，没有启动两个程序做同机帧率对比。以下解释用来决定改哪里，不冒充实测结论。

| 现象来源 | 当前实现 | 为什么滚动会不顺 | 重构方向 |
|---|---|---|---|
| 出帧节拍 | `overlay_core.cpp` 固定按 1/60 秒推进，定时等待后再 `Present(1,0)` | 165 Hz 刷新间隔约 6.06 ms；固定 16.67 ms 的提交落在 refresh 中间，会变成约 18.2/12.1 ms 交替。平均 60 帧仍会肉眼顿挫 | 默认不用软件节拍器，直接跟每次垂直同步；只有用户明确限帧时才用高精度定时器 |
| 播放时钟 | 每 250 ms 收到原始 mpv 时间后直接覆盖 `time/wall`；暂停/恢复也从原始值重建 | 样本到达有抖动，恢复可能回拉，连续播放每拍重新定锚会产生小幅前跳/停顿 | 独立媒体时钟：连续段按速率外推、渐进纠偏、暂停冻结最后显示位置、区分小漂移与真实跳转 |
| 每帧成本 | 每个唯一文本预生成字形路径；每帧逐字形 `DrawGeometry` 描边+`FillGeometry` | 高刷新率下单帧预算约 6 ms；中文越多，路径描边越重。目标提高到 165 次/秒后更容易错过垂直同步 | 缓存 `IDWriteTextLayout`，直接 `DrawTextLayout` 描边与填充；只给在屏条目建文字布局 |
| 排布线程 | 渲染线程在窗口队列变化时测量整窗文字、提轮廓并分配车道；前端每 150 秒换一次 ±180 秒窗口 | 首次装载和换窗可能在出帧线程做大量工作；增量车道继承增加状态复杂度 | 已过滤的整份列表一次下发；后台线程测量、规划不可变时间轴；渲染线程只查在屏范围 |
| 故障收尾 | 仅尝试恢复 `D2DERR_RECREATE_TARGET`；无完整设备丢失重建 | 驱动重置等情况下可能停帧或静默退化 | 有界重试重建图形设备，保留队列/时钟；只记健康计数 |

PotDanmaku 的关键不是 C# 或 WPF，而是它把**显示时钟、媒体时钟、排布、文字光栅化**分开了。我们的底层已经是同一组 D3D11/D2D/DWrite/DComp，缺的是这些边界。

## 验收门槛

验收环境优先用用户当前显示器；仓库历史记录过 165 Hz。先记录刷新率、桌面分辨率、缩放、GPU、场景分辨率和程序构建标识。稳态窗口从播放开始并完成首次排布后至少 2 秒起算。

| 编号 | 门槛 | 证据 |
|---|---|---|
| S1 跟刷新率出帧 | 默认模式在 165 Hz 稳态下提交率接近刷新率（约 165 次/秒，而不是停在 60）；相邻 `Present` 间隔中位数约 6.06 ms。≥3000 个已呈现帧的稳态区间里，错过垂直同步的帧 ≤0.5%，不允许连续错过两口 | 原生帧轨迹 + DXGI 呈现统计；60 Hz 场景也要复测约 60 次/秒 |
| S2 滚动位置连续 | 对一条连续在屏至少 120 帧的滚动弹幕：播放中不允许位置倒退或停住；每帧位移相对「该帧实际经过的媒体时间 × 该条速度」不得低于 0.5 倍或高于 1.5 倍；稳态至少 95% 帧在 0.8–1.2 倍内，无单帧巨跳 | 每帧记录首条在屏弹幕的坐标、宽度、视口宽、持续时间和媒体时间，由离线分析器计算 |
| S3 暂停与恢复 | 暂停后保留最后绘制画面，不再推进；恢复第一帧从冻结位置继续，不后退，前进不超过 1.5 个正常帧步长。倍速 0.5×/1×/2×/3× 均成立 | 合成时钟单测 + 真实程序轨迹 |
| S4 真跳转 | 向前/向后跳播后落在正确的新时间位置，不补发历史弹幕、不出现旧窗口条目。连续播放中的小幅采样误差不能误判成跳转；真实跳转必须立即受理 | 合成时钟单测 + 真实程序前进/后退跳播 |
| S5 单帧提交预算 | 验收机 165 Hz、真实密集场景下，`BeginDraw` 到 `Present` 调用前（不含等待垂直同步）的 CPU 耗时 P95 ≤3.0 ms、P99 <6.06 ms，且 S1 不掉口径 | 程序内 QPC 轨迹；若机器有其他瓶颈，报告实际值，不降低门槛冒充通过 |
| S6 兼容回归 | 既有 Rust/Node 回归、原生时间轴/时钟单测全过；DOM 回退可用；150% DPI 下字号仍与现在比例一致；窗口缩放、适配模式、标准/窗口全屏、切换视频无残留弹幕；61,566 条 XML 能完整进入原生时间轴且不掉尾 | 自动测试 + 实机截图/操作记录 |
| S7 主观确认 | 用户在同一台机器观看相同或相近高密度片源，确认滚动接近 PotDanmaku；不以截图或平均 FPS 代替 | 用户反馈；未确认前只写「指标达到，待主观验收」 |

**停止条件：** S1、S2、S3、S4、S7 是本次目标核心。只修时钟但帧间隔仍抖动、只提高 FPS 但位置会倒退、或只换 DirectWrite 却没达到稳态预算，都不能宣称完成。

## 文件与职责

| 文件 | 动作 | 职责 |
|---|---|---|
| `src-tauri/native/overlay_api.h` | 修改 | 保持现有队列/样式/同步 ABI 兼容；仅必要时加限帧设置/诊断字段；注释更新时间、单位、所有权 |
| `src-tauri/native/overlay_clock.h` | 新建，纯算法 | 单调时间驱动的 `PlaybackClock`；无 Win32/D3D 依赖，可用普通 C++ 编译测试 |
| `src-tauri/native/overlay_timeline.h` / `.cpp` | 新建，纯算法 | 输入完整弹幕列表与已量好宽度，产出不可变 `Timeline`；按媒体时间二分取在屏项 |
| `src-tauri/native/overlay_core.cpp` | 重构 | 渲染线程、图形设备与恢复、DirectWrite 直绘、后台排布所有者、采样队列、轨迹记录；不再内嵌逐窗测量和车道继承 |
| `src-tauri/native/overlay_lanes.h` | 保留，按需适配 | 继续作为确定性车道算法；新时间轴在构建时调用一次，不再在每帧/换窗时继承状态 |
| `src-tauri/build.rs` | 修改 | 编入新 `.cpp`，为每个新增间接头文件/源文件加 `rerun-if-changed` |
| `src-tauri/src/native_danmaku.rs` | 修改 | Rust/C++ 桥、队列上限、可选诊断读取；序列化失败/截断不再静默藏在 50k 常量里 |
| `src/index.html` | 修改 | 原生路径下发完整已过滤队列并取消窗口滚动重发；DOM 回退路径原样保留 |
| `src-tauri/src/lib.rs` | 小改 | 注册诊断/限帧命令（若增加）；把状态线程所需的数据交给现有接口，不搅动更新器/单实例/字幕 |
| `tests/native-clock.cpp` / `tests/native-clock.mjs` | 新建 | 时钟边界、暂停、倍速、抖动、跳转的纯算法单测 |
| `tests/native-timeline.cpp` / `tests/native-timeline.mjs` | 新建 | 时间轴排序、在屏查询、固定车道、确定性、边界单测 |
| `tests/native-trace.mjs` | 新建 | 解析帧轨迹/合成轨迹自测，输出 S1/S2/S3/S5 统计；真实采集时才读文件 |
| `tests/native-lanes.cpp` / `.mjs` | 保留/扩充 | 锁住继续复用的车道规则，防止时间轴重构改变结果 |
| `tests/native-danmaku.mjs` | 修改 | 更新前端桥契约：完整下发、过滤顺序、无周期性窗口重发、回退仍窗口化 |
| `tests/native-danmaku.rs` 所在的内联单测 | 扩充 | `src-tauri/src/native_danmaku.rs` 的容量、文本/模式清洗、FFI 输入顺序 |
| `package.json` | 修改 | 新增 `test:clock`、`test:timeline`、`test:trace`，并纳入回归汇总 |
| `AGENTS.md`、`docs/modules.md`、`docs/testing.md` | 修改 | 最终实现细节、命令、踩坑；未实现前不写成既有事实 |

## Review Focus（实现时最容易漏的五类输入）

1. **暂停瞬间仍收到陈旧进度：** mpv 的最后几个样本可能略滞后；用户期待画面冻结不回弹，不能用原始样本直接覆盖已显示位置。由 Task 3 的暂停补报/恢复测试约束。
2. **连续播放中的小抖动被当 seek：** 2×/3× 下 250 ms 间隔意味着约 0.5–0.75 秒媒体位移；用固定小阈值会误判，用过大阈值又吞掉真实小跳。由 Task 3 的倍速、抖动、前向小跳测试约束。
3. **窗口边界/换片残留：** 旧实现依赖增量继承；整片重建或切换文件时，新快照未就绪不能让上一条视频的弹幕继续冒出来。由 Task 6 的队列代际与 Task 7 的旧快照丢弃规则约束。
4. **极端文本和高数量：** 空串、换行/控制字符、超长文本、同一时间同文重复、字号/视口很小或很大、超过 50k/60k 条。不能截断到用户可感知、不能因测量宽度无效让渲染线程崩溃。由 Task 5/6/7 边界测试约束。
5. **后台切换与多屏：** 窗口最小化/遮挡/隐藏后恢复不能被当作长 seek 后爆发；暂停时保留最后画面，真正隐藏或停止应清透明；不同 DPI 与缩放后字号比例不能悄悄变小。由 Task 4 的可见性/代际处理及 Task 8 的 150%/全屏/切换实机验收约束。

---

## Task 1：原生帧轨迹与可重复的基线

**产出：** 能测出「到底哪里不顺」，后续每个性能改动都有同口径数字；默认关闭时无可测开销。

**Files：** `src-tauri/native/overlay_core.cpp`、`overlay_api.h`（若需查询健康）、`tests/native-trace.mjs`（新建）、`package.json`。

**Interfaces：**
- 读取 `BPLAYER_NATIVE_DANMAKU_TRACE=<绝对路径>`；只有启动渲染器时环境变量非空才创建内存环形缓冲，最多保存 8192 帧，退出/销毁时写 CSV。生产默认不分配轨迹缓冲、不写文件。
- 每帧记录：`frame,qpc_s,media_ms,generation,active,first_source_index,first_x_px,first_width_px,viewport_w_px,viewport_h_px,first_duration_ms,interval_ms,draw_cpu_ms,present_hr,present_count,present_refresh_count,device_rebuilds`。没有在屏项时坐标字段为空，不能填 0 参与速度统计。
- `tests/native-trace.mjs` 导出/包含纯分析函数 `summarizeTrace(rows, { refreshHz, minFrames })`，返回出帧中位间隔、超 1.5 倍 refresh 的间隔比例、最长连续错过 refresh 数、首条速度相对误差分位数、倒退/冻结帧计数、draw CPU P50/P95/P99。命令行 `node tests/native-trace.mjs <csv> --refresh-hz 165` 打印摘要，门槛检查以 S1–S5 为准。

- [ ] **Step 1:** 先在 `tests/native-trace.mjs` 写合成序列驱动分析器：165 Hz 均匀序列应通过 S1；12.1/18.2 ms 交替序列必须被判为出帧不合格；带位置倒退、冻结、巨跳的序列分别应被 S2 捕获；暂停段不计入播放速度。运行 `npm run test:trace` 看到分析器逻辑先失败再通过（可先建纯分析器测试）。
- [ ] **Step 2:** 在 C++ 加预分配环形缓冲和仅环境变量启用的落盘；`present_count/present_refresh_count` 从 DXGI `GetFrameStatistics` 取，取不到时写空并标注，不能用提交次数冒充实际呈现次数。测量 `draw_cpu_ms` 包住 `BeginDraw` 到 `Present` 返回前，`interval_ms` 用单调 QPC，无逐帧堆分配/日志输出。
- [ ] **Step 3:** `npm run build -- --no-bundle`，用一份本地高密度片源在 165 Hz 下采当前实现基线到 `H:/tmp/`，写进最终验收报告。此时预期能观察到 S1 的固定节拍抖动；若没观察到，记录实际刷新率和限制，不硬套 165 Hz 结论。
- [ ] **Step 4:** 跑 `npm run test:trace`、`npm run test:native`、`npm run test:fullscreen`；确认未设环境变量时默认路径没有 CSV 文件产生，退出程序后临时路径外无残留。

## Task 2：出帧只跟显示器；软件限帧成为可选

**产出：** 去掉「60 Hz 条件变量等待 + Present 再等 vsync」的双节拍，同时限制预渲染队列，降低输入到上屏延迟。

**Files：** `src-tauri/native/overlay_core.cpp`、`overlay_api.h`、`src-tauri/src/native_danmaku.rs`、可选 `src/index.html`（仅当暴露限帧设置）；无需新增 UI 才验收默认路径。

**Interfaces：**
- `bplayer_overlay_set_frame_limit(void* handle, uint32_t fps)`；允许 `0, 60, 120, 144, 165, 240`，其他值由 Rust 拒绝或回落 0 并在状态里说明。`0` 为默认「跟随显示器」。
- 渲染循环在 `fps == 0 && active && playing` 时不调用任何 sleep/timer 等下一次软件帧；连续 `BeginDraw…EndDraw→Present(1,0)`，由垂直同步决定节奏。仅当 `fps > 0` 才以高分辨率 waitable timer 约到「上一帧开始 + 1/fps」，不能退回毫秒级 `Sleep`/粗条件变量节拍。
- 创建 DXGI device 后取得 `IDXGIDevice1`，把 `MaximumFrameLatency` 设为 1；Present 的错误码进入健康统计，不能只写调试输出后继续装正常。交换链保持两缓冲、预乘 alpha、`Present(1,0)`，不要用 `Present(0,0)` 忙等。

- [ ] **Step 1:** 在 Task 1 的轨迹上给旧循环补一条特征断言：出帧间隔与 refresh 不同步；这是基线证据，不把旧行为固定为正确。
- [ ] **Step 2:** 实现帧上限状态与两种循环策略；默认 0 完全不等待，Present 是唯一节拍源。有限帧上限时才创建/使用 timer，销毁时关闭句柄。D3D 设备丢失时的恢复接口留给 Task 7，本任务只保证 Present 失败被记录。
- [ ] **Step 3:** `cargo test --lib`、`npm run build -- --no-bundle`；同机同片源采 165 Hz 轨迹，预期提交率从约 60 提到约 165、S1 的错拍降至门槛内。再测 `set_frame_limit(60)` 时约每 16.67 ms 一帧且不再出现旧双节拍。
- [ ] **Step 4:** 采 60 Hz 模式或把显示切到 60 Hz 短测，确认默认跟随仍约 60 而非无节制忙画；最小化/暂停时不空转 CPU。保存改前/改后轨迹摘要供最终报告。

## Task 3：平滑媒体时钟——先纯算法，再接入渲染线程

**产出：** 出帧再均匀，弹幕坐标也不因样本到达早晚或暂停恢复而前跳/回拉。

**Files：** 新建 `src-tauri/native/overlay_clock.h`、`tests/native-clock.cpp`、`tests/native-clock.mjs`；修改 `overlay_core.cpp`、`overlay_api.h`（若调整 int playing 的含义会写清）、`src-tauri/src/native_danmaku.rs`、`package.json`、`src/native-danmaku` 相关测试。

**Interfaces（纯 C++，秒为单位，不含 Win32）：**
```cpp
namespace bplayer {
struct PlaybackSample {
    double positionSeconds;
    double observedSeconds; // 单调时钟；同一 origin 的到达时间
    double rate;            // > 0
    bool playing;
    double durationSeconds; // 0 表示未知
};
struct ClockUpdate { bool discontinuity; bool stalled; };
class PlaybackClock {
public:
    void reset();
    ClockUpdate update(const PlaybackSample& sample);
    double read(double nowSeconds); // 单调不减的媒体秒；上限 duration 和连接丢失保护
    bool isStalled() const;
    unsigned long long discontinuities() const;
};
}
```
- 只接受 `observedSeconds` 严格递增的样本；乱序/重复到达忽略。输入非有限、负位置、非正速率由 C ABI/调用方清洗，纯类保持前条件。
- 连续播放：锚点用「最近一次实际渲染读到的时刻」生效，斜率调整不能倒填已经画过的区间；位置样本有残差时只在有限速率修正内逐渐收敛，不把每个延迟到达的样本当新起点硬重置。我们的 mpv 样本约 250 ms 一次，连接保护至少覆盖正常 250 ms 周期和其抖动；PotDanmaku 用 50 ms 轮询，不能照抄它的 250 ms 上限让我们的 250 ms 输入周期性冻住。实现取可配置 `extrapolationLimitSeconds`，生产值 0.75 秒，超过后停在有界外推位置等待新样本，不无限飞。
- 暂停/恢复：普通 `playing: true→false` 冻结在最后已绘制位置；暂停后一个缓存刷新窗的小前向补报只更新内部参考、不推动画面；向后变化、超出有界范围或过期后的改变才是真跳转。`false→true` 从冻结位置继续，首帧不许回退或补算等待期间。真实暂停期间拖动仍必须作为跳转生效。
- 速率：`0.5/1/2/3×` 及播放中换速在读取锚点处换斜率，不把新速率追溯应用到样本迟到的那几十毫秒。`synchronousPlayback` 决定视觉持续时长，仍由现有前端样式链路决定；时钟只负责媒体时间乘真实播放速率。
- 停滞：有状态且在播放但位置长期完全不更新才标记 stalled 并停止外推；250 ms 正常重复样本不能触发。恢复更新/速率变化重建当前段锚点并计入诊断。
- `read` 同一时钟只由一个消费者调用（渲染线程）；`reset` 用于覆盖层隐藏/停止后的新会话或明确的媒体源切换，不用于暂停、普通 seek、样式变化或同一片源的屏蔽/去重/密度更新。换片导致媒体时间大幅回跳也可由真实跳转检测自然识别，不依赖每个队列版本都重置时钟。

- [ ] **Step 1:** 写 `tests/native-clock.cpp` 至少 10 组场景并以 `assert` 固定行为：①1×/2×/3× 每 250 ms 样本、到达抖动 0–40 ms，连续 `read` 的增量始终前进、无停顿、无倒退，稳态步长不超出正常范围；②50 ms 高频样本下更平滑；③乱序/同时间戳/重复原始位置忽略；④播放中暂停，冻结值与最后 `read` 相同；⑤暂停后缓存补报小幅前进仍冻结；⑥暂停中向后/大幅向前拖立即变更位置；⑦恢复首帧不回退且不重复累积传递延迟；⑧自然连续段小幅采样偏差被缓慢纠正而非跳变；⑨真实前跳/后退触发 `discontinuity`；⑩长时间无新样本在 0.75 秒后冻结、恢复后重新同步；⑪`reset` 清除会话状态。
- [ ] **Step 2:** 新建 `tests/native-clock.mjs` 复用 `native-lanes.mjs` 的 MSVC/vcvars 发现方式，编译 `overlay_clock.h` + `native-clock.cpp` 到系统临时目录运行；加 `npm run test:clock`。先确认接口/行为测试失败，再实现纯头文件让全部通过，输出 `native clock: PASS`。
- [ ] **Step 3:** 改 `Shared`：`bplayer_overlay_sync` 进入时抓单调时间，把 `{time, playing, rate, active}` 作为带序号样本放入有界队列（建议 64，满时丢最旧并在诊断计数），不再直接覆盖一个供 worker 外推的 raw 锚点。渲染线程每轮醒来排空新样本喂 `PlaybackClock`；换活动状态/队列代际 `reset`。不可见时不读、不绘制、不积累待处理样本。
- [ ] **Step 4:** 暂停时保留目标表面上最后一次有效画面，不为了「更新」而把它画到旧原始时间；恢复等下一轮有效读数/样本后继续。`active=false`（隐藏、清空弹幕、停止）仍必须清成透明，不能因为保留暂停画面变成残影。
- [ ] **Step 5:** 构建并跑 `npm run test:clock`、`cargo test --lib`、`npm run test:native`。真机同片源复测 165 Hz S1–S4：尤其 2×/3× 连续播放无每 250 ms 微顿，暂停/恢复首帧不回退。此时每帧仍可能是旧的几何描边；若 S5 超标或肉眼仍顿，继续 Task 4，不能只凭时钟通过宣称完成。

## Task 4：文字绘制改 DirectWrite 直绘热路径

**产出：** 去掉每帧逐字几何描边/填充的高成本路径，用字形光栅化缓存和少量文字布局撑住高刷新率。

**Files：** `src-tauri/native/overlay_core.cpp`（移除 `OutlineCollector`/`GlyphOutline`/`ID2D1PathGeometry` 逐帧路径及只为提取轮廓的调用），必要时拆 `overlay_text_cache.h/.cpp` 并更新 `build.rs`；不改 `overlay_lanes.h`。

**Interfaces：**
- 渲染器保留现有字体选择回退链（优先原行为，不因追流畅度悄悄全换字体）；对当前字号创建 `IDWriteTextLayout`，设置 `NoWrap`。缓存按文本内容键存储，容量 2048，超过按最近最少使用淘汰并 `Release`；字号变化清空全部布局与文字格式。
- 每帧只对在屏条目取/建布局；用 `GetMetrics().width/height` 作为位置宽高。在 D2D 设备上下文设置灰度文字抗锯齿，`DrawTextLayout` 用不吸附像素的动画选项（按本机 Windows SDK 实际枚举核实拼写）。描边按水平/垂直四个单位方向分别偏移同一描边宽度后画轮廓色，再在原点画填充色；描边宽度初值与现在相同为 `max(1, fontSize×0.065)` 物理像素，若实机截图明显比基线粗/虚再整体调此参数，不为单条造特例。颜色 alpha、整体 opacity 与现状一致。
- BeginDraw 清成全透明仍是每帧首步；空列表/暂停/覆盖层不可见不要无意义提交新内容。`EndDraw` 后只一次 `Present(1,0)`，不能为了保险再 wait/sleep。

- [ ] **Step 1:** 先用同片源截一张含白字黑边、彩色字、顶部/底部固定和最长滚动中文的改前图到 `H:/tmp/`；采 Task 1 的 draw CPU 基线与 S2 坐标轨迹。此时只记录，不把旧几何路径写进新单测。
- [ ] **Step 2:** 实现文字布局 LRU 与 DirectWrite 直绘，移除渲染路径对 `Factory::CreatePathGeometry` 和 `DrawGeometry` 的依赖；保留字体选择/缺失回退，不让 `CreateTextLayout` 失败静默崩线程，失败项跳过并计数，下一次文本/字号变化可重试。
- [ ] **Step 3:** 语法/构建：`cargo test --lib`、`npm run build -- --no-bundle`；实机打开同片源确认文字内容、颜色、居中固定和底部定位正确。生成改后截图并目视对比；如果描边明显更粗/更虚/缺笔画，调整偏移/抗锯齿/描边宽度后再验，不以「能看见」作通过。
- [ ] **Step 4:** 采改后轨迹：S5 的 draw CPU 预算达标，S1/S2 不回退。若仍超预算或掉拍，查看是否在反复创建布局/清理全缓存/在渲染线程调用过重 API，修正后再进 Task 5。

## Task 5：确定性完整时间轴（纯算法）

**产出：** 用一次后台计算取代渲染线程逐窗测量与车道继承；任意时间查询 O(log n + 在屏数)，无历史状态副作用。

**Files：** 新建 `src-tauri/native/overlay_timeline.h/.cpp`、`tests/native-timeline.cpp`、`tests/native-timeline.mjs`；更新 `src-tauri/build.rs`、`package.json`。复用 `overlay_lanes.h::planDanmakuLanes` 及现有车道规则；不改其规则时保留 `tests/native-lanes.cpp` 原断言。

**Interfaces：**
```cpp
namespace bplayer {
struct TimelineInput {
    std::wstring text;
    uint32_t mode;          // 0 滚动 / 1 顶 / 2 底
    uint32_t color;         // RGB，保留源顺序用于稳定排序
    double startSeconds;
    size_t sourceIndex;     // 全局去重/定位，不使用窗口内索引
};
struct TimelineStyle {      // 由现有 Style + 实际视口/字号换算，均是物理像素
    float fontSize, strokeWidth, marginTopFraction, marginBottomFraction, speedSeconds;
    uint32_t modesMask; bool antiOverlap;
    int viewportWidth, viewportHeight;
};
struct TextExtent { float width, height; };
using TextMeasure = std::function<TextExtent(const std::wstring& text, float fontSize)>;
struct PlannedComment {
    std::wstring text; uint32_t color, mode; size_t sourceIndex;
    double startSeconds, endSeconds;
    float xAtStartPx, widthPx, heightPx, centerYPx; int lane;
    float xAt(double mediaSeconds) const; // 滚动线性，顶/底固定居中
};
class Timeline {
public:
    const std::vector<PlannedComment>& items() const; // 按 startSeconds 升序，同 start 按 sourceIndex
    void active(double mediaSeconds, std::vector<const PlannedComment*>& out) const;
    double maxDurationSeconds() const;
    uint64_t generation() const;
};
struct BuildResult { std::shared_ptr<const Timeline> timeline; size_t accepted, noLane, invalid, tooWide; };
BuildResult buildTimeline(std::vector<TimelineInput> input, const TimelineStyle&, const TextMeasure&, uint64_t generation, const std::atomic<bool>& cancel);
}
```
- 输入为前端已执行屏蔽/同文去重/每秒密度的完整列表；本模块不重复过滤。空白/无效时间/未知模式剔除；清洗仍由 Rust/C++ 输入边界做，计数器可解释。
- 宽度测量按文本去重缓存；若同文本不同字号不共用。负宽、NaN、无穷宽视为无效；过宽规则可在实现时采用「固定弹幕宽于视口不画，滚动宽于 2 倍视口不画」并在构建报告计数；不得截断正常长列表。
- 每条新入场弹幕在整份时间轴中只选一次车道并写死；滚动用与现算法等价的端点相对间距判碰撞，固定弹幕独占，底部优先从下往上。`antiOverlap=false` 保留现有轮转语义。`endSeconds = start + speedSeconds`（当前三种模式同一停留时长，别顺手改为新默认；将来单独产品变更）。
- `active(t)` 二分定位可能相交的范围再按 `end > t` 返回；只读、可由任意多帧/任意时间乱序查，不因先查未来再查过去改变结果。`maxDurationSeconds` 为二分回溯上界。拒绝的条目永不出现在结果里。

- [ ] **Step 1:** 写 `tests/native-timeline.cpp` 并加 Node 运行器 `npm run test:timeline`。固定断言：①乱序输入/同时间多条输出稳定有序且 `sourceIndex` 保留；②测宽回调只对每个唯一文本/字号调用一次；③空列表、越界时间、边界恰好开始/结束（结束不显示）、NaN/负宽/未知模式安全；④滚动、顶、底坐标公式与居中；⑤固定弹幕独占、滚动端点碰撞、宽长文本更快导致不同避让；⑥`antiOverlap=false` 与旧轮转一致；⑦随机查 1000 个过去/未来时间结果与线性扫描参考一致且查询后结果不变；⑧重复构建同输入字节级字段一致；⑨取消后返回 empty/cancelled 状态且不发布半成品。
- [ ] **Step 2:** 运行 `npm run test:timeline`，先看到实现缺失/失败，再实现排序、测宽、调用 `planDanmakuLanes`、生成记录与二分查询，直到全部通过。`overlay_timeline.cpp` 加入 `build.rs` 的编译列表及 `rerun-if-changed`，同时保持 `cargo test --lib` 可编译。
- [ ] **Step 3:** 补小型性能回归（独立 `tests/native-timeline-bench.cpp` 或 Node 可调用的命令行模式）：合成 65,000 条、128 条/秒密集区，在本机 Release/O2 下构建；记录构建耗时与 100 万次 `active` 查询耗时，作为回归基线而非硬性毫秒门槛（CI 机器不同）。要求查询过程不分配每帧新容器容量、不扫描全表；必要时由调用方复用 `out`。

## Task 6：完整列表传输与前端切换（不改 DOM 回退）

**产出：** 原生模式只下发一次整份已过滤列表；每 150 秒窗口滚动、每次远距 seek 不再引发重建。关闭原生时旧 DOM 窗口化原样可用。

**Files：** `src-tauri/src/native_danmaku.rs`、`src-tauri/native/overlay_core.cpp`（只有旧硬上限/接口过渡部分，最终集成在 Task 7）、`src/index.html`、`tests/native-danmaku.mjs`、`tests/native-danmaku` 相关内联 Rust 单测、`package.json`。

**Interfaces：**
- Rust：`MAX_ITEMS = 200_000`、`MAX_TEXT_UNITS = 512` 不变、`MAX_TOTAL_UNITS = 8_000_000`（UTF-16 单元，最坏约 16 MB 连续文本；另有每项结构开销，验收报告记录实占）。C++ `bplayer_overlay_set_queue` 接受相同 `MAX_ITEMS`，`overlay_api.h` 写清；不得一边放行 200k、另一边仍静默截到 50k。超总量有界拒绝并计数/暴露，不调用未定义内存。
- JS 原生发送函数改为 `nativeDanmakuSendAll()`（旧 `nativeDanmakuSendWindow(t)` 在原生分支移除或只留 DOM 用）；数据源为 `danmakuQueue()` 全量，字段仍是 `text/start/mode/color`，`start` 保持现有协议单位秒（JS `number` → Rust `f64` → C ABI `double`），不混用毫秒。原生层被激活或队列清空时必须明确发送当前全量（含空列表）清掉旧内容。
- 调用边界：换弹幕文件、清空、屏蔽开关/词库、去重开关、密度档位、影响去重同屏时长的播放倍速变化时重发整份；普通状态同步、连续播放、暂停/恢复、seek（含远距）绝不重发。DOM 的 `p.load()` 窗口、`seekTo` 补场、150 s 定时器仍仅 `!nativeDanmaku.active` 走。

- [ ] **Step 1:** 先改/补 `tests/native-danmaku.mjs` 从 `index.html` 抠真实函数，用假计时器与假 `nativeDanmakuInvoke` 断言新契约：①原生 active 时调用发送得到超过 ±180 s 的全列表，开头/结尾条目都在；②仍先走 `filterDanmaku → dedupeOnScreen → densityFilter`，不在原生重抽；③重复每 5 s tick/远距 seek 不新增 `mpv_native_queue` 调用；④屏蔽词/去重/密度设置更改重发新全量；⑤原生关闭后仍生成 ±180 s 窗口、原 `p.load`/定时器行为保持。先确认新断言对旧实现失败。
- [ ] **Step 2:** 修改 `src/index.html` 原生分支：`applyDanmaku`/`clearDanmaku`/设置变更走整份发送，原生 active 不启动窗口滚动；`danmakuCatchUpOnSeek` 对原生只让时钟处理，不重发；`nativeDanmakuSetActive(false)` 恢复 DOM 时重新 `applyDanmaku` 可载入当前窗口。样式 key 去重、串行 `nativeDanmakuEnqueue` 保留，避免乱序命令把新队列覆盖回旧队列。加 `window.__bplayerNativeDanmaku()` 的可见队列代际/诊断字段供测试。
- [ ] **Step 3:** 改 Rust 上限并扩充其内联单测：61,566 条全部保留且顺序稳定；恰好 `MAX_ITEMS` 接受、超过有界；超长单条截到 512 单元后的规则不变；超出总 UTF-16 预算停止且不 panic；C++ 预检与服务端常量一致性测试。更新 `native_danmaku.rs` 中旧的「小上限」断言，不删除对控制字符清洗/颜色保留的覆盖。
- [ ] **Step 4:** 跑 `npm run test:native`、`npm run test:danmaku`、`npm run test:seek`、`cargo test --lib`。此任务完成时传输契约就绪；旧渲染器可能因一次量整片而暂时更顿，不以此中间态做体验验收，立即接 Task 7 切到预排布快照。

## Task 7：后台时间轴、原子换快照、恢复边界与诊断收尾

**产出：** 渲染线程彻底脱离全列表测量和窗口历史；换片/改设置稳态不阻塞滚动，图形故障后能自愈。

**Files：** `src-tauri/native/overlay_core.cpp`、`overlay_api.h`、`src-tauri/src/native_danmaku.rs`（诊断可选）、`src-tauri/build.rs`；若拆 `overlay_layout_worker` 同步加构建触发；扩充 Task 3/5/1 的测试与文档。

**Interfaces / 状态机：**
- **输入代际：** `set_queue` 清洗/排序后生成新的 `queueGeneration`，递增；**设置代际：** 新样式、改视口宽高、字体字号产生新 `layoutGeneration`。后台最多同时一个构建，重复更改取消旧请求并合并为最新一次；延迟窗口约 180 ms 只用于合并样式或缩放的连续调整，不延迟初次播放必要的排布。用独立的 DirectWrite factory 做测量，结果通过互斥锁/shared_ptr 发布，不让渲染线程 join/等测宽。
- **可渲染快照：** `{shared_ptr<const Timeline>, TimelineStyle style, queueGeneration, layoutGeneration}`。内容代际变化（换片/清空/改过滤器/倍速改变→前端可能发新队列）立即撤下旧快照并显示透明，直到对应新代际 ready；样式/视口调整可继续显示完整旧快照直到新快照原子替换，避免闪烁。迟到旧代际完成必须丢弃。没有队列时不得显示上一条视频。
- **渲染热路径：** 只做 `clock.read(now)` → `timeline.active(mediaMs/1000, scratch)` → DirectWrite 绘制在有屏内的记录；不 `CreateTextLayout` 给未来 180 秒/整个时间轴，不计算车道，不遍历全列表。此任务后移除旧的 `ensureLaneAssignments/laneHistory_/assignedQueue_` 及按窗布局代码路径；`overlay_lanes.h` 仍由后台 `buildTimeline` 使用，不留两套生产规划器。
- **时钟与代际：** 覆盖层隐藏/停止后的新会话 reset，换片由媒体时间真实跳转或显式会话信号处理；样式重建、同片过滤器更新不清时钟，旧/新快照都沿用同一媒体时间。隐藏/停止清透明，暂停只冻结保留最后画面。窗口关闭/销毁时先后台取消并 join、再释放图形资源/renderer，顺序不得死锁。
- **设备恢复：** `Present`/`EndDraw`/`ResizeBuffers` 返回 `DXGI_ERROR_DEVICE_REMOVED`、`DXGI_ERROR_DEVICE_RESET` 或 D2D 目标失效时，在渲染线程丢弃并重建设备相关资源（D3D/DXGI swapchain/D2D/DWrite 格式/DComp 内容），**不重建队列或重置已排好的 Timeline**；退避 100/250/500 ms，有界重试，期间不出半帧，成功后继续当前媒体时间，失败稳定暴露 `Error`，不忙循环刷屏。线程安全与 UI 暂停画面规则一起检查。
- **健康统计：** 保留 Task 1 CSV；无环境变量时内存仅保留轻量计数（frames、间隔 P50/P95、active、generation、rebuilds、last HR）。新增 C ABI `bplayer_overlay_get_stats(void*, BplayerOverlayStats* out)` 填固定大小 POD，Rust `NativeStatus` 增加 `stats` 字段（旧字段保持兼容），由现有 `mpv_native_status`/队列/样式/同步的返回值按需带出；不在渲染循环里调用 Tauri IPC，不写真实路径/弹幕文本。

- [ ] **Step 1:** 先给纯边界加测试：`tests/native-timeline.cpp` 增代际/取消场景（旧请求完成晚于新请求必须被拒绝；空队列不返回旧条目；样式变更不换内容代际）；若抽出纯 LRU 文字缓存，加容量 2048、命中刷新顺序、字号变化全清测试。同步更新 `build.rs` 对 `.cpp`/新头文件变更触发，`npm run test:timeline` + `npm run test:lanes` 全过。
- [ ] **Step 2:** 实现后台测量/规划线程与原子快照发布，接入 Task 5 `buildTimeline` 和现有 `Style`。删渲染线程的整窗测量、`getLayout` 抽轮廓、车道继承；保留 Task 4 文字 LRU，但只在实际画在屏条目时使用。增加取消/合并逻辑及 `join` 收尾。
- [ ] **Step 3:** 设备恢复路径按上面有界重试实现，把 HRESULT 分类提成可纯测的小函数（只认可恢复设备错误，不吞参数/内存/逻辑错误之外的一切）；不引入无限重建。健康计数/轨迹 `device_rebuilds` 接上；若无法自动制造真设备丢失，明确记录仅单测了分类/退避计算，不能写「实测恢复通过」。
- [ ] **Step 4:** `cargo test --lib`、`npm run build -- --no-bundle`，跑完整 Node 回归（至少 `npm run test:regression`，若它尚未纳入新脚本则把它加入汇总并确保从干净工作区可重复）。实机 61,566 条片：首次打开/中途多次前后 drag/改字号/改密度/切下一集/停止/关播放器再开，观察无旧片残影、无渲染线程长时间空白，临时轨迹显示重排不在稳态滚动时发生。
- [ ] **Step 5:** 检查内存与生命周期：完整队列仅存一份原生拷贝加不可变排布记录；每帧 `active` 用复用 `scratch`，不复制文本；文字 LRU≤2048，轨迹环有界，构建取消后旧 shared_ptr 能释放。短时 5–10 分钟高密度播放观察 RSS 趋势；若上升，先查缓存/快照持有而不是放宽指标。

## Task 8：真实程序验收、文档与交付

**产出：** 用 S1–S7 的可核对证据决定是否算完成；不给用户一串单元测试当体验结论。

**Files：** 仅在验收通过后更新 `AGENTS.md`、`docs/modules.md`、`docs/testing.md`；交付说明可新增 `docs/danmaku-renderer-smoothness-report.md` 记录环境、构建、轨迹摘要、截图路径与限制（截图/CSV 放大仓外，不塞进仓库文档目录）。不改版本号、不发版、不推送、不提交，除非用户另行明确。

- [ ] **Step 1: 自动门。** 从当前分支干净构建：`cargo test --lib`、`npm run test:clock`、`npm run test:timeline`、`npm run test:trace`、`npm run test:native`、`npm run test:lanes`、`npm run test:danmaku`、`npm run test:seek`、`npm run test:fullscreen`、`npm run test:regression`。记录实际通过/失败原文摘要；环境缺 MSVC/依赖导致未跑要写未跑，不写成通过。
- [ ] **Step 2: 真实屏幕门。** `npm run build -- --no-bundle` 出发布 exe；用临时轨迹环境变量启动真实程序并投放本地高密度片源。保存至少三张真实截图：默认滚动高峰、暂停后恢复首段、标准/窗口全屏各一；150% DPI 短测若本机有对应显示/缩放设置，记录字号像素相对基线。逐项填 S1–S6 实测值，不达标就回到对应 Task 调参/修复；若无法在本机采到有效轨迹，明确阻塞项，不能宣称达标。
- [ ] **Step 3: 对照解释。** 用同一次轨迹报告「改前 vs 改后」：出帧率/间隔、错拍率、步长偏差、倒退/冻结帧、draw P95/P99。若指标达到但用户仍觉得不像 PotDanmaku，保留轨迹与视频场景，优先检查刷新率同步、字幕/MPV GPU 抢占、窗口合成/遮挡等实测因素，不用感觉直接改回几何路径。主观验收单独标「待用户确认」。
- [ ] **Step 4: 同步文档。** 按项目 AGENTS 要求更新已有模块描述：原生时钟/时间轴/文字缓存/后台代际/限帧默认/诊断环境变量/新测试命令/容量上限与内存取舍；删去已过时的「原生线程固定 60 Hz」「每次窗口换道继承」等描述。新坑写进 §5。确认没有临时文件落仓库根目录或 `docs/`；只留下本计划与约定文档。
- [ ] **Step 5: 交付停手点。** 向用户报告：改了哪些文件、S1–S7 实测结果与未达/未测项、如何手动复看、是否建议提交。**不执行 git add/commit/push/tag/release。**

## 推荐执行顺序与停手点

1. **先做 Task 1 → 2 → 3：** 对应「跟刷新率出帧 + 平滑时钟」。这是最先可能让用户肉眼感到巨大改善的部分；完成前三项就先真机看滚动、报告 S1–S4，不闷头做完全部才演示。
2. **再做 Task 4：** 保住 165/240 Hz 的单帧预算和视觉对比，避免只改节拍却因绘制重仍掉帧。
3. **然后 Task 5 → 6 → 7：** 整片异步排布与切换收尾，消除窗口周期、跳播、换片时可能出现的卡顿/残留，并加恢复边界。
4. **最后 Task 8：** 运行证据和用户主观确认决定是否完成。任何阶段测得核心门槛不达标，都保留失败证据并定位，不把未验证项包装成「已接近 PotDanmaku」。

**会话恢复入口：** 新会话先读本文件、`AGENTS.md`、当前 `git status`，从第一个未勾选任务继续；不要重读/重跑 PotDanmaku 安装包。参考仓库只在需要核对行为时查看 `H:/tmp/PotDanmaku-eval`（提交 `d970527`，外部临时副本，不属于本项目源码）。
