# 测试口子使用说明（Windows-only）

本仓库给自动化测试留了一套**默认关闭、仅测试环境变量显式开启、可审计、可清理**的测试口子：
CLI 启动器 → 本机回环 HTTP（Bearer 认证）→ Tauri 事件 → 页面内 `window.Bplayer.test` → 真实业务流程；
测试模式专用 Node mock mpv 走 mpv JSON IPC 全链路；另有最小 DOM `data-testid`/aria 供可选 Playwright/CDP 冒烟。

> **安全警告**
> - 测试口子只在 `BPLAYER_TEST_MODE=1` 且同时提供合法 `BPLAYER_TEST_TOKEN` 时启用；
>   缺一项或半配置（`HTTP=1` 却没有绝对路径 discovery）会**整体禁用**（fail-closed），stderr 记 `[testmode] disabled: E_...`。
> - HTTP 只监听 `127.0.0.1:0`，校验 `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>` 且 `Authorization: Bearer <token>` 恒定时间比较；无 CORS 头；单连接单请求；头部 ≤ 8 KB、正文 ≤ 64 KB、超时 15 s、并发 ≤ 16。
> - token 只防同机其他进程/网络的误触，不是强隔离；**勿在共享机/多人会话上运行测试模式**。
> - CDP 调试端口只由测试启动器通过 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 按次选空闲回环端口设置，**不写进 `tauri.conf.json` 或生产启动路径**；CDP 自身无认证，仅测试期短暂开启。
> - 日志只记 `[testctl] <method> <route_template> -> <status>`，不记 token、请求体、媒体路径。
> - 测试模式禁止生产副作用：`updater_check` / `updater_download` / `updater_install` / `updater_open_releases` / `set_autostart` / `reveal_path` / `pick_video` / `pick_folder` 统一返回 `E_TEST_BLOCKED`；启动自动更新检查不排队；不拉起浏览器/安装器/资源管理器/文件对话框。

## 快速开始（PowerShell 7）

```powershell
npm install
cargo build --manifest-path src-tauri/Cargo.toml   # 生成 src-tauri/target/debug/danmuku-video-player.exe
node tests/mock-mpv.mjs          # mock 协议自测
node tests/test-mode-gate.mjs    # 前端门控 + 生产一致性静态门
node tests/test-ids.mjs          # data-testid / aria 静态检查
node tests/test-mode-e2e.mjs     # 13 组回环 HTTP / RPC 端到端
node tests/test-mode-focus.mjs   # 不抢焦点 / hidden 模式 / 光标不动
node tests/playwright-smoke.mjs  # 可选 WebView2 CDP DOM 冒烟（需 playwright-core）
npm run test:regression          # 14 项 Node 回归汇总（含 native-lanes，需要 MSVC）
cargo test --manifest-path src-tauri/Cargo.toml --lib   # Rust 77 条单测（50 原有 + 27 新增）
```

所有启动器测试写隔离临时目录（`%TEMP%\bplayer-e2e-*`），设置 `WEBVIEW2_USER_DATA_FOLDER` 隔离 localStorage/播放历史，
使用 `BPLAYER_NATIVE_DANMAKU=0` 回退 DOM 弹幕便于断言；不触碰用户配置与真实 mpv。

## 环境变量

