<!-- UX-CONTROLBAR-UNDERLAY-2026-12-25 -->
## 2026-12-25 UX 候选：播放控件条卡顿 & 缩放/全屏瞬间露壁纸（工作区改动，未提交、手感/缩放待用户实机验收）

**状态边界**：上一节 Z 序 bug 的用户验收结论已同步到计划/报告；本节是之后新增的两个 UX 优化，改动留在工作区（HEAD 仍为 `90582e5`），没有重打 NSIS，没有 push/发版。自动化与真实窗口探针能证明下面列出的可观测事实；用户主观的控件跟手性、拖动缩放/全屏的瞬时观感尚未取得实机反馈，不写成“已修复验收”。

### 1. 控件条为什么肉

- **已确认的结构**：截图里的粉色进度条、播放/音量/设置/全屏按钮是 Artplayer 的 DOM，跑在盖着 mpv 的透明 WebView2 里，不是 mpv 原生 OSD。`miniProgressBar` 下隐藏态不是 `opacity:0`，而是 `.art-bottom` 恒 `opacity:1`、背景变 `none`，`.art-controls/.art-progress` 用 `transform: translateY(52.5px)→0` 做 0.20 s 过渡；改动前 `computed` 为 `.art-bottom {transition: all 0.2s}`、`.art-controls {transition: transform 0.2s}`，无 `will-change`。因此每次出现/收起都要把整块透明底栏临时提层、重算/重栅格，再与视频/原生弹幕/其他透明 WebView 内容抢合成。
- **并发的原生开销（代码确认）**：默认 CPU 弹幕渲染线程原来沿用旧 GPU 实验的 `HighQoS + DCompositionBoostCompositorClock(true) + THREAD_PRIORITY_TIME_CRITICAL`，提交线程 `THREAD_PRIORITY_HIGHEST`，整个播放期间在进程内抢调度/合成器资源；每帧还把两块 DIB 之一的整块先 `memset(0)`（4K BGRA ≈33 MB/帧，165 Hz ≈5.5 GB/s 纯写），再只画几十条 sprite。GPU 3D 占用没测，不能把问题归因于“mpv 解码慢”或单一原因。
- **探针能说明到哪一步**：改动前用真实 release + 生产模式 + 合成 960×540测试卡/120 条 XML 弹幕，CDP 每 rAF 记时（165 Hz，1280×860，DPR1）。改前各阶段 P50 都约 6.1 ms，只有“鼠标连续移动使控件出现”这一阶段录到 1 次 12.2 ms 长拍（744 帧里 >8 ms 1 帧），其余阶段最大 6.2 ms。也就是说 WebView 主线程并没有普遍卡死，不能用 rAF 单独量化 DWM 实际呈现延迟或证明用户感知的卡顿全部由它解释；优化因此同时减少底栏合成开销和原生 CPU/调度/带宽争用。
- **落地改动**：
  1. `src/index.html` 覆盖规则：`#player .art-video-player .art-bottom { transition:none }`；只对 `.art-controls`、`.art-progress` 常驻 `will-change:transform; backface-visibility:hidden`，`transition-duration:.16s`。不改 vendor 文件；不给整块播放器或 `.art-bottom` 常驻提层，避免多一块播放器大小的合成层显存；不触碰原生弹幕窗口。
  2. `overlay_core.cpp` 新增 `RenderThreadQos::updateCpu`：默认 CPU 路径仅 HighQoS + `THREAD_PRIORITY_ABOVE_NORMAL`（暂停/隐藏/空闲恢复自动），不 boost 合成器时钟、不 `TIME_CRITICAL`；`runCpuPresenter` 由 `HIGHEST` 降为 `ABOVE_NORMAL`。旧 GPU 回退的 `update()` 未改。
  3. `drawAndPresentCpu` 的整屏清零改为两块交替 DIB 各自的脏矩形表 `cpuDirty_[2]`：每次写 sprite 像素之前记录裁剪后的实际写入矩形，下一帧只把该 slot 上帧写过的行清零；空内容帧也会清干净，槽位缓冲预留在初始化时 `reserve(192)`。尺寸变化时 `ensureCpuTarget` 新建的两块 DIB 已整块清零并重置脏表，释放时也清空。
- **优化后探针（最终二进制，合成低密度探针）**：

