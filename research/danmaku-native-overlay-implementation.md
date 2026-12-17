# Bplayer 原生弹幕覆盖层接入报告（2026-12-17）

## 1. 结论

已在 `feat/native-danmaku-overlay`（基于 `mpv-engine e4a419c`）接入可运行的 DirectComposition 原生弹幕层，并把接入同步到 `main`。视频仍由 mpv 的宿主子窗口渲染，弹幕由同进程的 D3D11/D2D1/DirectWrite 覆盖层直接画到 mpv 宿主窗口的 topmost DirectComposition 树上；WebView2 只负责播放器 UI，激活时不再由透明 WebView2 每帧合成弹幕层。普通字幕仍走 mpv/libass，与原生弹幕并存。

这是功能接入版本，不是性能定论：本轮验证覆盖了原生字形可见、中文字体、暂停/拖动/倍速/全屏、静音、普通字幕共存和禁用回退；没有完成 4K HDR 长时间运行的 GPU 占用与 mpv 丢帧对比，因此不要把原型基准或本轮冒烟当作最终性能验收。

## 2. 架构

```
danmakuList (JS 解析/屏蔽/去重/密度/时间窗口)
        │
        ├─ danmakuQueue()/danmakuWindowQueue()  ──► 保存到现有窗口逻辑
        │
        ├─ nativeDanmakuSendStyle  ──► mpv_native_style   ──► NativeStyle
        └─ nativeDanmakuSendWindow ──► mpv_native_queue   ──► overlay.set_queue()
art/mpv 250ms 状态 + play/pause/seek ──► mpv_native_sync ──► overlay.sync(外推时间/播放/倍速/可见)
```

- **前端 `src/index.html`**：保留现有解析、屏蔽、去重、密度、窗口与跳播补场语义。`danmakuQueue()` 仍是唯一入口；新增 `nativeDanmaku*` 桥函数，激活后隐藏 `.art-danmuku`、清空插件 Web 队列，通过 `mpv_native_queue/style/sync` 下发；禁用或失败时移除 body 类并调用原 `applyDanmaku()` 恢复 DOM 弹幕。
- **`src/native-player.js`**：`pushState` 在写入垫片状态后把 `{time, paused, eof, rate}` 交给 `window.__bplayerMpvState`；原有 Artplayer 事件继续驱动 `play/pause/seek` 即时同步。
- **`src-tauri/src/native_danmaku.rs`**：持有原生 overlay 句柄，提供 `mpv_native_status` / `mpv_native_queue` / `mpv_native_style` / `mpv_native_sync`。队列在 Rust 侧清洗/排序后转 UTF-16，字体与边距换算成像素/比例，颜色取低 24 位 RGB；总文本量上限 2,000,000 个 UTF-16 单元、最多 50,000 条、单条最多 512 单元。`BPLAYER_NATIVE_DANMAKU=0/false/off/no` 可禁用原生层并回退 Web 弹幕。
- **`src-tauri/native/overlay_core.cpp` / `overlay_lanes.h`**：独立渲染线程持有 D3D11、D2D1、DirectWrite、DirectComposition 与 DComp swap chain。`CreateTargetForHwnd(host_hwnd, TRUE)` 绑定宿主窗口；每帧透明清屏、画描边 + 填充、`Present(1,0)`，约 60 Hz 唤醒。滚动弹幕按当前时间插值 `x = from + (to-from)*progress`，顶部/底部弹幕固定在对应边距；暂停冻结、倍速按 `wall clock × rate` 外推，超过显示时长自动移除。字体回退顺序包含 SimHei / Microsoft YaHei UI 等中文字体，按最终窗口高度换算字号。车道只在场时定一次：`planDanmakuLanes` 的结果按历史 `(start, mode, text)` 缓存，窗口滚动/向后跳播时沿用已分配车道，已丢弃条目保持 -1；样式或尺寸签名变化才重算。
- **`src-tauri/src/lib.rs` / `src-tauri/build.rs` / `Cargo.toml`**：`MpvInner` 持有 overlay；宿主创建后创建、视频矩形变化时 `resize`，初始化失败把原因返回给前端回退；`shutdown` 与 `Drop` 保证销毁顺序。`build.rs` 把 C++ 源码编译为静态库并链接 `d3d11/dxgi/d2d1/dwrite/dcomp/ole32/user32/gdi32/winmm`。