| 变量 | 规则 |
|---|---|
| `BPLAYER_TEST_MODE` | 仅精确 `"1"` 开启；其他值/缺失 = 完全关闭（生产行为）。 |
| `BPLAYER_TEST_TOKEN` | 启用时必填，匹配 `^[A-Za-z0-9_-]{32,128}$`；缺失/非法 → 整体禁用 `E_TEST_TOKEN`。 |
| `BPLAYER_TEST_HTTP` | 仅 `"1"` 启动回环 HTTP；此时必须提供绝对路径 discovery，否则整体禁用 `E_TEST_DISCOVERY`。 |
| `BPLAYER_TEST_DISCOVERY` | 发现文件绝对路径；HTTP 绑定成功后原子写入 `{"protocol":1,"pid":<u32>,"port":<u16>,"http":true}`（不含 token）；正常退出/`/v1/shutdown` 删除。 |
| `BPLAYER_TEST_HIDDEN` | `"1"`：窗口始终不显示（WebView 仍需就绪）；默认测试模式「显示但不激活」（`SW_SHOWNOACTIVATE`）。 |
| `BPLAYER_TEST_NODE` / `BPLAYER_TEST_MPV_MOCK` | 两者都给且文件存在才启用 mock mpv；任一缺失/不存在 → test-mode 仍启用但 `mock_error=E_TEST_MOCK_MISSING`，`mpv_init` 返回 `E_TEST_MOCK_MISSING`，**绝不回退真实 mpv**。两者都不给时测试模式仍可用真实 mpv（手动调试）。 |
| `BPLAYER_TEST_MOCK_PIDFILE` | 仅 mock 脚本读取，启动即写 `process.pid`，供测试断言 Job Object 回收。 |
| `WEBVIEW2_USER_DATA_FOLDER` | 启动器设置，隔离 WebView2 用户数据（由 helper 设到 runDir/webview2）。 |
| `BPLAYER_NATIVE_DANMAKU=0` | 启动器设置，原生弹幕回退 DOM 弹幕。 |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | 仅 `startTestApp({cdp:true})` 设置 `--remote-debugging-port=<空闲端口> --remote-allow-origins=http://127.0.0.1:<端口>`。 |

测试模式还会：
- 跳过单实例插件（`single_instance_enabled` = `!enabled`），允许并行隔离实例；生产仍注册官方 single-instance 插件。
- `ui_ready` 按 `ready_action` 执行：生产 `Focus`（原 `show()+set_focus()` 不变）；测试默认 `ShowInactive`；hidden 为 `KeepHidden`；800 ms 兜底 show 线程在测试模式不动作。
- 前端只有在 `test_mode_info` 返回 `enabled:true, protocol:1, features` 含 `http-rpc` 时才安装 `window.Bplayer.test` 与 `bplayer://test-rpc` 监听；否则什么都不挂，且启动更新检查照常排队（旧后端 `test_mode_info` invoke 失败也走生产分支）。

## 回环 HTTP 契约（protocol = 1）

所有响应 `Content-Type: application/json`、`Connection: close`、无 CORS。
成功：`{"ok":true,"data":...}`；失败：`{"ok":false,"error":{"code":"E_...","message":"..."}}`（message 经脱敏）。

请求校验顺序：HTTP/1.1 与请求行 → `Host`（否则 403 `E_BAD_HOST`）→ Bearer（否则 401 `E_UNAUTHORIZED`）→
POST 校验 `Transfer-Encoding: chunked`（400 `E_BAD_REQUEST`）、`Content-Type: application/json`（否则 415 `E_UNSUPPORTED_MEDIA_TYPE`）、
`Content-Length` 必填（缺 400）、> 65536 → 413 `E_PAYLOAD_TOO_LARGE` → 路由（未知 404 `E_NOT_FOUND`、已知路径错方法 405 `E_METHOD_NOT_ALLOWED`）→ body/JSON 校验（400 `E_BAD_REQUEST`）。