| 阶段 | 改前 rAF 帧数 / P50 / 最大 / >8 ms | 最终构建 rAF 帧数 / P50 / 最大 / >8 ms |
|---|---|---|
| 静置、控件隐藏 | 414 / 6.10 / 6.20 ms / 0 | 415 / 6.10 / 6.70 ms / 0 |
| 鼠标移动、控件显示 | 744 / 6.10 / **12.20 ms** / 1 | 744 / 6.10 / 6.40 ms / 0 |
| 停手自动收起 | 827 / 6.10 / 6.20 ms / 0 | 826 / 6.10 / 6.30 ms / 0 |
| 再次移入显示 | 498 / 6.10 / 6.20 ms / 0 | 497 / 6.10 / 6.30 ms / 0 |

  最终探针起止 `computed`：隐藏态 `.art-bottom` transition `none`/无背景，controls/progress `translateY(52.5px)`；鼠标移入后为 `matrix(1,0,0,1,0,0)` 且底栏渐变显示；停手后回到 52.5px/无背景。后几次运行进入鼠标阶段前控件已是 hover，`hoverChanges` 记 0 是初态，不是没切换；隐藏/显示样式与 class 转换确实录到。原生弹幕统计改前 `frames=1119, interval P50=6.0601 ms, P95=6.1291 ms`；最终 `frames=1126, framesWithContent=1125, P50=6.0599 ms, P95=6.1320 ms, presentFailures=0, droppedSamples=0, deviceRebuilds=0`。这只说明合成探针的节拍未回退；没有做干净失焦后台 S1–S7 长测，也不能把 rAF 6.1 ms 当成 GPU 呈现/输入到像素延迟。

### 2. 缩放/全屏瞬间为什么露壁纸，怎么垫住

- **根因**：主窗 `transparent:true` 且 `#pageBg` 用 `clip-path` 挖洞让独立 mpv 子窗透出。窗口被系统拉大/切全屏时，新客户区先出现；`window.resize` 之后的 JS→Tauri invoke→`MoveWindow(mpvHost)` 是异步链，mpv 宿主的旧矩形追不上新外框，进入全屏还要等原生切换 Promise 返回后才加 `bplayer-native-fs` 重算矩形。透明洞/未覆盖区域下面没有应用自己的不透明内容，合成器就显示桌面壁纸。只在 JS 里把洞临时补黑会连带遮住 mpv 视频，且仍晚于第一拍原生 resize，不够。
- **最终实现（`hostwnd.rs`）**：主窗背后加独立顶层 `BplayerBlackBackdrop` 实心窗，`WS_POPUP`、`WS_EX_TOOLWINDOW|WS_EX_TRANSPARENT|WS_EX_NOACTIVATE`（`ex=0x080000A0`，**非 topmost、非 layered、无 owner、不进任务栏、不接输入**），类背景刷 `BLACK_BRUSH`。它在 `create_host` 的主线程里创建，给主窗装 WndProc 子类：原消息全部转发，在 `WM_WINDOWPOSCHANGED/WM_SIZE/WM_MOVE/WM_ACTIVATE/WM_SHOWWINDOW` 后按 `GetClientRect + ClientToScreen` 把黑窗用 `SetWindowPos(backdrop, main_hwnd, clientX, clientY, w, h, SWP_NOACTIVATE|SWP_SHOWWINDOW)` 插到主窗正下方；主窗隐藏/最小化就藏，还原或重新激活先回主窗下面。主窗已显示后才建宿主时由 `create_host` 显式首同步；`WM_NCDESTROY` 恢复原 WndProc、销毁黑窗。
- **失败路线（保留在代码注释/AGENTS）**：第一版把同一黑刷做成主窗的 `WS_CHILD`，枚举可见、在宿主下面，强制无效化/重绘后真实屏幕截图里洞下仍是后方应用文字/壁纸；透明 WebView 的洞并不会把被兄弟窗覆盖的 GDI 子窗合成出来。随后用临时真实弹出窗+红色测试刷证实“独立顶层实心窗插在主窗后”确实可见（洞内采样 R255/G17/B22，黑刷则是统一 RGB15,17,22），才改成上面成品形态。

| 最终 release 真实窗口检查（探针独占临时目录，生产模式） | 结果 |
|---|---|
| 启动播放约 7 s，顶层窗口枚举（自顶向下） | `BplayerDanmakuCpuLayer` → `Tauri Window` → `BplayerBlackBackdrop`；黑底 `visible=True, ex=0x080000A0`，矩形 `(640,281)-(1920,1141)` = 主窗客户区 `1280×860`，`ex=0x080000A0` 不含 `WS_EX_TOPMOST` |
| 正常播放纯色测试卡 | 屏幕实采中心彩条颜色未变（绿/蓝/品红/青/蓝），黑底没有盖住 mpv/控件；这里只验证遮挡关系，不拿合成色卡当 HDR/真实片色彩验收 |
| 临时隐藏 mpv 宿主（模拟整块视频面尚未跟上，保留透明洞与页面） | 窗口内部等距采样 **12920/12920** 全为 `RGB(15,17,22)`（`#0f1116`，应用统一近黑）；未出现壁纸、后方文章或应用文字。纯黑衬底经页面原有暗色层后实际观感就是应用同款深底，而不是桌面透出 |
| 对主窗 `SetWindowPos` 直接改尺寸（`ok=True`，不先等前端） | **函数返回当拍**黑底 `(708,301)-(1812,1022)` 已等于主窗新客户区 `1104×721`；同一刻 mpv 宿主仍是旧矩形 `(726,384)-(1970,1084)`，还越出新窗口右边。等约 0.65 s 后 mpv 宿主收紧为 `(761,384)-(1758,945)`，黑底继续精确匹配。证明原生衬底先于滞后宿主接管新露出的区域 |
| 上述改尺寸后隐藏 mpv 宿主再实拍 | 内部按比例取 5 点全为 `#0f1116`；主色统计 8500/8840 为 `RGB(15,17,22)`，其余只是底栏/页面渐变与圆角边少量过渡色；截图里窗口内不再透出后方窗口内容（窗口圆角外仍可见桌面，属正常外形） |
| 最小化 / 还原主窗 | 最小化后主窗 `IsIconic=True`、黑底 `visible=False`；还原后黑底 `visible=True` 且与客户区 `match=True` |
| 向主窗发 `WM_CLOSE` | `probeExited=True`，残留 `danmuku-video-player`/`mpv` 进程 0；子类化未阻碍正常退出 |