## 3. 本轮验证

### 3.1 自动测试

- `cargo test --lib`：**41 passed**（原 37 条 + `native_danmaku` 4 条：默认开启/显式关闭、mode mask、队列清洗/排序/UTF-16、长度上限与控制字符）。
- 前端回归：`npm run test:danmaku`、`test:seek`、`test:loop`、`test:next`、`test:folder`、`test:subtitle`、`test:native` 全部通过。新增 `tests/native-danmaku.mjs` 钉住颜色/样式换算、窗口队列字段、外推同步与去重；`tests/danmaku-seek.mjs` 增加了原生窗口分支用例。
- 稳定性修复后的回归：`npm run test:lanes`（C++ 纯算法：入场定道、窗口滚动沿用、丢弃不冒头、固定/滚动互斥、重复 key）、`npm run test:fullscreen`（标准全屏原生桥 + Esc + 窗口全屏走 `bplayer-web-fs` 铺满、隐藏应用顶栏/信息栏且保留 Artplayer 控制栏 + i18n 文案）通过；原有前端七项回归、`test:native`、`cargo test --lib`（41 条）继续通过。页面内联脚本抽取后 `node --check` 通过。
- `npm run build -- --no-bundle` 产出 `src-tauri/target/release/danmuku-video-player.exe`；最终 2.0.0 release 在 mpv 开发 worktree `H:\Project\Bplayer-native` 的 `mpv-engine` 分支构建（2026-12-17 22:47:37，10,414,080 字节）。主工作树 `H:\Project\Bplayer` 保持 1.3.6 浏览器内核，仅存放研究报告并重新构建了 1.3.6 的 release exe（10,145,280 字节）；不要从主工作树构建/运行 2.0.0。

### 3.2 真机冒烟

测试片源为 4K HDR《奥本海默》样本片段 + 测试 XML 弹幕 + 普通字幕轨；启动参数开启 CDP 调试，测试期间均先通过 mpv IPC 设 `mute=yes` 静音（后续测试已遵守）。

已验证：
1. 原生层初始化成功；`window.__bplayerNativeDanmaku()` 返回 `available:true, active:true`，`body` 带 `bplayer-native-danmaku`，`.art-danmuku` 的 `display:none`。
2. 截图可见白色/彩色中文弹幕在视频画面上滚动与固定在顶部，暂停后弹幕冻结；4.5s 截图（`H:\tmp\bplayer-native-exp\smoke\shot_paused_4_5.png`）等产物留存。
3. `play/pause`、拖动（`seek`）、倍速（`rate`）触发原生同步；`mpv_native_sync` 的 `active` 随暂停/恢复变化，C++ 侧用外推保持 60 Hz。
4. 全屏：标准全屏（Tauri 原生窗口）进入后宿主矩形铺满、原生层仍显示且随窗口 resize，退出后窗口恢复、弹幕继续；窗口全屏（Artplayer `fullscreenWeb`，按钮「窗口全屏」）只铺满应用程序窗口：`body.bplayer-web-fs` 令 stage 铺满视口、隐藏应用自己的 `.toolbar/.infobar`，并保留 Artplayer 自带 `.art-controls` 控制栏；不动系统窗口尺寸。原生全屏桥与窗口全屏的边界见 `AGENTS.md`。
5. 普通字幕：mpv IPC 设置 `sid=1` 后 `sub-text` 非空（`普通字幕：与原生弹幕同时显示`），说明字幕轨仍在 mpv/libass 渲染，未被原生层替换。
6. 禁用回退：以 `BPLAYER_NATIVE_DANMAKU=0` 启动后 `native.available=false, reason=原生弹幕层已禁用（BPLAYER_NATIVE_DANMAKU）`，body 类不存在，`.art-danmuku` 恢复 `display:block` 且有 11 个 DOM 子元素，视频正常播放。
7. 测试完成后关闭测试实例与 mpv，无残留进程；测试期间从其他会话抢过前台窗口导致截图受干扰，但不影响 IPC/功能断言。