| 方法 路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /v1/health` | — | `{"ok":true,"data":{"protocol":1,"appVersion":"2.0.1","pid":...,"testMode":true,"http":{"port":...},"uiReady":true,"uiProtocol":1,"mpv":{"generation":1,"alive":true,"mock":true}}}` |
| `GET /v1/state` | — | `{"ok":true,"data":{"protocol":1,"pid":...,"uiReady":...,"uiProtocol":...,"pendingRpc":0,"mpv":{"generation":...,"alive":...,"lastErrorCode":null},"window":{"visible":true,"focused":false,"foreground":false,"fullscreen":false,"hidden":false},"policy":{"blocked":[8 个命令]}}}` |
| `POST /v1/rpc` | `{"cmd":"snapshot","args":{}}` | 成功 `{"ok":true,"data":<结果>}`；命令自身失败仍 HTTP 200：`{"ok":false,"error":{"code":"E_...","message":"..."}}`；仅传输/协议错误非 200 |
| `POST /v1/shutdown` | `{}` | `202 {"ok":true,"data":{"closing":true}}`；随后排空 pending 为 `E_SHUTDOWN`、停 HTTP、删 discovery、`app.exit(0)` |

非 200 错误码：400 `E_BAD_REQUEST`、401 `E_UNAUTHORIZED`、403 `E_BAD_HOST`、404 `E_NOT_FOUND` / `E_UNKNOWN_COMMAND`、405 `E_METHOD_NOT_ALLOWED`、409 `E_UI_NOT_READY`、413 `E_PAYLOAD_TOO_LARGE`、415 `E_UNSUPPORTED_MEDIA_TYPE`、503 `E_BUSY` / `E_UI_GONE` / `E_SHUTDOWN`、504 `E_RPC_TIMEOUT`（后端 12 s）/ `E_TEST_TIMEOUT`（前端 `waitFor` 到期）。
命令业务错误（HTTP 200）：`E_TEST_BLOCKED`、`E_MEDIA_NOT_FOUND`、`E_OPEN_FAILED`、`E_NOT_A_DIRECTORY`、`E_NO_ELEMENT`、`E_TEST_ID_NOT_UNIQUE`、`E_BAD_ARGS`、`E_MPV_UNAVAILABLE`、`E_COMMAND_NOT_ALLOWED`、`E_INTERNAL`。

### RPC `cmd` 清单（`args` 缺省 `{}`，所有响应不含路径/片名/用户名/媒体标题）

| cmd | args | 行为与返回 |
|---|---|---|
| `snapshot` | `{}` | 见下方快照字段。 |
| `waitFor` | `{"path":"playback.paused","equals":true}` 或 `"in":[...]` / `"truthy":true`；`timeoutMs` 100–8000（默认 5000） | 50 ms 轮询快照；命中返回快照；超时 `E_TEST_TIMEOUT`（HTTP 504）。`path` 只允许点分小写标识符 `^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$`。 |
| `openVideo` | `{"path":"<绝对路径>"}` | 走真实 `desktopLoadVideo(path, null)`；返回 `{"mediaId":"m_…","phase":"playing|paused","playlist":{"index":0,"count":1}}`；不存在 `E_MEDIA_NOT_FOUND`；打开失败 `E_OPEN_FAILED`。 |
| `openFolder` | `{"dir":"<绝对路径>"}` | 走真实 `openFolderAndPlay(dir)`；返回 `{"started":true,"playlistCount":2,"mediaId":"m_…"}`；空目录 `{"started":false,"playlistCount":0,"mediaId":null}`；非目录 `E_NOT_A_DIRECTORY`。 |
| `stop` | `{}` | `stopPlayback()` 后的快照（`phase:"stopped"`）。 |
| `click` | `{"testId":"toolbar.settings"}` | 遍历 `[data-testid]` 精确字符串匹配，唯一命中才 `.click()`，返回 `{"clicked":true}`；否则 `E_NO_ELEMENT` / `E_TEST_ID_NOT_UNIQUE`。 |
| `player` | `{"op":"pause|play|seek|setRate|setVolume|setMute|setSid|setAid|setSubDelay|setSubScale|setSubVisible|setSubColor|setSubBorder","value":…}` 或 `addSub` `{"path":"…","select":true}` | 调 `window.DesktopMpv` 对应方法并等 Promise；返回 `{"ok":true}`；参数非法 `E_BAD_ARGS`；未初始化 `E_MPV_UNAVAILABLE`。 |
| `invokeGuarded` | `{"name":"updater_check","args":{}}`；白名单 `updater_check updater_download updater_install updater_open_releases set_autostart reveal_path pick_video pick_folder get_autostart app_version` | 透传 Tauri invoke；错误返回 `E_TEST_BLOCKED` 等；白名单外 `E_COMMAND_NOT_ALLOWED`。 |

### 快照字段（`window.Bplayer.test.snapshot()` / `snapshot` 命令）

```json
{"protocol":1,"ready":true,"phase":"playing|paused|loading|stopped|empty|error",
 "media":{"id":"m_1a2b3c4d5e6f","kind":"video","playlistIndex":0,"playlistCount":1,"hasDanmaku":true,"danmakuCount":12},
 "playback":{"time":1.25,"duration":60,"paused":false,"rate":1,"volume":100,"muted":false,"eof":false},
 "danmaku":{"mode":"native|dom|off","enabled":true,"queued":5,"limit":3},
 "subtitle":{"tracks":2,"selectedId":2,"manual":false,"suppressed":false,"style":{"size":32,"color":"#ffffff","outline":false},"delayMs":0},
 "audio":{"tracks":1,"selectedId":1},"fit":"contain","loop":"list",
 "panels":{"settings":false,"subtitle":false,"audio":false,"playlist":false,"block":false,"density":false,"update":false},
 "update":{"autoCheck":true,"stage":"idle","hasError":false,"skipped":false},
 "resume":{"count":0},"playlist":{"count":1,"index":0}}