**取舍与未测**：黑底是系统实心刷窗口，没有自管位图、不启线程、不占 WebView 主线程，但 DWM 为全客户区顶层窗维护的合成表面可能占显存/系统内存，本次没量它的常驻字节，4K 全屏也不是内存实测项。原生多显示器跨 DPI、极慢磁盘/显卡驱动下的实时手感、其他 topmost 软件压住 Bplayer 的桌面场景未再全量复测；原生跟随只处理本进程主窗的消息，不尝试覆盖其他软件或桌面级置顶。

**验证与构建**：最终 `npm run build -- --no-bundle` 退出 0；`src-tauri/target/release/danmuku-video-player.exe` 12,495,872 字节，2026-12-25 23:56:18，SHA-256 `D33E493E2B3947C1B45452B4419FE09EC17CB9414042740868D497E07B1BFD9F`。`cargo test --lib` **81 passed / 0 failed**；`npm run test:regression` **17/17 PASS、0 FAIL**（含 native lanes/clock/timeline/trace、native-danmaku、mpv-fullscreen、gate、mock-mpv 等），未改测试去放宽断言。探针、合成视频/XML、截图、日志和隔离 WebView 数据都在 `tmp/ux-probe/`，全部为临时资产，收尾删除；当前只保留源码/文档改动，等待用户先在实机试控件跟手性与缩放/全屏观感。

---

<!-- CPU-LAYER-ZORDER-ATTACHED-2026-12-25 -->
## 2026-12-25 更正并修复：弹幕浮在所有软件顶层（提交 `90582e5`，用户验收通过）

**验收结论**：用户 2026-12-25 实机确认该 bug 已修复并验收通过。

**用户核对后的现象**：不是“只显示在 Bplayer 背后”，而是弹幕显示在**所有软件的顶层**。下方 12-24 21:25 段与计划旧状态把它写成“有意保留的桌面级置顶”，这个产品判断是错的；现在按 bug 修。复测 `f025408`（原 release exe，SHA-256 `2ED3FD14…F61B0FA3`）：CPU 层 `BplayerDanmakuCpuLayer` 的扩展样式 `0x080800A8` 含 `WS_EX_TOPMOST`，窗口枚举它在普通应用之上；真实桌面截图确认它同时盖在 Bplayer 视频和其后的其他软件上。

**根因**：`overlay_core.cpp::runCpuPresenter` 创建了 `hwndParent=nullptr`、`WS_EX_TOPMOST` 的无 owner 分层 popup，并在 `!shown` 时 `SetWindowPos(HWND_TOPMOST)`。topmost 是桌面全局窗口带，不属于 Bplayer；所以它既不会随 Bplayer 被别的应用遮挡，也不会随 Bplayer 的窗口组进退。

**修法（仅默认 CPU 层；旧 GPU 回退未改）**：`src-tauri/native/overlay_core.cpp`
1. 分层窗改为普通非 topmost 的 `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` 工具窗，仍由实际调用 ULW 的提交线程创建，避免跨线程提交在 resize 等同步消息互等。
2. `placeCpuLayerAboveHost(layer, hostRoot, show)` 把层插到 Bplayer 主窗（`GetAncestor(hwnd_, GA_ROOT)`，仅作 Z 序锚点）正上方：取 `above=GetWindow(hostRoot, GW_HWNDPREV)`；若 `above` 为空或本身是 topmost 窗，用 `HWND_TOP`（普通非 topmost 带顶端、仍低于所有 topmost），否则把 `layer` 插到 `above` 之下——最终 `GetWindow(layer, GW_HWNDNEXT)==hostRoot`。`SetWindowPos` 带 `SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_NOOWNERZORDER`，需要显示再加 `SWP_SHOWWINDOW`。
3. 每次 ULW 呈现前若 `!shown` 或不再紧挨主窗上方就重排；暂停/空闲时提交线程每 40 ms 看守也做同一检查，所以 Bplayer 被重新激活后（Windows 只把主窗提到普通带顶端）弹幕最迟约 40 ms 贴回；宿主不可见/最小化继续 `ShowWindow(SW_HIDE)` 并跳过 ULW。
4. **尝试过而否决的修法**：给跨线程分层窗直接 `CreateWindowExW(..., owner=cpuOwnerRoot_)`。实测进程卡死、连 `BringWindowToTop` 激活都挂住，故保持无 Win32 owner。现在不用 owner，改由显式 Z 序贴着宿主，同样达到“只在 Bplayer 之上、不压其他软件”的效果且关窗正常。