### 3.2.1 稳定性修复与回归

- **车道抖动**：此前 C++ 每帧重算车道，前条离场会让后条整体换道。已改为 `ensureLaneAssignments` 缓存定道，并新增 `tests/native-lanes.cpp` 与 `tests/native-lanes.mjs` 钉住；`overlay_lanes.h` 中固定弹幕的非防重叠轮转不再让已丢弃条目递增序号。
- **窗口全屏（Artplayer `fullscreenWeb`）**：这版曾经把它一并接到 Tauri `window_set_fullscreen`，实测会变成占满整个显示器的原生全屏；窗口全屏按 main 的语义只是铺满播放器自己的程序窗口，已撤回该接管。最终对齐 1.3.6：`art.on('fullscreenWeb', ...)` 进入时给 `body` 加 `bplayer-web-fs`，退出时去掉，然后 `syncMpvRect()`；CSS 把 `.stage` 提为 `position:fixed; inset:0; width:100vw; height:100vh; z-index:1`，隐藏**应用自己的** `.toolbar`/`.infobar`（`display:none`），`#pageBg` 仅换黑底且保留 `clip-path` 挖洞。mpv 分支的 `#player` 原本在 `.stage` 中会被 `overflow` 裁切，只靠 Artplayer 的 `.art-fullscreen-web` 不足以覆盖窗口；这一步就是补回被裁掉的那部分。**不要隐藏 Artplayer 自带的 `.art-controls`/`.art-bottom`**：之前误把 `.toolbar`（应用顶栏）当作 Artplayer 控制栏，删掉 `bplayer-web-fs` 导致用户实测“顶栏/信息栏还在、布局与 1.3.6 不一致”，已恢复并用真实桌面截图确认。控制栏在无鼠标活动时会由 Artplayer 自己 `translateY` 收起，鼠标移入即显示，属正常行为。标准全屏仍走 `installMpvFullscreen()` 的原生桥，两个 body 类独立。`tests/mpv-fullscreen.mjs` 钉住这些约束，以及 i18n 必须嵌在 `'zh-cn'` 下（Artplayer `mergeDeep` 不深合并已有语言对象）。
- **最终真机验证（2026-12-17 22:27–22:29，恢复 `bplayer-web-fs` 的修复版 exe）**：`--remote-debugging-port=9342 --open H:\tmp\bplayer-native-exp\smoke\smoke.mp4` 启动，经 mpv 命名管道 `bplayer-mpv-30948-1` 设 `mute=yes`、`time-pos=2`、`pause=yes`。初始 CDP：`outer=inner=1280×860`、`screenX/Y=640,281`，`body='bplayer-native-danmaku'`，应用 `.toolbar` `display:flex; rect=(16,14,1248,56)`、`.infobar` `display:flex; rect=(16,760,1248,84)`，`.art-controls` 可见。点击 `.art-control-fullscreenWeb` 后：窗口尺寸与位置不变（`outer=inner=1280×860`，`screenX/Y=640,281`，未走原生全屏），`body='bplayer-native-danmaku bplayer-web-fs'`，`.art-video-player` 带 `art-fullscreen-web` 且 rect `(0,0,1280,860)`，`.stage` fixed `(0,0,1280,860)` z-index 1；应用 `.toolbar` 与 `.infobar` 均 `display:none`，**Artplayer `.art-controls` 在鼠标移动后 rect `(10,800,1260,60)`、transform 归零、display:flex**，按钮变为 `'退出窗口全屏'`。桌面实拍 `H:\tmp\bplayer-native-exp\webfs-restored-test-controls.png` 可见：窗口标题栏下面是满幅 mpv 视频与原生弹幕、普通字幕；底部是 Artplayer 自带进度条/播放控制/弹幕输入框/设置与退出全屏按钮；应用顶栏与信息栏完全消失，与 1.3.6 截图布局一致。再次点击退出：`body` 回 `'bplayer-native-danmaku'`，player rect 恢复为窗口内 stage 区域，toolbar/infobar 恢复 `display:flex`，按钮文案回 `'窗口全屏'`。测试实例随后关闭，无残留进程。
- **恢复分支后的最终 exe 复验（2026-12-17 22:48–22:50，`H:\Project\Bplayer-native\src-tauri\target\release\danmuku-video-player.exe`，22:47:37 构建）**：以 CDP 端口 9344 启动 `smoke.mp4`（PID 22568），通过 mpv 管道 `bplayer-mpv-22568-1` 设 `mute=yes`、`time-pos=2`、`pause=yes`。初始 `body='bplayer-native-danmaku'`、`.toolbar/.infobar` 均 `display:flex`、按钮 `窗口全屏`；点击 `.art-control-fullscreenWeb` 后 `body='bplayer-native-danmaku bplayer-web-fs'`、`artFull=true`，应用 `.toolbar/.infobar` 均 `display:none`，Artplayer `.art-controls` 在鼠标移入后 `display:flex; visibility:visible; opacity:1; transform:translate(0,0); rect=(10,800,1260,60)`，按钮 `退出窗口全屏`；退出后 `body='bplayer-native-danmaku'`、toolbar/infobar 恢复 `display:flex`、`artFull=false`。这版测试实例窗口此前被最小化（`screenX=-32000`），恢复/移动后为 `1264×821`；系统窗口未进入原生全屏。测试完成已关闭实例，无残留进程。