```

- `media.id = "m_" + sha256("bplayer-media\0" + 小写、反斜杠转正斜杠路径)[..12]`（Rust `testmode::media_id` 与前端同步 SHA-256 实现一致）。
- 快照/响应**不包含**真实路径、片名、播放列表路径、`__bplayerDiag`、更新 URL、错误原文。
- `phase`：加载中 `loading`、失败 `error`、无片时 `stopped`（主动停止）或 `empty`（从未打开），否则按暂停态 `paused/playing`。
- `playback` 优先取 `DesktopMpv.debug()` 缓存字段，无 mpv 时回落 `art`。

### 页面内 API（仅测试握手后安装）

`window.Bplayer.test = Object.freeze({ version:1, dispatch(cmd,args), snapshot(), waitFor(q), openVideo({path}), openFolder({dir}), stop(), click(testId), player({op,value}), invokeGuarded({name,args}) })`。
`dispatch` 捕获异常统一 `{code:"E_...", message:redactText}`；事件 `bplayer://test-rpc` 由 `enableTestMode` 注册一次，
执行后通过 Tauri 命令 `test_rpc_result` 回传；`test_ui_ready(protocol)` 校验 `protocol==1` 否则 `E_PROTOCOL`；
未知/迟到 id 的 `test_rpc_result` 被忽略（返回 `Ok(())`）。禁用时 `test_ui_ready`/`test_rpc_result` 返回 `E_TEST_DISABLED`，`test_mode_info` 返回 `{"enabled":false,"protocol":1,"features":[],"http":false}`。

## DOM `data-testid` 与最小无障碍

- 静态：`toolbar.open-video` `toolbar.open-folder` `toolbar.playlist` `toolbar.settings` `chip.video` `chip.danmaku` `stage` `placeholder` `resume.continue` `toast.stack` `playlist.panel` `playlist.list` `playlist.close` `settings.mask` `settings.close` `settings.autostart` `settings.version` `settings.update-status` `settings.update-check` `settings.update-install` `settings.update-skip` `update.dialog` `update.now` `update.later` `update.skip` `update.close` `update.error` `subtitle.panel` `subtitle.close` `subtitle.list` `subtitle.count` `subtitle.size` `subtitle.colors` `subtitle.outline` `subtitle.delay` `subtitle.reset` `audio.panel` `audio.close` `audio.list` `block.panel` `block.enabled` `block.dedupe` `block.words` `block.close` `density.panel` `density.range` `density.stat` `density.close` `control.subtitle-entry` `control.audio-entry` `control.block-entry`。
- 动态：`control.fit` `control.stop` `control.next` `control.density-entry` `control.loop`（Artplayer 齿轮菜单 `data-name="loop"` 条目）；轨道项 `track.subtitle.item` / `track.audio.item` 带 `data-track-id`（不唯一，不用于 `click`）；播放列表项 `playlist.item` 带 `data-ep-index`。
- aria：关闭按钮补 `aria-label`（弹幕密度/弹幕屏蔽/音轨/字幕/播放列表/设置；更新弹窗原「稍后提醒」保留）；颜色按钮 `字幕颜色 白色/黄色/青色`；`#toastStack` `aria-live="polite"`；面板 `role="dialog" aria-modal="true" aria-label`。
- 不做 UIA provider / FlaUI：原生宿主窗口与 DComp 覆盖层不是交互控件层，交互全部在 WebView2 DOM。

## mock mpv（`tests/fixtures/mock-mpv.mjs`）