**最终 release 实机验证**：`npm run build -- --no-bundle` 退出 0；`src-tauri/target/release/danmuku-video-player.exe` 12,497,408 字节，2026-12-25 23:10:40，SHA-256 `B0640E051762FEC260A3CDCB876685E24BCFFAFDBB5CBB59A154FF7380A66320`。正常生产模式启动，真实桌面 `CopyFromScreen` 截图 + 视频区域像素采样（白/黄=探针弹幕，洋红=普通非 topmost WinForms 覆盖窗，深蓝=探针视频底）：

| 场景 | 窗口状态/像素实测（最终二进制；探针脚本、截图、轨迹为临时产物，已清理） | 结论 |
|---|---|---|
| Bplayer 前台播放 | 层 `topmost=False layered=True ex=0x080800A8`；`layer.GW_HWNDNEXT=Tauri Window`；视频区 white=1531、navy=88183 | 弹幕在视频之上、正常显示 |
| 另一个普通应用窗在前台（不重叠） | 前台为另一进程的 WinForms 窗口；层仍直接位于 Bplayer 主窗之上；white=1518、yellow=144、navy=87828，实拍见得到白/黄弹幕 | 失焦但可见仍继续显示 |
| Bplayer 重新回到前台 | 层自动贴回（`GW_HWNDNEXT` 仍是主窗）；white=1522、yellow=275、navy=87350 | 激活后不被自己的主窗盖住 |
| 普通非 topmost 窗口完整盖住 Bplayer | 该窗前台；采样区 100% 洋红：magenta=91800，white=0、yellow=0、navy=0；层本身仍非 topmost | 不再浮在覆盖它的软件上面 |
| 同一普通窗口只盖住右半 | 左半仍显示 Bplayer 视频与白字（white=1295、navy=42040）；右半全洋红（magenta=45150、white/yellow/navy=0）；实拍可见弹幕在遮挡边界被整段盖住 | 层属于 Bplayer 的显示范围，不是桌面浮层 |
| 覆盖窗关闭/Bplayer 重新激活 | 层与主窗相邻，white=1518、yellow=789、navy=86159 | 恢复显示 |
| 最小化 Bplayer | 层 `visible=False` | 自动隐藏 |
| 还原并回到前台 | 层 `visible=True`、直接在主窗上方；white=675、yellow=1051、navy=87522 | 弹幕随画面回来 |
| 向主窗发 `WM_CLOSE` | 约 0.32 s 正常退出，帧轨迹 444,362 字节已落盘，残留 danmaku/mpv 进程 0 | 不再挂死、无孤儿窗 |

**自动回归**：`npm run test:regression` **17/17 PASS**（含 native-lanes/clock/timeline/trace/native-danmaku 等）。`cargo test --lib` 第一次与回归并发跑时 80 passed / 1 failed（`testctl::tests::concurrent_connection_cap`，时序断言拿到 `Null` 而非 `E_BUSY`）；该用例单独重跑通过，随后无并发负载完整重跑 **81 passed; 0 failed**。未改 Rust/JS，本次没有重新跑 E2E/focus/playwright，也没有重新打包 NSIS 或采流畅度轨迹；Z 序修复本身不改变精灵烘焙/混合/ULW 热路径，但流畅度数据不得冒充修复后的新测量。探针视频、临时截图、脚本、轨迹与隔离 WebView 数据都在 `tmp/zorder-repro/`，不属于产品产物，收尾已清理。

---

<!-- USER-SCREENSHOT-CORRECTION -->
## 用户实拍纠正：可见字形与外层生命周期（2026-12-24 21:25）