### 3.3 未验证或已知限制

- **未做性能定量验收**：本轮没有在 4K HDR 全屏长时间跑并同时记录 mpv `frame-drop-count` / GPU 引擎占用；只验证了原生层独立渲染路径和功能。若要宣称“彻底解决卡顿”，需要补这组屏幕实际观感 + mpv 丢帧 + GPU 3D 数据。
- **DirectComposition topmost 绑定的外部窗口层级**未做多窗口遮挡矩阵测试；实机验证的是能盖过 mpv 宿主且不遮住 WebView2 UI 操作，其他应用覆盖 Bplayer 时的行为、混合 DPI/多显示器另需验证。
- 原生滚动字体的笔画粗细、描边观感与 Web 版 Artplayer 插件不是逐像素一致；固定弹幕的堆叠位置按原生车道计算，可能有细微差别。
- 未在截图测试的每种组合里逐一做自动化断言：例如仅全屏-暂停同时组合时通过 IPC 恢复，未写成自动回归脚本。生产使用前建议人工过一遍暂停/拖动/倍速/全屏/换片。

## 4. 如何运行

```powershell
cd H:\Project\Bplayer-native
npm run build -- --no-bundle
# 运行新构建（测试时务必先让 mpv 静音，或启动后通过 IPC 设 mute=yes）
& .\src-tauri\target\release\danmuku-video-player.exe
```

调试状态：在 WebView2 CDP 中执行 `window.__bplayerNativeDanmaku()` 可查看 `{checked, available, active, reason, lastSyncKey}`。强制回退：

```powershell
$env:BPLAYER_NATIVE_DANMAKU='0'
& .\src-tauri\target\release\danmuku-video-player.exe
```

## 5. 产物与相关记录

- 接入分支：`mpv-engine`（worktree `H:\Project\Bplayer-native`），提交 `cd55cff` + `ac99e74`（后者为车道稳定性与窗口全屏修复），比 `origin/mpv-engine` ahead 2，尚未推送。原 `feat/native-danmaku-overlay` 已被 `mpv-engine` 包含，可删可不删。**主工作树 `H:\Project\Bplayer` 固定 `main` = `516bcb3`（1.3.6 浏览器内核）**，只放研究报告，不包含本实现。
- 本报告：`H:\Project\Bplayer\research\danmaku-native-overlay-implementation.md`。
- 前期调研：`H:\Project\Bplayer\research\danmaku-native-overlay.md`。
- 临时验证脚本/截图：`H:\tmp\bplayer-native-exp\`（不入库）。