- 协议级假 mpv：按 `proc.rs::mpv_args` 同一套参数启动（忽略渲染/解码参数），解析 `--input-ipc-server=\\.\pipe\<name>` 用 Node 命名管道做服务端，每行一个 JSON。
- 支持命令：`get_property`（未知属性 `{"data":null,"error":"property unavailable"}`）、`set_property`、`observe_property`（初始即回一条 `property-change`）、`loadfile`（`start-file` → `file-loaded`，`duration` 默认 60，可被同目录 `<video>.mock.json` 的 `{"duration":…}` 覆盖；内置 3 轨：audio 1、sub text 2、sub image 3；`pause=false,time-pos=0`）、`seek`、`sub-add`/`audio-add`（追加 `external:true` 轨，`select` 时 `selected:true` 并更新 sid/aid）、`stop`、`quit`（先回 success 再退出 0）。
- 播放且未暂停时每 250 ms 推进 `time-pos += 0.25 * speed`，到 `duration` 置 `eof-reached=true` 并发 `end-file {reason:"eof"}`；只对已 observe 的属性发 `property-change`。
- `BPLAYER_TEST_MOCK_PIDFILE` 存在时启动即写 pid。Job Object 与真实 mpv 同一路径绑定：父进程被强杀后 Node mock 由 `KILL_ON_JOB_CLOSE` 连带终止。
- **边界**：mock 只保证 IPC 协议/状态机；不验证真实解码、字幕渲染、宿主窗口像素、DComp 原生弹幕、GPU 性能。真实播放冒烟仍需真机真 mpv。

## 测试启动器（`tests/helpers/test-app.mjs`）

```js
import { startTestApp } from './helpers/test-app.mjs';
const app = await startTestApp({ hidden: false, cdp: false });
await app.rpc('openVideo', { path: 'D:\\videos\\a.mkv' });
const snap = await app.rpc('snapshot');
await app.shutdown();      // 优雅关停（POST /v1/shutdown），等退出 ≤8 s
await app.cleanup();       // 失败则强杀；等 mock 回收；短重试删除隔离 runDir
```

返回 `{ pid, port, token, runDir, discoveryPath, raw, rpc, health, state, shutdown, killHard, waitExit, mockPid, isAlive, cleanup, stderr, cdpPort }`。
`rpc` 非 2xx 或 `ok:false` 抛 `ApiError(code, status, body)`；`raw` 用 `node:net` 手写请求以支持自定义 `Host`/`Content-Length`/`Transfer-Encoding` 等协议边界测试；`stderr()` 输出前已把 runDir 与用户名替换为占位符。

## 原生弹幕算法、桥与轨迹回归（不启动播放器）

这些测试验证算法、接口契约和指标计算；不启动真实 mpv/DComp，也不能代替肉眼流畅度验收。

| 命令 | 实际覆盖 |
|---|---|
| `npm run test:clock` | `tests/helpers/msvc.mjs` 用 MSVC `/std:c++17 /W4 /O2` 编译纯 `native-clock.cpp`，产物只在系统临时目录 `bplayer-native-native-clock/`，每次先清目录。通过输出 `native clock cases: PASS (181712 checks)`。含 0.5/1/2/3×、抖动/高频/乱序、冻结/缓存补报/暂停 seek/恢复、渐进纠偏、换速、真 seek、断样/重复/停滞/reset；另含 recovery 分类和 100/250/500 ms 退避。 |
| `npm run test:timeline` | 编译 `tests/native-timeline.cpp` + `src-tauri/native/overlay_timeline.cpp`；通过输出 `native timeline cases: PASS (2534 checks)`。含稳定排序、每个唯一文本只测宽一次、越界/空白/NaN/负宽/过宽/模式屏蔽、坐标/车道/固定互斥/防重叠关闭轮转、1000 次乱序只读查询与线性参考一致、重复构建逐字段一致、取消/空队列。 |
| `node tests/native-timeline.mjs --bench` | 合成 65,000 条主密集区 128 条/s、倒序输入、变化文本宽度、复用 `out`；O2 本机 2026-12-24 基线：构建 559.042 ms，1,000,000 次 active 查询共 447.739 ms，accepted 11,016 / noLane 53,984（其余 0），out 容量保持 2048。只是回归参照，不是产品真实密度/性能或硬门槛。 |
| `npm run test:trace` | `native-trace.mjs --selftest`，通过输出 `native trace analyzer: PASS`。合成 165 Hz 均匀通过；12.1/18.2 ms 交替、60 Hz 放在 165 门槛下、帧数不足均 fail；倒退/冻结/巨跳分别被 S2 捕获；暂停行不计速度；显式 `discontinuity` 与 generation/viewport 改变不误判跳入，但去掉 discontinuity 后同一真实跳转必须报 jump；CSV 空坐标、hex HRESULT、布尔解析、21 列 `wait_ms/present_call_ms` 与暂停空字段。另验证 `steadyFromMs/steadyToMs` 只裁分析范围：首尾长停顿全段 fail、窗口内 pass 且 `frames == selectedFrames`、`totalFrames` 保留原值。合成单测不代替真实轨迹。 |
| `npm run test:native` | 从 `src/index.html` 抠真实函数：原生激活整份下发（>±180 s 也包含）且不创建滚窗 timer；屏蔽→去重→密度结果与顺序；多次 tick / 远距 catchUp 不重发；过滤设置与倍速影响同步时长变化重发、清空显式发空数组；原生关闭后 DOM 仍 ±180 s 窗口/`p.load`/150 s timer。另钉颜色/样式/DPR 换算、同步字段去重。 |
| `npm run test:lanes` | 既有纯 C++ `planDanmakuLanes`：入场定道、避碰、固定互斥、轮转。 |
| `npm run test:danmaku` / `npm run test:seek` | 过滤纯函数及跳播；`test:seek` 更新后对原生激活断言不再 nativeWindow/nativeStyle、DOM 窗口/补场保留。 |
| `cargo test --lib` | 当前 81 条纯 Rust 逻辑；`native_danmaku` 8 条含 61,566 条保留/上限/UTF-16 总预算/FFI POD 布局。无需片源或真 mpv；真实呈现不在此测试范围。 |
| `npm run test:regression` | `tests/run-regression.mjs` 顺序运行既有 Node 回归并追加 native-clock/native-timeline/native-trace。纯 C++ 子进程日志常见 `vswhere.exe` 提示但退出 0；以汇总进程退出码为准。 |