用户实测指出 21:01 候选弹幕出现在软件背后、关闭后仍残留，且文字呈灰白空壳。根因是：(1) 丢弃了分层窗 owner 后未维持真正 TOPMOST/宿主显隐；(2) CPU 混合漏写目标 Alpha；(3) 居中半描边压入细中文字形，后又发现 WIC 几何填充的 Alpha 不是可用覆盖率。修正：DirectWrite `DrawTextLayout` 正常灰度 AA 生成实心字形，以 RGB/基色恢复覆盖率并重建合法预乘 Alpha；黑边由覆盖率 3×3 外膨胀生成、只垫在填充下；分层窗 `WS_EX_TOPMOST` 且提交线程按帧及 40 ms 空闲超时看守宿主可见/最小化状态，隐藏后不残留。最终 release 21:24:59，12,496,896 字节，SHA-256 `2ED3FD1448069DBD82A20178AE08F9AAF9730F4B3403BEEEB439C752F61B0FA3`。已在真实片源上用桌面实际合成截图看到右侧蓝白弹幕实心字形覆盖在视频画面之上，不再空心或落在窗口后；这次终于补了用户要求的可见性实拍。性能旧数据 finalcpu.csv 是修正前管线（仅附加 Alpha/字形/看守改动），不冒充新构建独立复测；最小化暂停残留与无 owner 可能覆盖其他应用/多屏行为仍需最终验收，未提交。

<!-- REAL-CLIP-CPU-CANDIDATE -->
## 后续实测更正（2026-12-24 晚；取代上文的 release 达标结论）

上文 19:14 geometry/D2D 构建在用户真实 4K HDR HFR 片最大化实测只有约 64.6 fps，失焦实测推翻其合成 smoke 结论。后续实验确认 D2D EndDraw、waitable 交换链、Present 是分层瓶颈；D3D11 sprite 缓存虽把 CPU draw 降到 <1 ms，DXGI Present(0,0) 在真实失焦下仍偶发阻塞 12–40 ms，故也没有交付。

当前工作区候选改为默认 CPU 预乘 sprite 混合（后台 DirectWrite/WIC 编组），两块 DIBSection 奇偶交替，渲染线程绘制下一帧时由独立提交线程 UpdateLayeredWindow，避免把 D3D/DWM 队列背压放在出帧关键路径。旧 D3D/DComp 源码仍在文件内但默认不初始化；`BPLAYER_NATIVE_DANMAKU_CPU_LAYER=0` 仅供回退实验。GPU 线程优先级/compositor boost 不是最终路径的依赖。

**候选实测（不是 PotDanmaku 等价或正式交付声明）**：release 21:01:21，真实片源、约最大化物理视口 2530×1058、OS 实际前台为其他应用；`H:/tmp/bplayer-real/finalcpu.csv` 为关闭定期写盘后的最终8192帧有界轨迹。总跨度49.6727 s，164.899 fps；interval P50 6.061 / P95 6.140 / P99 6.185 / max 12.231 ms；CPU draw P50 1.690 / P95 2.475 / P99 3.127 ms；异步 ULW P50 2.933 / P95 4.745 / P99 5.726 ms（与绘制重叠，不可相加当帧延迟）；active 16–58。8192帧中5个 >8 ms间隔，均为12.0–12.2 ms（约少一拍），集中在23.8–24.6 s与33.8 s；不是零漏拍，也没有屏幕采集/逐条 S1–S7 全通过声明。

**未收口项，因此不得称可直接替代的最终版**：独立 ULW 窗口为无 owner 的 no-activate popup，跨线程 owned 窗口在关闭时死锁故去掉 owner；最小化/被别的窗口完全遮挡时隐藏语义、Z序/多显示器 DPI、长时间 soak/内存上界（当前仅 2048 条目 LRU，CPU 位图尚无字节上限）仍待收紧。本候选二进制在工作区，未暂存未提交，未打包安装器。

# 原生弹幕滚动流畅度重构：构建与验证记录（2026-12-24）

## 交付结论

**用户否决首版后，已针对实机反馈重做两处：失焦但可见时的渲染调度、弹幕描边的绘制方式；并重新编译可测试 release。** 自动门通过，最终 release 在失焦可见合成的低密度短片上取得首个循环内 3,300 帧连续稳态的 S1/S2/S5 通过；单次实测仍有自动重播边界，且没有高密度真片、4K/HDR 或相对 PotDanmaku 的主管验收。**是否达到用户的体验要求仍待实机重测。**

- 可测试二进制：`src-tauri/target/release/danmuku-video-player.exe`
- 构建：`npm run build -- --no-bundle`，退出 0，日志 `H:/tmp/bplayer-fix-build.log`；2026-12-24 19:14:11（本机时间），**12,455,936 字节**。
- **SHA-256：`542FA42890B04CACD4E4DDF555E939587721A91674CA56B012C593BB6B7704EB`**
- 分支 `Danmaku-Plugin-Optimization`，没有 commit/push/tag/release；改动留在工作区。首版 18:42:20 exe（SHA `5F3282…`）作废，不再交付。
- 计划见 [danmaku-renderer-smoothness-plan.md](danmaku-renderer-smoothness-plan.md)，实现见 [modules.md](modules.md) §3.16，测试口径见 [testing.md](testing.md)。

## 用户反馈与根因