### 读取真实帧轨迹

1. 先用干净环境测**前台可见**，再单独测**失焦但可见**：启动前设 `BPLAYER_NATIVE_DANMAKU_TRACE=<仓库外绝对路径>.csv`（按次诊断，不写生产配置；不设则不分配/不写文件）。后台专项要记录 OS 实际前台（`GetForegroundWindow()` 属别的进程，例如我们启动的 Tk 诊断窗）及 Bplayer 仍可见；仅 `document.hasFocus()` 不够，被遮挡/最小化不等价于普通失焦。不要为了采样杀或干扰用户的播放器或其他进程；有其他 GPU 重载/遮挡就标为受干扰。短测即可，数小时长测需用户单独同意。
2. 等窗口初始化/首排布稳定并静置约 18–20 秒，**采集期间不要开 CDP、高频轮询或启停程序**：实测工具本身会制造毫秒级 hitch。鼠标切走后不再操作，正常关闭让 release flush。轨迹是 8192 帧有界环，满后仅保留最新，首条 `frame` 可非 0；先看 `frame,qpc_s` 范围和事件再选窗口，勿把被覆盖的起点当启动。
3. 离线统计：`node tests/native-trace.mjs <csv> --refresh-hz <实测Hz> --min-frames 3000`。退出码 0 仅表示 S1/S2 过，S5 看 JSON `gates.s5`。需要排除启动/结尾/已知重播边界时显式传 `--steady-from-ms <相对首条qpc毫秒> --steady-to-ms <...>`，JSON 的 `steadyWindow.selectedFrames/totalFrames`、`frames==selectedFrames` 保留审计。默认不裁，原始 CSV 不改；窗口外的异常和窗口内结果一起报告，不能拿全段好看或窗口通过相互冒充。`wait_ms` 是等交换链帧槽；`present_call_ms` 只包 Present 调用；`draw_cpu_ms` 只包 BeginDraw 到 EndDraw 后，三者都不是整帧延迟/端到端 GPU 耗时。
4. 轨迹 21 列：`frame,qpc_s,media_ms,generation,active,first_source_index,first_x_px,first_width_px,viewport_w_px,viewport_h_px,first_duration_ms,interval_ms,draw_cpu_ms,present_hr,present_count,present_refresh_count,device_rebuilds,playing,discontinuity,wait_ms,present_call_ms`。`first_*` 是渲染遍历 active 时第一项实际取到布局的滚动弹幕；`active=0` 的透明清屏也记录且 `first_*` 为空；media 用平滑时钟读数，视口用实际 snapshot 几何。失败 Present 仍记录，不删样本。`playing`/`discontinuity` 是简化的整数标记；真实重同步、重播/seek 要与 `media_ms/generation` 一起判读。
5. 分析器 S1：跳过失败 HRESULT/DXGI_STATUS_OCCLUDED，相邻提交间隔>1.5×预期为晚帧，按 round(dt/expected)-1 计漏掉的刷新，累加最长连错；门槛为选中帧数≥`minFrames`、中位间隔误差≤10%、有效 FPS 误差≤5%、晚帧率与漏拍率≤0.5%、最长连错≤1。S2 只看 `playing=1` 且 source/generation/宽高/时长/视口相同的连续段，比较首项滚动位移/媒体期望位移；要求≥95%落在0.8–1.2、比例在0.5–1.5、无倒退/冻结/巨跳、最长连续段≥120帧。S1 是出帧节拍的主判据，S2 通过不能代替 S1。S5：draw CPU P50/P95/P99/max，要求 P95≤3 ms、P99<6.06 ms，不等于 S1。S3 paused/resumes 靠显式暂停标记；正常暂停不持续提交，没有暂停样本就不能宣称真机暂停验收。阈值为本规格工程门槛，不是 PotDanmaku 等价或统计显著性的证明。

**判读注意**：60 Hz 屏用 `--refresh-hz 60`，不能拿 165 的阈值误杀；165 Hz 屏上的 60 Hz 软件节奏会因交替错拍失败。真实刷新率用 DXGI `PresentRefreshCount` 增量/QPC 或可靠工具量测，别从适配器枚举猜。自动循环重播时轨迹会见到 `generation=0,active=0` 的新一轮首帧/透明清空，随后媒体位置回到片头；这类重播边界和主动 seek 必须分列，不能把包含它的整段直接说成稳态。测试或截图若被其他程序遮挡，DXGI 可报 OCCLUDED/降低节奏；透明窗口、全屏视频、CDP/Node 工具都可能改变 GPU/CPU 调度，受干扰轨迹仅作定位证据。**S1/S2/S5 全过只是该构建、该片源、该窗口的指标证据；最终观感和相对 PotDanmaku 的体验仍由用户实机确认。**

**2026-12-24 第二轮实测口径**：最终 release 的原始轨迹 `H:/tmp/bplayer-fix-final/prod-bg.csv`（仓外）共保留 `frame=558..8749`、21 列、全 `present_hr=0x00000000`。后台短合成 smoke（20s 弹幕时长，屏幕显示 165 Hz，活动量最多 32 条），不是高密度真片。`--steady-from-ms 500 --steady-to-ms 20500` 选首个循环内 3300 帧：S1 有效 165.0003 Hz、漏拍 1/3300（0.0303%）、最长连错 1；S2 `longestRunFrames=2683`、倒退/冻结/巨跳 0、absError P95=0.1751%；S5 P50=0.2827 ms、P95=0.4886 ms、P99=0.7113 ms、max=5.6441 ms；三闸过。全段/默认分析 fail：包含自动重播边界（相邻带内容提交约 188.762/180.525ms）以及拍摄截图、CDP 查询期间大量等待抖动；这些不是稳态数据，也没有被隐藏。`--steady-to-ms` 是相对轨迹当前首条的偏移，环满覆盖后再跑要重新核对实际绝对 qpc 时段。
## 平台与已知边界

- 唯一验收平台：Windows 10/11 x64 + WebView2（README 定位）。`autostart.rs` 整模块 `#![cfg(windows)]`、`build.rs` 仅 Windows 编原生层、`bundle.targets = ["nsis"]`；macOS/Linux 当前不支持构建。`testmode.rs`/`testctl.rs` 逻辑本身只依赖 `std`，但焦点/前台窗口（`GetForegroundWindow`/`ShowWindow`）与命名管道 mock 只在 Windows 实现与验证。
- `waitFor` 只支持 `equals` / `in` / `truthy`，不支持 `>=` 等比较运算；E2E 里时间推进用测试端轮询 `snapshot` 完成。
- Playwright 冒烟验证播放列表面板 aria-label 使用 `playlist.panel`（3.5 静态 testid 清单里的名字；原计划 T8 段落写的 `getByTestId('playlist')` 与清单冲突，以静态清单为准）。
- 隐藏窗口下 Chromium 可能节流定时器；默认测试用「显示但不激活」（`SW_SHOWNOACTIVATE`），`BPLAYER_TEST_HIDDEN=1` 为显式可选项。
- 生产配置（`src-tauri/tauri.conf.json`、`src-tauri/capabilities/default.json`、`src/vendor/*`、CSP、`Cargo.toml` 依赖）保持未改：`visible:false`、无调试端口参数、权限仍为 `["core:default"]`、无新增网络框架依赖；`test-mode-gate.mjs` 静态门禁会检查。