| 反馈 | 定位 | 修正 |
|---|---|---|
| 焦点不在播放器上时严重掉帧 | Windows 可把失焦但可见的窗口线程从 High 降到 Medium；调试构建取消显式渲染线程 QoS 时，后台 `draw_cpu_ms` 从约 0.4–0.7 ms 升到数毫秒，实际提交只有约 60–147 Hz。仅加 waitable 链也不够：设备级 latency 1/2 在后台仍有周期性空拍。 | 只对承担绘制的渲染线程，在正在播放且未被遮挡时显式请求 High QoS；暂停/隐藏/空闲/退出恢复自动。交换链改 waitable、每链 latency 3、4 个缓冲，每帧先等帧槽释放再采媒体时间并绘制。 |
| 与 PotDanmaku 渲染效果不同，描边像奇怪的黑边 | 首版在 `DrawTextLayout` 上用灰度抗锯齿把整个字面填黑四次、各偏移一个描边宽度，再画彩色字。字面的抗锯齿边缘叠四份，细轮廓堆成粗黑块，彩色填充也被半透明黑面压暗。 | 改取字体真轮廓，每个 run 只建一次描边 realization 并绘制一圈，再绘彩色填充。保持原字体候选、字号/DPR 和名义描边宽度。 |

QoS 与 waitable 是 Windows/DXGI 的公开机制，见微软 [Quality of Service](https://learn.microsoft.com/en-us/windows/win32/procthread/quality-of-service)、[SetThreadInformation](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-setthreadinformation)、[Reduce latency with DXGI 1.3 swap chains](https://learn.microsoft.com/en-us/windows/uwp/gaming/reduce-latency-with-dxgi-1-3-swap-chains)。轮廓/realization 见 [GetGlyphRunOutline](https://learn.microsoft.com/en-us/windows/win32/api/dwrite/nf-dwrite-idwritefontface-getglyphrunoutline)、[CreateStrokedGeometryRealization](https://learn.microsoft.com/en-us/windows/win32/api/d2d1_2/nf-d2d1_2-id2d1devicecontext1-createstrokedgeometryrealization)、[DrawGeometryRealization](https://learn.microsoft.com/en-us/windows/win32/api/d2d1_2/nf-d2d1_2-id2d1devicecontext1-drawgeometryrealization)。API 名称/签名按本机 Windows SDK 头文件核实；不依赖 PotDanmaku 源码或许可。

## 实现边界与内存/延迟取舍

仍为 Tauri/Rust/mpv/C++ D3D11→D2D1→DirectWrite→DirectComposition；未引入 C#/.NET/WPF/Vortice 或新运行时，不换 Tauri/mpv，不改 `src/vendor/*`，不重写解析/字幕/音轨，不增产品设置项。

1. **平滑时钟/不可变时间轴/完整下发仍是首版重构的组成**：`overlay_clock.h`、`overlay_timeline.h/.cpp`、后台 LayoutWorker、整份过滤队列和代际发布继续保留；本轮未回退 DOM 回退路径。`mpv_native_frame_limit` 仍只用于显式限帧，默认无软件周期 timer。
2. **渲染线程 QoS**：`RenderThreadQos` 调 `SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, …)`，`ControlMask=THREAD_POWER_THROTTLING_EXECUTION_SPEED`、`StateMask=0`，只对当前渲染线程请求 High；不提升 WebView 整进程、不改全局优先级、电源计划、注册表或 `timeBeginPeriod`。`occluded_` 取最近 Present 结果，仅 `active && playing && !occluded_` 请求；析构恢复自动。
3. **帧槽与延迟**：组合交换链 `DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT`、`BufferCount=4`、`SetMaximumFrameLatency(3)`；移除设备级 `SetMaximumFrameLatency(1)`。每轮 `WaitForSingleObjectEx(frameWait_,100,FALSE)` 后 `read(now)`、绘制、`EndDraw`、`Present(1,0)`；target 重建释放旧句柄。**代价是最多约 3 帧在途（以显示延迟换后台平稳），以及比双缓冲多两个 BGRA 缓冲；4K 约多 66 MB 显存/图形内存。**
4. **真轮廓**：`OutlineCollector : IDWriteTextRenderer` 在 `DrawGlyphRun` 经 `GetGlyphRunOutline` 收集每个 run 的路径。对每条路径 `CreateFilledGeometryRealization(path,0.1f)` 与 `CreateStrokedGeometryRealization(path,0.1f,outlineWidth,strokeStyle)`；round cap/round join、solid、miter limit 10。名义宽 `max(1,fontSize*0.065)` 物理像素，是中心线宽、内外各半；每帧沿 x/y 平移一次 stroked realization 再画 filled realization，不吸附像素、不是字号位图、不做四份整字填充。字体链仍 SimHei → Microsoft YaHei UI → Microsoft YaHei → Microsoft JhengHei → Segoe UI；DPR 规则未改。
5. **字形缓存是新内存成本**：只给在屏项建，LRU 上限 2048 个唯一文本；每项保存各 run 的 filled/stroked geometry realization（设备相关的细分资源）与 DWrite 布局。字号变化、设备重建/释放时整批清空，不跨设备复用，失败项无效缓存并计数。相比首版的纯文字布局缓存，实心/描边 realization 会增加设备/CPU 内存；具体字节取决于字体、字形数量和设备，**本轮没有测 RSS/显存增量，2048 是条目上限不是内存上限**。未抬高整队列/布局既有预算，未做零拷贝宣称。
6. **诊断**：`mpv_native_status` 的 160 字节 `stats` 契约未变；release flush 的轨迹从 19 列增为 21 列，最后两列 `wait_ms,present_call_ms`；离线分析器新增 `--steady-from-ms/--steady-to-ms`，只裁分析、不改原 CSV，并输出 `steadyWindow.selectedFrames/totalFrames`。

## 自动门（最终源码）

| 项目 | 结果 | 证据 |
|---|---|---|
| `cargo test --lib --manifest-path src-tauri/Cargo.toml` | **81 passed; 0 failed** | `H:/tmp/bplayer-fix-final/cargo-test.log`；含原生队列清洗/上限/FFI POD 等既有测试。 |
| `npm run test:regression` | **17/17 PASS，0 FAIL** | `H:/tmp/bplayer-fix-final/regression.log`；含 lanes、clock、timeline、trace、native 前端桥、gate、ids、mock-mpv、全屏/packaging/updater UI 等。 |
| `npm run test:trace`（`native-trace.mjs --selftest`） | **PASS** | 合成 165 Hz 均匀通过、60 Hz 错配/交替错拍/帧数不足失败、S2 倒退冻结巨跳、discontinuity 与 generation/视口复位、21 列/空字段/稳态窗口边界。 |
| release 编译与指纹 | **退出 0** | `--no-bundle`；19:14:11，12,455,936 字节，SHA-256 见上。测试后重新计算哈希一致。 |

`cargo test` 与回归均在最终生产源码定稿后重跑。`test:clock`/`test:timeline` 的详细 checks 属于回归子项，日志保存在上述汇总和 `H:/tmp/bplayer-fix-final/regression.log`。未运行 e2e/focus/playwright 或 NSIS 打包；交付物为 release exe，不是新安装包。

## 最终 release 的实机后台采集

**二进制与场景**：上述 19:14:11 release 以正常生产模式启动，无 `BPLAYER_TEST_MODE`，打开仓外已有合成短片 `H:/tmp/bplayer-native-exp/smoke/smoke.mp4` 与 88 条测试 XML（画面统计最多 32 条同时活跃，片长24秒；不是用户真实影片）。按次环境变量设 `BPLAYER_NATIVE_DANMAKU_TRACE=H:/tmp/bplayer-fix-final/prod-bg.csv`、WebView 独立 user-data 目录与仅按次调试端口。我们自建普通 Tk 诊断窗置前作后台专项，启动后静置约 18–20 秒，未做 CDP 轮询/不停启停；确认 OS 前台是该 `python.exe` 诊断窗、并非 Bplayer，Bplayer 仍可见并正常落轨迹。之后为了取图/状态才操作工具，最后用 `CloseMainWindow()` 正常关闭并确认自己启动的 release/mpv 已退出。

**轨迹**：`H:/tmp/bplayer-fix-final/prod-bg.csv`，1,050,950 字节，8192 行数据+表头（环满，保留 `frame=558..8749`，不是完整启动历史），21 列，所有保留行 `present_hr=0x00000000`，无设备重建失败。原 CSV 只在仓外，不属于产品产物。分析命令与结果文件 `H:/tmp/bplayer-fix-final/prod-bg-loop1.json`：

```powershell
node tests/native-trace.mjs H:/tmp/bplayer-fix-final/prod-bg.csv --refresh-hz 165 --min-frames 3000 --steady-from-ms 500 --steady-to-ms 20500
# exit 0；窗口偏移相对该 CSV 保留下来的首条 qpc_s=3.766534
```

| 闸 | 选中稳态结果 | 自动判定 |
|---|---|---|
| S1 出帧 | 选中3300帧；中位间隔6.0588 ms；均值6.0606 ms；有效 **165.0003 Hz**；晚帧率0.000303；漏拍1/3300＝**0.0303%**；最长连错1 | **pass**（PASS 条件：帧数足、中位/有效误差、晚帧/漏拍各≤0.5%、最长连错≤1） |
| S2 轨迹 | `samples=3292`、`longestRunFrames=2683`；backsteps/frozen/jumps/outOfRange全0；比例0.9976–1.0022；绝对误差 P50 0.0650%、P95 0.1751%、P99 0.2062% | **pass** |
| S5 CPU | `draw_cpu_ms` P50 **0.2827 ms**、P95 **0.4886 ms**、P99 0.7113 ms、max5.6441 ms | **pass**（P95≤3 ms、P99<6.06 ms） |

整段首个可见循环的保留数据 `frame558..3967` 共3410帧，媒体时间3319.339→23986.460 ms，按165 Hz应约3410.075帧，对应 `wait_ms` P50 5.6265、P95 5.8084 ms，`present_call_ms` P50 0.1359、P95 0.2292 ms。稳态3300帧内唯一漏拍是 `frame947`：与上一帧起点差12.029 ms、等帧槽11.2699 ms、draw 0.2381 ms；不是持续掉帧，未删除或改数。上面的 pass **仅指该显式窗口**，不是全段冒称通过。

### 全段异常与未解边界

- **默认/放到不当范围不通过**：最初以保留首条为基准套 `--steady-from-ms 2000 --steady-to-ms 22000`（`prod-bg-steady.json`）选中3271帧，因包含下面的自动重播边界而 effective 163.5502 Hz、漏拍32、missedRatio0.9688%、最长连错30，S1 fail。没有把该失败藏掉或改原始CSV。
- **自动重播边界**：`frame3968,qpc24.433163,media8.942ms,generation0,active0,playing1,discontinuity1` 是新循环透明空提交；下一带内容帧 `frame3969,qpc24.621925` 间隔 **188.762 ms**。第二轮 `frame7920→7921` 间隔 **180.525 ms**，同样回到片头 media约5.5→186 ms。没有新证据说明这是渲染线程丢帧，还是 mpv 循环重播/时钟重新同步且尚无弹幕可画；它确实不在稳态统计内，若用户在自动重播瞬间体感卡顿，需要单列继续定位。
- **工具自身干扰**：静置结束后，为了截屏/CDP 读取而启动 Pillow、Node 等操作时出现成簇 `wait_ms` 约10–109ms；这些段不纳入稳态，不能当成普通后台观看掉帧，也不能拿来证明后台很差。反过来，取图后的高 FPS 也不能作为稳态证据。
- **指标范围**：这是低密度合成短片、首个循环约20秒的干净窗口；不是高密度真实4K/HDR影片、不是数小时soak，不是GPU设备丢失实测。`draw_cpu_ms`不含Present/GPU等待；5.6441ms最大值和S1 pass不证明端到端帧延迟或与PotDanmaku完全相当。同 release 的第二次前台视觉短跑只作截图，被我们的截屏/检查操作打断，不冒充另一段正式对照；先前前后台对照是调参用构建，不代替最终 release。
- **S3真机暂停/恢复、S4跳播/换片/150% DPI真屏、RSS趋势**未在本轮完成实机验收；只有既有纯测试/前端契约覆盖的部分。S7主观流畅与观感必须用户确认。

## 最终 release 的真实截图

从最终 release 的实际桌面画面裁出本进程窗口（不经过 CDP `Page.captureScreenshot`，不是 DOM/CSS 伪图）。截图时目标为前台可见，时间码约片头9秒，活动弹幕覆盖红/绿/黄/蓝/品红/青六条彩色底与斜带，便于看不同填充色。临时图在仓外：

- `H:/tmp/bplayer-fix-final/release-bg-window.png`：完整窗口1296×899，工具栏显示 release v2.0.1、合成片时长0:24、88条弹幕；画面正常有彩字且有多个同时滚动/固定项。
- `H:/tmp/bplayer-fix-final/release-zoom-top.png`：原生画面顶部区域最近邻3×放大，可看黄色、红色、绿色、品红、白色、淡黄色字形各自有清晰黑色外轮廓，笔画内部保持自己的填充色；不是首版四叠灰度字面的粗黑块/灰面。
- `H:/tmp/bplayer-fix-final/release-zoom-glyph.png`：单个黄色滚动项最近邻5×放大，边缘是连续抗锯齿轮廓，不是位图硬边。

**视觉结论限定**：自动截图/放大可确认黑边形态已从粗块恢复为细轮廓、填充明亮；不能据此量化“与 PotDanmaku 像素级相同”。字体选择/字重/描边粗细是否合用户口味仍需实测截图对照，必要时再按具体颜色/字号调名义宽度，不能把规格值当主观验收。

## 用户复核入口

1. 直接运行上面的 release exe（路径与哈希见顶部），播放平时最卡的本地片源，重点在播放中点到别的窗口继续工作，让 Bplayer **可见但失焦**，观察几十秒连续滚动、密集和稀疏段、暂停恢复。
2. 对照看黄/红/绿/白等不同填充色：黑轮廓是否仍偏粗、发糊或压暗填充；若观感与 PotDanmaku 有差，记录具体颜色/字号/缩放及是边缘糊还是宽窄差，不把所有差异统称黑边。
3. 若仍有掉帧，请记录前台/后台、是否全屏、活动弹幕大致密度、是否恰在片尾循环或操作面板时；需要客观复测时仍可只对这次进程设 `BPLAYER_NATIVE_DANMAKU_TRACE`，由我按 `docs/testing.md` 重新干净采样。未获单独同意不会启动数小时长测。