## Windows UI Automation / 后台输入回归（2026-12-26）

- **静态护栏**：`npm run test:ids` 除 testid 外还查可访问语义：placeholder 命名/可聚焦、播放列表/设置触发器的 `aria-expanded`+`aria-controls`、播放列表关闭 `inert+aria-hidden`、设置弹窗 `role=dialog aria-modal=true tabindex=-1`、`#settingsLive` live region、两个更新进度条 `role=progressbar aria-label/aria-valuemin/aria-valuemax/aria-valuenow`、设置/更新遮罩 `role=none`、字幕延时 `aria-valuetext`、音轨/字幕项生成原生 `<button aria-pressed>`、以及进度/音量/弹幕滑块叠层和 `role=none` 包装仍在。改这些语义时不要只删断言。
- **独立 UIA / 后台消息验收（临时隔离脚本，不随仓库发布）**：用 `npm run build -- --no-bundle` 产出的 release exe（不是 debug dev server），环境设 `BPLAYER_TEST_MODE=1`、随机 token、`BPLAYER_TEST_NODE=node`、`BPLAYER_TEST_MPV_MOCK=tests/fixtures/mock-mpv.mjs`、`BPLAYER_NATIVE_DANMAKU=0`、独立 `WEBVIEW2_USER_DATA_FOLDER`；窗口用测试模式的 `SW_SHOWNOACTIVATE` 展示。另起独立 .NET `UIAutomationClient` 进程对真实窗口做 `Invoke/Toggle/RangeValue.SetValue/Value.SetValue/ExpandCollapse/Focus`，不改运行中的用户实例、不写真实配置/片源。Win32 后台输入用 `PostMessage(WM_MOUSEMOVE/WM_LBUTTONDOWN/WM_LBUTTONUP/WM_KEYDOWN/WM_KEYUP/WM_CHAR)` 直投 WebView2 的 `Chrome_RenderWidgetHostHWND`，全程不调用 `SendInput`/不抢焦点切前台；CDP 只读 DOM/插件对象/本地隔离存储以核对副作用。注意 `PostMessage` 的 `WM_MOUSEMOVE` 不等于 OS 指针，不能触达 CSS `:hover`；键盘/AT 聚焦用 `:focus-within` 展开音量，鼠标命中测试用直接点原生叠层。
- **2026-12-26 结果（最终 release，exe 12,509,696 字节，SHA-256 `4B46125E68FF405743C78241D9FBF793AC8D7C1D65F0AFDA63795F13C501D6B2`）**：`npm run build -- --no-bundle` 通过；`cargo test --manifest-path src-tauri/Cargo.toml --lib` **82 passed**；`npm run test:regression` **17/17 PASS**。UIA 动作 46 项（设置弹窗/开关持久化/inert/Tab 陷阱/关闭回焦、播放列表打开/项切换、进度 SetValue 真 seek 至 30s 区、暂停/播放切换名称与状态、画面适配、下一集、插件字号/透明度/防重叠/投影、弹幕输入/发送、关闭回焦）全过；扩展 31 项（轨道原生按钮/字幕延时/颜色/描边/音轨切换关闭自动回焦、弹幕密度 RangeValue、屏蔽词 Value.SetValue、齿轮菜单 MenuItem/折叠回焦、测试模式 blocked 自动启动错误与更新检查 live status）全过；`PostMessage` 41 项（设置 Tab/Space/Esc/焦点环、播放列表 Enter/鼠标换集、暂停/播放、进度与音量原生滑块鼠标、弹幕样式叠层点击、插件 Esc/外部点击、屏蔽词输入与关闭回焦、停止按钮）全过。上述是隔离 mock/自动化证据，不是真实 mpv 片源、真实更新网络或人工读屏验收。
