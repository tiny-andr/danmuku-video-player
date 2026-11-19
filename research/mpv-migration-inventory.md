# 桌面仓 WebView 补偿代码盘点 → mpv.exe 迁移删除 / 保留清单

> **性质**：只读盘点。本文件是唯一新增文件（`research/` 目录为新建），未改动任何源码，未执行 `git add` / `commit` / `push`。
> **对象**：`H:\Project\Bplayer`（Tauri 2 + WebView2，Rust 后端 + `src/index.html` 单文件前端，MIT），盘点时在分支 `mpv-engine`、工作区干净。
> **基线**：v1.3.1 —— `package.json:3`、`src-tauri/tauri.conf.json:4`、`src-tauri/Cargo.toml:3` 三处版本号一致。
> **目的**：把"为了绕开 WebView2 / Chromium 限制而写的补偿代码"逐项定位、判定去留，供把播放内核换成 **mpv.exe 子进程 + JSON IPC + `--wid` 子窗口嵌入** 时照单执行。
> **风格对齐**：`H:\Project\android-danmuku-video-player\research\mpv-migration-inventory.md`（手机仓同名文档）。前端要复用的是手机仓的 `bplayer-android/ui/android-native-timeline.js`（822 行假 `<video>` 垫片）与 `android-native-player.js`（232 行接线层）。

---

## 0. 口径与结论标记

### 0.1 行数口径

两个数都给，因为删除是按整行区间走的：

```powershell
(Get-Content <file> | Measure-Object -Line).Lines    # 记为「实测」：不计完全空行
(Get-Content <file>).Count                           # 记为「物理」：删除时按这个算
```

本仓两个数差得比手机仓大（`lib.rs` 855 / 931、`index.html` 3744 / 3962），原因是注释段落里空行多。**文档里"删多少行"一律用物理行**；引用 AGENTS.md 既有数字时按实测行对齐。

### 0.2 限制编号（桌面侧的真实约束）

下文用 `W1..W11` 指代这些"WebView2 做不到、所以要自己补"的东西。每一条在本仓都有对应代码，不是抄手机仓的清单：

| 编号 | 限制（Windows WebView2 / Chromium 侧实测行为） | 本仓对应代码 |
|---|---|---|
| **W1** | `<video>` 没有 DTS / DTS-HD / TrueHD / AC-4 / DRA 解码器；LPCM / AC-3 / E-AC-3 视系统解码器而定，不可靠 | `index.html:2014–2017`（`isDeadCodec`） |
| **W2** | `<video>` 一次只播一条音轨，**无法切轨**，也没有"读容器轨道表"的接口 | `mkv_probe.rs:55`、`index.html:2624–2680` |
| **W3** | 内核选轨规则是"**第一条它能解的**"，不是"默认轨"（双 AAC、默认标在第二条时实测播错） | `index.html:2033–2042`（`pin`） |
| **W4** | 内核不能"从第 x 秒开始只解码一条音轨给我" —— 想边转边播只能自己转 | `audio_stream.rs:516`（`stream_args`） |
| **W5** | MSE 只吃增量 `SourceBuffer`，没有"给个文件路径自己播"的接口 | `index.html:2427–2476` |
| **W6** | Chromium 不认 PGS（蓝光位图字幕），一个字都画不出来 | `pgs_render.rs:262` |
| **W7** | Chromium 只吃 WebVTT 纯文本；Artplayer 内置 `assToVtt` 生成的 VTT 还不合法（`WEBVTT` 后无换行），所以外挂 ASS 也得先在后端洗成 SRT | `subtitle_text.rs:16`、`transcode.rs:665–679` |
| **W8** | WebView 侧拿不到 MKV 内嵌字幕轨的字节 | `mkv_sub.rs:379` |
| **W9** | 页面源 `tauri.localhost` 与素材源 `asset.localhost` 跨域：不声明 `crossOrigin` 时 `createMediaElementSource` 抓到纯静音 | `index.html:1127–1134`、`2229` |
| **W10** | `SourceBuffer` 有配额；`MediaSource` 进 `ended` 后 `remove()` 抛 `InvalidStateError` | `index.html:2332`、`2556` |
| **W11** | `empty_moov` 下 Chromium 把 `duration` 报成 `Infinity`（不是 `NaN`） | `index.html:2461–2463`、`audio_stream.rs:1–24` |

### 0.3 结论标记

- **删除**：整文件 / 整区间随内核替换一起消失，无替代物。
- **改造**：功能要继续，实现从"补偿 WebView"换成"用 mpv 原生能力"，或语义反转。
- **保留**：与解码内核无关，换 mpv 后照旧。
- **搬迁**：代码本身要留，但不能留在原模块里（本仓只有两处：Job Object 与 `hidden_command`，见 §1.1 注 3）。

---

## 1. 要整体删除的模块

### 1.1 A 组：Rust 后端（`src-tauri/src/`）

整组的存在理由只有 **W1 W2 W6 W7 W8**。mpv 自带 libavcodec（全解码器 + 原生切轨）、libass（文本 + 位图字幕），**A1–A5 这 5 个文件全部失去存在依据**，A6/A7 只剩少量代码要搬。

| # | 文件 | 实测 | 物理 | 一句话职责 | 绕开的限制 | 结论 |
|---|---|---|---|---|---|---|
| A1 | `mkv_sub.rs` | 808 | 870 | 纯 std 解析 EBML：`SeekHead`→`Cues`→按 `CueClusterPosition`+`CueRelativePosition` 稀疏 seek 抽内嵌文本字幕成 SRT，含 `strip_markup` / `ass_clean_text` / `fmt_ts` / fail-closed 判定 | W8 W7 | **删除**（870 行全删，含 351 行单测） |
| A2 | `pgs_render.rs` | 739 | 806 | `libpgs` 抽 PGS 显示集 → RLE 解码 → RGBA 合成 → 裁墨迹边 → PNG base64 事件表；`pgs_open/image/close/current` 四命令 + `PGS_GEN` 代际 + 256/128/64 MiB 三道预算 | W6 | **删除**（806 行全删，含 296 行单测） |
| A3 | `mkv_probe.rs` | 434 | 472 | 纯 std 读 EBML `Tracks` / `Info/Duration`，给前端"内核解不了的音轨"判定：`MkvTrack{kind,codec,lang,name,number,default}` | W2 | **删除**（472 行全删；mpv 的 `track-list` 属性直接给 `codec`/`lang`/`title`/`image`/`selected`） |
| A4 | `audio_stream.rs` | 647 | 706 | 流式音轨：`ffmpeg -ss … -f mp4 -movflags +frag_keyframe+empty_moov… -` 写 stdout，`FragmentSplitter` 按 `moof`/`mdat` 切块，`Condvar` 实现 pull 模型；4 个命令 + 8 MB 缓冲上限 + 30 s 等待超时 | W1 W4 W5 W10 W11 | **删除**（706 行全删，含 157 行单测） |
| A5 | `subtitle_text.rs` | 610 | 647 | 外挂字幕纯 Rust → SRT：编码探测链（BOM→无 BOM UTF-16→严格 UTF-8→GBK 936→有损）、`normalize_srt`/`vtt_to_srt`/`ass_to_srt` | W7 | **删除**（647 行全删；mpv `sub-add` 直接吃 srt/ass/vtt/ssa，编码由 `sub-codepage` 处理） |
| A6 | `transcode.rs`（大部分） | 1052 | 1138 | 音轨转码到 `(音轨N).mka`、内嵌字幕 ffmpeg 兜底抽取、`JobSlots` 双任务槽、`JOB_GEN`、Job Object 杀子进程 | W1 W7 | **删除 ≈1048 行**，**但有 2 段必须搬迁**（见下方注 3） |
| A7 | `lib.rs`（部分） | 855 | 931 | 命令注册 + 文件系统 | — | **删除 ≈80 行**（清单见 §2.1） |
| A8 | `blocking.rs` | 41 | 44 | `spawn_blocking` 薄壳 | 与解码无关 | **保留**（换 mpv 后新增任何命令更需要它） |
| A9 | `open_file.rs` | 181 | 201 | argv 解析 / `PendingOpen` / `bplayer://open-file` | 与解码无关 | **保留**（见 §3.3、§3.4） |
| A10 | `autostart.rs` | 71 | 80 | 注册表 `Run` 项 | 与解码无关 | **保留** |
| A11 | `main.rs` | 4 | 5 | `danmuku_video_player_lib::run()` | — | **保留** |

**注 1**：A1–A5 的 5 个整文件合计 **3,501 物理行**，其中 **1,029 行是单测**（`mkv_sub` 351 / `pgs_render` 296 / `subtitle_text` 231 / `mkv_probe` 151 —— 见各文件 `#[cfg(test)]` 起始行：`mkv_sub.rs:520`、`pgs_render.rs:511`、`subtitle_text.rs:417`、`mkv_probe.rs:322`）。加上 A4/A6 的单测（157 + 219 = 376），A 组共 **1,405 行测试**随被测算代码一起消失，**不产生替代测试**：mpv 侧的等价保证在 mpv 自己身上。

**注 2**：`transcode.rs` 里可删的具体区间 —— 子进程参数 `ffmpeg_header`/`ffmpeg_audio_args`/`ffmpeg_sub_args`（309–372）、`spawn_ffmpeg`/`pump_progress`/`drain_stderr`/`last_err_line`（373–444）、`JobSpec`/`spawn_job`（445–581）、7 条命令体（586–896）、全部单测（920–1138）。`mka_cache_path`/`srt_cache_path`/`tmp_path`（239–277）随音轨链一起死。

**注 3 —— 不要一起删的两段（唯一需要"搬迁"的代码）**：

| 区间 | 内容 | 为什么必须留 |
|---|---|---|
| `transcode.rs:26–31` | `hidden_command()`（Windows `CREATE_NO_WINDOW`） | `mpv.exe` 是控制台子系统程序，从 GUI 进程拉起不加这个标志会闪黑框（本仓已因为同一个原因在 1.3.0 踩过） |
| `transcode.rs:36–84` | `job::assign()` + `JOB` 单例（`KILL_ON_JOB_CLOSE`） | **mpv 子进程比 ffmpeg 更需要它**：宿主被任务管理器强杀时，mpv 会继续占着音频设备与文件句柄，表现为"播放器关了还有声音" |

建议落到新模块 `src-tauri/src/proc.rs`（约 70 行），`transcode.rs` 剩余部分整体删除。附带要留的还有 `CACHE_TAG`（`transcode.rs:103`）与 `is_cache_name()`（`transcode.rs:262–276`）：老用户磁盘上还留着 `xxx (AAC).mkv` / `xxx (音轨1).mka`，`scan_folder`（`lib.rs:378`）与 `scan_subtitles`（`lib.rs:127`）靠它们把这些旧产物挡在播放列表和字幕菜单外。**这两个函数建议搬到 `lib.rs` 或新的 `sidecar.rs`**。

### 1.2 B 组：外部依赖、打包资源、vendor 插件、配置

| # | 位置 | 行数 / 体量 | 现在为什么在 | 结论 |
|---|---|---|---|---|
| B1 | `src-tauri/Cargo.toml:20–21`（`libpgs = "0.6"`、`png = "0.17"`） | 2 行 | 只服务 A2 | **删除** |
| B2 | `src-tauri/resources/ffmpeg.exe` | 3,474,944 B（3.31 MiB，`git ls-files` 确认为入库文件） | 只服务 A4/A6 的音轨转码与字幕兜底 | **删除**（mpv 自带 libavformat/libavcodec，不需要外挂 ffmpeg） |
| B3 | `src-tauri/tauri.conf.json:45–47`（`bundle.resources` 把 `resources/ffmpeg.exe` 映射到安装目录根） | 3 行 | 同上 | **删除** |
| B4 | `tauri.conf.json:27–29`（CSP `img-src`/`media-src` 的 `http://asset.localhost`、`connect-src` 的 `blob:`） | 3 行 | `asset` 协议喂 `<video>`、MSE blob | **可删但非必须**：视频改由 mpv 直接读盘后，`asset.localhost` 与 `blob:` 在本仓没有消费者；先留着也不会坏，**但 `style-src 'unsafe-inline'`（26）与 `dangerousDisableAssetCspModification:["style-src"]`（35）绝不能删** —— Artplayer 运行时创建的 `<style>` 全靠它，删了界面样式整块失效 |
| B5 | `tauri.conf.json:36–39`（`assetProtocol.enable` + `scope:["**"]`） | 4 行 | 同上 | **可删**（同上，非必须） |
| B6 | `src/vendor/artplayer-plugin-audio-track.js` | 7 行（1.5 KB） | `audio-track` 插件：独立 `<audio>` 元素跟随 `art.currentTime`，同步外挂 mka；监听 `play/pause/seek/video:timeupdate/video:ratechange/video:volumechange/video:waiting/video:playing` 八路事件 | **删除**（文件 + `index.html:583` 的 `<script>` + `index.html:672` 的 `var audioTrack` + `1137–1138` 的接线） |
| B7 | `src/vendor/artplayer.js`（v5.3.0）/ `artplayer-plugin-danmuku.js`（v5.2.0，Bplayer 本地补丁 3 处） | 8 / 14 行（minified） | 播放器与弹幕 | **保留**。注意弹幕插件第 2 行的 "Bplayer seek patch"（`$loopId` 代数守卫 + 发射时代际校验）是**针对 `<video>` seek 语义**写的，垫片化后要重验（见 §4 第 12 条） |
| B8 | `src/vendor/artplayer-plugin-danmuku.orig.js` | 8 行 | 补丁前原版留档 | **保留**（对照用） |
| B9 | `tests/audio-plan.mjs` | 121 行；`package.json:9` 的 `test:audio` 脚本 | 从 `index.html` 里抠 `codecName`/`isDeadCodec`/`classifyAudio`/`audioPlan`/`needsAudioEntry` 五个纯函数跑断言 | **删除**（被测函数整体消失；`package.json` 的 `test:audio` 一并删） |
| B10 | `windows-sys` 的 feature 集（`Cargo.toml:26`） | 1 行 | `Win32_System_JobObjects`（Job Object）、`Win32_System_Registry`（自启动）、`Win32_Globalization`（GBK 解码 936） | **改造**：`Win32_Globalization` 只被 A5 的 `cp936_decode`（`subtitle_text.rs:178`）用，随 A5 删；`JobObjects` 与 `Registry` 保留；迁移还要**新增** `Win32_UI_WindowsAndMessaging`（子窗口 `CreateWindowExW`/`SetWindowPos`）与 `Win32_Foundation`（已有） |

### 1.3 C 组：前端代码段（`src/index.html`，函数名 + 行号区间）

按"整块消失且不留替代"排序，行数为区间内物理行数。

| # | 区块 | 行号区间 | 行数 | 一句话职责 | 绕开的限制 | 结论 |
|---|---|---|---|---|---|---|
| C1 | 流式音轨（MSE） | **2290–2602** | 313 | `USE_STREAM_AUDIO`/`streamAudio` 状态、`STREAM_*` 常量（2295–2306）、`streamAheadFull`/`streamPlayhead`（2310–2320）、`trimStreamBuffer`（2329–2346）、`stopStreamAudio`（2349–2367）、`streamAudioFailed`（2369–2375）、`streamBufferedAt`（2378–2386）、`hookStreamSeek`（2388–2403）、`streamAudioSeek`（2406–2414）、`startStreamAudio`（2417–2483）、`window.__bplayerStream` 调试探针（2486–2507）、`pullStreamChunk`（2508–2541）、`appendStreamChunk`（2543–2559）、`evictStreamBuffer`（2561–2569）、`onStreamUpdateEnd`（2571–2591）、`maybePull`（2593–2602） | W1 W4 W5 W10 W11 | **删除** |
| C2 | WebAudio 音频隔离 | **2210–2247** | 38 | `audioSplitter` + `isolateVideoAudio()`（`createMediaElementSource(art.video)` 2229、`gain=0`）+ `releaseVideoAudio()` | W9 | **删除**（mpv 只有一路音频输出，不存在"内核音轨 + 外挂音轨"双声） |
| C3 | 外挂音轨挂载 / 卸载 | **2249–2288** | 40 | `engageExternalAudio()`（挂 mka 到 `audioTrack.audio`）、`resetExternalAudio()` | W1 W2 | **删除** |
| C4 | 音轨编码决策（纯函数） | **2013–2077** | 65 | `isDeadCodec()`、`classifyAudio()`（含 `pin`）、`audioPlan()`、`needsAudioEntry()` | W1 W2 W3 | **删除**。`needsAudioEntry` 的语义由 `track-list.length > 1` 取代（一行） |
| C5 | 音轨自动接管 | **2145–2208** | 64 | `ensureAudioTrack()`：隔离原轨 → 算 mka 路径 → 命中缓存直接挂 → 否则转码 / 流式；含 `copyAudio` 分流与三套提示文案 | W1 W2 W3 | **删除** |
| C6 | 整片 AAC 缓存路径 | **2604–2621** | 18 | `fullAacPath()` / `switchToAudioCache()`（换源到 `xxx (AAC).mkv`，用 `art.once('video:canplay')` 补进度） | W1 | **删除** |
| C7 | PGS 位图字幕覆盖层 | **2981–3178** | 198 | 7 个状态变量（2984–2991）、`pgsHost`（2993）、`ensurePgsLayer`（2998）、`videoContentBox`（3019）、`refreshPgsLayout`（3028）、`layoutPgsImg`（3034）、`pgsEventAt`（3046）、`pgsTrimCache`（3061）、`pgsPump`（3069）、`attachPgsEvents`（3091）、`mountPgsSubtitle`（3115）、`unmountPgs`（3168） | W6 | **删除**（libass 直接渲染 PGS） |
| C8 | 文本字幕 blob 管线 | **2865–2956** | 92 | `lastSubBlobUrl`/`switchingSubBlobUrl`/`dropStaleSubBlob`（2869–2878）、`mountSubtitleText`（2883，`URL.createObjectURL` + `art.subtitle.switch`）、`mountSubtitleUrl`（2931） | W7 W8 | **删除**（改 `sub-add`；mpv 自己读文件，不需要 blob，也不需要 `fetch(blobUrl)`） |
| C9 | 字幕延时在文本层位移 | **1516–1542** | 27 | `shiftSrtTimes()`：正则改 `HH:MM:SS,mmm --> …` 两处时间戳后重建 blob | W7 | **删除**（改 `sub-delay`，单位秒） |
| C10 | 字幕排布几何 | **1495–1507** + **1549–1580** | 13 + 32 | `videoPictureBox()` 反算可见画面框；`subtitleLayout()` 算 `left/width/bottom/maxHeight` | — | **删除**（字幕由 libass 按 `sub-pos` 画在画面里）。⚠️ 若决定保留"运行时拖入纯文本字幕走 Web 层"（手机仓是这么做的），这两个函数要留 —— 本仓拖入的是**文件路径**，`sub-add` 够用，建议删干净 |
| C11 | 字幕自动挂载优先级 | **3199–3225** | 27 | 外挂 > 内嵌 default > 唯一内嵌文本轨 > 位图兜底 > 静默 | W7 W8 | **删除**（`sub-auto=fuzzy` + `sid=auto` 接管；换片要显式复位 `sid=auto`，见 §4 第 16 条） |
| C12 | 字幕编码探测 | **2682–2696** | 15 | `subSrtPath()`（旧缓存命名）、`detectEncoding()`（`read_bytes` + `TextDecoder` 探 UTF-8/GBK） | W7 | **删除**（mpv `sub-codepage`/自动探测） |
| C13 | 进度胶囊 + 任务双记账位 | **3323–3360** | 38 | `PILL_KIND_TEXT`/`pillText`/`updatePill`/`hidePill`/`hideAllPills`/`syncPill`/`clearAudioJob`/`clearSubJob` + `pillStackEl` 点击取消 | W1 | **删除**（含 DOM `#pillStack`/`#pillAudio`/`#pillSub` = 576–579、`pillEls` = 595） |
| C14 | 后端转码事件四路监听 | **3853–3922** | 70 | `transcode://progress` / `done` / `error` / `cancelled` 的归属校验与挂载 | W1 W7 | **删除** |
| C15 | 音轨任务状态变量 | **1965–1982**（部分） | ≈14 | `audioJob`、`subJob`、`externalOrdinal`、`probeTracks`、`probeDurationUs`、`probeFailed`、`fullCacheActive` | W1 W2 | **删除**（`currentVideoPath`/`videoLoadSeq`/`dropSeq`/`playlistSeq` 保留） |
| C16 | 设置页缓存定位 | **3614–3650** | 37 | `fillSidecarPath()`（`sidecar_cache_files` + 正则筛 `.mka`/`.srt`）、`openSidecarPath()`（`reveal_path`）+ 两个按钮绑定 | W1 | **删除**（迁移后没有缓存产物；`#whereAudio`/`#openAudioDir`/`#whereSub`/`#openSubDir` DOM 一并删，见 555–559、565–569） |
| C17 | 调试面 PGS 段 | **3560–3573** | 14 | `window.__BplayerDesktop.pgs` 的索引/命中/缓存快照 | W6 | **删除** |
| C18 | `window.__bplayerStream` | **2486–2507** | 22 | 流式状态观测窗（已计入 C1） | W4 | **删除**；对应的 `tmp/` 探针脚本与 AGENTS.md 验收步骤要同步改（见 §6） |
| C19 | 音轨插件接线 | **672**、**1137–1138** | 1 + 2 | `var audioTrack`、`artplayerPluginAudioTrack({url:''})(art)` | W2 | **删除** |
| C20 | CORS 声明（为 WebAudio） | **1127–1134** | 8 | `vEl.crossOrigin = 'anonymous'`（必须在首次设 `src` 前） | W9 | **删除**（垫片元素不加载媒体，不存在跨源污染） |
| C21 | 逐条 ffmpeg / 旧缓存清理调用 | **3487**（`clean_sidecar_tmp`）、**3502**（`handleAudioCodecs`）、**3504**（`buildSubtitleMenu` 的非 MKV 分支） | 3 | 换片流程里的补偿调用 | W1 W7 | **删除 / 改造**（`handleAudioCodecs`→`refreshTracks`） |
| C22 | `commitSubDelay()` | **3706–3710** | 5 | 松手重建字幕轨（`mountSubtitleText(..., {keepSource, noName})`） | W7 | **删除**（改 `sub-delay`） |

**前端 C 组可删合计 ≈1,130 行**（不重复计 C1 内的 C18）。

### 1.4 D 组：随之失效的验证资产

| # | 位置 | 结论 |
|---|---|---|
| D1 | `tests/audio-plan.mjs`（121 行）+ `package.json:9` 的 `"test:audio"` | **删除** |
| D2 | `cargo test --lib` 的 83 条里，A 组携带的单测区间共 **1,405 行**（`mkv_sub` 351 / `pgs_render` 296 / `subtitle_text` 231 / `transcode` 219 / `audio_stream` 157 / `mkv_probe` 151，见各文件 `#[cfg(test)]` 起始行 520 / 511 / 417 / 920 / 550 / 322） | **删除**；保留项见 §2.1 末尾 |
| D3 | AGENTS.md §4「cargo test --lib 里有两条不需要任何片源的端到端测试」整段（374–376）、`SPARSE_TEST_SRC` 真机入口（380–384） | **改**（见 §6） |

---

## 2. 要保留但必须改的

### 2.1 `lib.rs` 命令矩阵（`generate_handler!` 全 30 条，`lib.rs:543–574`）

| # | 命令 | 注册行 | 定义 | 结论 | 说明 |
|---|---|---|---|---|---|
| 1 | `app_version` | 544 | `lib.rs:512–515` | **保留** | 设置页版本行（`index.html:3929`） |
| 2 | `take_open_file` | 545 | `open_file.rs:34–37` | **保留** | §3.3 |
| 3 | `fs_stat` | 546 | `lib.rs:60–76` | **保留** | 仍是"文件/目录/不存在"三态判定的唯一入口（`index.html:3450`、`3784`） |
| 4 | `pair_danmaku` | 547 | `lib.rs:221–265` | **保留** | 弹幕配对与解码内核无关 |
| 5 | `scan_folder` | 548 | `lib.rs:282–404` | **保留**（保留 `is_cache_name` 过滤，`lib.rs:378`） | 老用户的 `(AAC).mkv` 仍要挡在列表外 |
| 6 | `scan_subtitles` | 551 | `lib.rs:94–139` | **保留** | 外挂字幕候选仍要列给字幕菜单（外挂走 `sub-add`） |
| 7 | `read_text` | 549 | `lib.rs:406–414` | **保留** | 弹幕/文本整读，`read_capped` 64 MB 上限不能丢 |
| 8 | `read_bytes` | 550 | `lib.rs:193–202` | **删除** | 唯一消费者是 C12 `detectEncoding`（`index.html:2689`）；连带删 `b64_encode`（`lib.rs:204–218`） |
| 9 | `probe_mkv_tracks` | 552 | `lib.rs:416–422` | **删 → 改** | 换成 `mpv_tracks()`（读 mpv `track-list`）。**签名要变**：mpv 的 `codec` 是 ffmpeg 名（`dts`/`truehd`/`hdmv_pgs_subtitle`/`subrip`/`ass`），不是 `A_DTS`/`S_HDMV/PGS` → `codecName()`（`index.html:1997–2011`）要重写 |
| 10–13 | `audio_stream_start/read/stop/state` | 553–556 | `audio_stream.rs:97–130` | **删除** | — |
| 14 | `transcode_target` | 557 | `transcode.rs:586–589` | **删除** | — |
| 15 | `transcode_audio_start` | 558 | `transcode.rs:595–641` | **删除** | — |
| 16 | `extract_subtitle_text` | 559 | `transcode.rs:719–756` | **删除** | 内嵌文本字幕改 `sid` |
| 17 | `subtitle_to_srt_text` | 560 | `transcode.rs:665–679` | **删除** | 外挂改 `sub-add` |
| 18 | `transcode_audio_cancel` | 561 | `transcode.rs:843–850` | **删除** | — |
| 19 | `transcode_cancel_all` | 562 | `transcode.rs:852–864` | **删除** | 换片 / 停止 / 点胶囊三处前端调用（`index.html:3354`、`3386`、`3476`）+ 关窗后端调用（`lib.rs:608`），全删 |
| 20 | `clean_sidecar_tmp` | 563 | `transcode.rs:891–906` | **删除**（可选保留做旧产物清理） | 调用点 `index.html:3487` |
| 21–22 | `get_autostart` / `set_autostart` | 564–565 | `autostart.rs:72–79` | **保留** | — |
| 23–26 | `pgs_open/image/close/current` | 566–569 | `pgs_render.rs:444–494` | **删除** | — |
| 27–28 | `pick_video` / `pick_folder` | 570–571 | `lib.rs:426–441` | **保留** | rfd 模态必须在主线程，不要套 `blocking()` |
| 29 | `reveal_path` | 572 | `lib.rs:449–474` | **保留** | 删 C16 后暂时无消费者；保留成本 1 行命令注册，留着给"打开所在目录"用 |
| 30 | `sidecar_cache_files` | 573 | `lib.rs:478–508` | **删除**（或改造为只列旧版缓存） | 唯一调用点是 C16；配套单测 `lib.rs:885–907`（23 行）一并删 |

**合计**：删 17 条（`read_bytes`、`audio_stream_*` 4 条、`transcode_*` 7 条、`pgs_*` 4 条、`sidecar_cache_files`）、改 1 条（`probe_mkv_tracks` → `mpv_tracks`）、原样保留 12 条。

**`lib.rs` 其它必改点**：

| 位置 | 现状 | 改法 |
|---|---|---|
| `lib.rs:12–20` | 9 个 `mod` | 删 5 个（`audio_stream`/`mkv_probe`/`mkv_sub`/`pgs_render`/`subtitle_text`），`transcode` 缩成 `proc`（见 §1.1 注 3），新增 `mpv` |
| `lib.rs:575–577` | `.manage(StreamState)` / `.manage(JobState)` / `.manage(PgsState)` | 全删；换 `.manage(MpvState)` |
| `lib.rs:588–594` | `setup` 里解析随包 `ffmpeg.exe` 写进 `transcode::BUNDLED_FFMPEG` | 删；改为 `setup` 里拉起 mpv 子进程 + 建 IPC |
| `lib.rs:604–611` | `on_window_event(Destroyed)` → `cancel_all()` + `audio_stream::shutdown()` | **语义保留、实现换成** `mpv::shutdown()`（还要 kill 子窗口） |
| `lib.rs:521–528`（单实例注释） | 理由写成"两个实例各起一个 ffmpeg 写同一个 `.tmp.mka`" | **必须改写**：迁移后理由变成"两个实例各自 spawn 一个 mpv、抢同一个音频设备/子窗口" |

**保留不动**：`read_capped` + `MAX_READ_BYTES`（`lib.rs:146–190`，弹幕/文本 OOM 防线）、`VIDEO_EXTS`/`is_video`/`base_name`（`lib.rs:22–40`，扩展名唯一真相）、`natural_cmp` 自然排序（`lib.rs:299–362`，10 集连播的顺序全靠它）、`lib.rs:616–931` 里除 `sidecar_cache_files` 之外的 12 条单测。

### 2.2 前端直接依赖真 `<video>` / `art.*` 的逐条清单（垫片移植最容易漏的地方）

这是本次迁移的**核心风险区**。手机仓的垫片（`android-native-timeline.js`）覆盖的是"时间轴属性 + 媒体事件"，但本仓前端对这些接口的用法比手机仓多且散，下面按"读属性 / 写属性 / 听事件 / 选 DOM"分类，每条给行号。

#### A. 读属性（值来自真解码器）

| # | 用法 | 位置 | 现在为什么读它 | 垫片判定 |
|---|---|---|---|---|
| A1 | `v.duration` | `index.html:940–941`、`951`、`3267`、`3276`、`3316–3318`、`3371` | 信息栏时长、续播记录合法性、续播条、停止时落盘 | **已覆盖**（provider `duration`）；但 mpv 在 `loadfile` 完成前给 `0`/`null`，垫片只在 `duration>0` 时发 `loadedmetadata`（`android-native-timeline.js:355–363`），够用 |
| A2 | `v.currentTime` | `index.html:951`、`3248`、`3267`、`3301`、`3371` | 当前进度、续播、停止落盘 | **已覆盖** |
| A3 | `art.currentTime`（Artplayer 代理到 `$video.currentTime`） | `2174`、`2409`、`2613`、`3071`、`3568` | 起流位置、seek 判定、`__BplayerDesktop.pgs` | **已覆盖**（`currentTimeMix` 读写 `$video.currentTime`） |
| A4 | `v.videoWidth` / `v.videoHeight` | `index.html:943`、`1789`、`3023` | 信息栏分辨率、字幕层几何、PGS 位图缩放 | **需新增 provider**：mpv 的 `width`/`height` 属性（VO 配置完才有值；手机仓在 `android-native-player.js:69–88` 专门补发了 `width>0` 那一次 `loadedmetadata`+`canplay`） |
| A5 | `v.readyState` | `index.html:1167` | 防止错过 `loadedmetadata` | **已覆盖**（本地镜像 `readyState`） |
| A6 | `s.sb.buffered` / `s.ms.readyState` | `index.html:2333`、`2381`、`2491`、`2524`、`2571–2586` | MSE 配额回收与前瞻判断 | **已覆盖但无意义**（消费方 C1 整块删）；垫片给的是伪造区间（`android-native-timeline.js:341–347`） |
| A7 | `audioTrack.audio.currentTime/duration/volume/muted/readyState` | `index.html:2315`、`2497–2505`、`2583`、`2676` | 外挂音轨跟随 | **随 C2/C3 删** |
| A8 | `a.webkitAudioDecodedByteCount` | `index.html:2500` | 诊断"内核到底有没有出声" | **随 C1 删** |
| A9 | `v.duration` 为 `Infinity` 的处理 | `index.html:940`、`951`、`2498` | MSE `empty_moov` 下 Chromium 报 `Infinity` | **无解但不需要**：mpv 给确切时长；垫片本身要容忍 `Infinity`（`android-native-timeline.js:40`、`217`、`345`） |

#### B. 写属性（改变解码器行为）

| # | 用法 | 位置 | 现在为什么写它 | 垫片判定 |
|---|---|---|---|---|
| B1 | `v.style.objectFit = appSettings.fit` | `index.html:1591`（`applyFitMode`） | 三档画面适配（`contain`/`cover`/`fill`） | **无解**：视频不是 DOM 元素，`object-fit` 对 mpv 窗口无效。必须改成 mpv 选项（`keepaspect` / `panscan` / 拉伸），并由接线层重排子窗口矩形 —— **这是改造成本最高的一条** |
| B2 | `vEl.crossOrigin = 'anonymous'` | `index.html:1134` | W9，为 `createMediaElementSource` 抓音轨 | **无意义**，删除 |
| B3 | `art.url = url`（三处） | `index.html:1135`、`1192`、`2614` | 换源 | **已覆盖**：垫片 `src` setter 调 `provider.load(src)`（`android-native-timeline.js:602–624`，且**故意不真加载**）。但前端传的是 `mediaUrl(path)`（`asset://…`），**必须改成原始 Windows 路径**（`index.html:3493` 的 `setVideoFromUrl(mediaUrl(path), …)`） |
| B4 | `media.removeAttribute('src'); media.load()` | `index.html:3430`（视频）、`2282`/`2363`（外挂 `audioTrack.audio`，随 C2/C3 删） | 卸媒体、释放文件句柄（29 GB 片子会占句柄） | **需新增**：垫片的 `load()` 只发 `loadstart`，不会真停 mpv。必须由接线层 `stop()` → mpv `stop` + 清最后画面（`android-native-player.js:183–188` 就是这么做的） |
| B5 | `v.volume`（由 Artplayer 的 `option.volume` 写入） | `index.html:1113`（`volume: isMobile ? 1 : 0.5`） | 初始音量 | **已覆盖**：垫片 `volume` setter 走 provider（需 *100 映射到 mpv `volume`，手机仓 `android-native-player.js:37–40`） |
| B6 | `$video.playbackRate`（Artplayer 倍速控件内部写） | `index.html:1118`（`playbackRate: true`） | 倍速 | **已覆盖**（`playbackRate` 定义 + `ratechange`） |
| B7 | `v.play()` / `art.pause()` 的 Promise 语义 | `index.html:1208`、`3320`、`3394` | 自动起播 / 续播后起播 / 停止 | **已覆盖**（`play` 返回 `Promise.resolve()`，`pause` 静默） |
| B8 | `art.video.load()` 触发 `video:canplay` 后补进度 | `index.html:2615–2618` | 换到 AAC 缓存后保进度 | **随 C6 删**；同类需求换片保进度要改用 `loadfile` 的 `start` 参数 |

#### C. 听事件（只有真 `<video>` 才发）

| # | 事件 / 监听 | 位置 | 现在为什么听它 | 垫片判定 |
|---|---|---|---|---|
| C1 | `loadedmetadata` | `index.html:1154`（`art.on('video:loadedmetadata')`）、`1164`、`3097`、`3100`、`3287` | 真实画面尺寸、续播判定、PGS 首次布局 | **已覆盖** |
| C2 | `durationchange` | `index.html:1165` | 补齐信息栏时长 | **已覆盖** |
| C3 | `timeupdate` | `index.html:1166`、`3095`、`3291` | 进度显示、弹幕推进、续播 5 s 节流落盘 | **已覆盖**（4 Hz 发射；**注意暂停态不发**，手机仓靠 `emitTimeupdate()` 手补，见 §4 第 9 条） |
| C4 | `seeking` | `index.html:1171`（`scheduleDanmakuFlush`）、`3096`、`2392`/`2401`（`art.video:seeking`） | 拖进度条后清弹幕队列 / 流式音轨重建 | **已覆盖**（垫片 `currentTime` setter 发 `seeking`，`android-native-timeline.js:466–483`）。但 `art.on('seek')`（`2402`）在垫片下**只在 Artplayer 自己的 seek 流程里发**，与 `video:seeking` 不是同一路（AGENTS.md:413 已有记录） |
| C5 | `seeked` | `index.html:3298` | 落盘续播 + 撤续播条 | **已覆盖** |
| C6 | `ended` | `index.html:1160`（`art.on('video:ended')` → `__BplayerNext` 自动下一集）、`3303` | 自动连播 + 删续播记录 | **已覆盖**（接线层在 mpv `end-file` reason=EOF 时 `shim.emit('ended')`，`android-native-player.js:112–119`） |
| C7 | `play` | `index.html:3098` | PGS 首帧 | **随 C7 删** |
| C8 | `error` | `index.html:1168–1170` | "浏览器可能不支持该编码"提示 | **需新增**：垫片的 `error` 恒 `null`，要靠 mpv `end-file` reason=error / `mpv://error` 事件驱动 `shim.fail()` |
| C9 | `video:canplay` | `index.html:2615` | 换源后补进度 | **已覆盖**（只在第一次 `duration>0` 时发一次） |
| C10 | `art.on('resize')` | `index.html:1155` | 重排字幕层 | **已覆盖**（Artplayer 自己按 `videoWidth/Height` 算，垫片供值） |
| C11 | `video:waiting`（缓冲 UI） | 前端无直接消费；Artplayer 内部有 | 转圈 | **需新增**：mpv `paused-for-cache` → `shim.emit('waiting'/'playing')`。不做也不会崩，只是卡顿时没有视觉反馈 |
| C12 | `art.playing` | `index.html:2268` | 起播外挂音轨 | **随 C3 删** |

#### D. DOM 选择与其它隐性依赖

| # | 依赖 | 位置 | 风险 | 处置 |
|---|---|---|---|---|
| D1 | `document.querySelector('#player video')` | `index.html:938`、`949`、`1162` | 垫片元素是否真的被插进 `#player` 内 | **需验证**：用 `option.proxy` 时 Artplayer 会把返回元素插入 container（手机仓走这条路）；若用 `attachToArt` 则元素已在 DOM。**结论：优先 `proxy`**，并保留 `1162` 的写法做兜底 |
| D2 | `#player` 的 `display` 切换代表"空态/播放态" | `index.html:1188`、`3435` | mpv 子窗口不会跟着 `display:none` 消失 | **需新增**：接线层在 `stopPlayback` 时同步 `<video>` 隐藏 → 子窗口 `ShowWindow(SW_HIDE)` |
| D3 | `mediaUrl(p) = T.core.convertFileSrc(p)` | `index.html:1896` | 唯一把路径变 URL 的地方 | **改造**：视频/字幕/音轨一律传原始路径给 mpv；`asset` 协议在本仓退役 |
| D4 | `art.subtitle.*`（Artplayer 字幕层） | `index.html:1767`、`1796`、`2910`、`2942`、`2946`、`3123`、`3151`、`3195`、`3471` | 与 libass **二选一**，同时开着就是双份字幕 | **必须拍板**：全交 mpv（删这些行，`sub-font-size`/`sub-color`/`sub-border-size`/`sub-pos`/`sub-delay` 接设置面板） |
| D5 | `art.template.$controlsLeft/$controlsRight` | `index.html:1623`、`1653`、`1852` | 自定义按钮插槽 | **保留**（与解码无关） |
| D6 | `art.template.$player/$container` | `index.html:1782`、`2995` | 容器几何 | 保留；但 PGS 层删除后只剩字幕层用（也删） |

### 2.3 必须新增的东西（删除的镜像面）

| # | 新增项 | 规模（估） | 依据 |
|---|---|---|---|
| N1 | `src-tauri/src/mpv.rs`：spawn `mpv.exe --wid=<HWND> --no-terminal --input-ipc-server=\\.\pipe\<name> --idle=yes`、命名管道 JSON 收发（一行一个 JSON 对象）、`command`/`get_property`/`set_property`/`observe_property` 薄封装、进程退出兜底 | ≈450 行 | 本仓没有任何 IPC 代码（`grep` 无 `pipe`/`json` 通信）；`transcode.rs` 只有"起进程读 stdout"的先例 |
| N2 | 子窗口宿主：`CreateWindowExW` 建 child HWND（父 = `window.hwnd()`）、`SetWindowPos` 跟随容器 rect、DPI 换算、`ShowWindow` 显隐 | ≈200 行 | 手机仓对应物是 `MPVView.kt` 的 `TextureView`（`android-native-player.js` 无此职责，因为 Android 用 TextureView 挂在 View 树里） |
| N3 | `src/native-timeline.js`（命名与 `research/mpv-migration-plan.md` §2 对齐）：手机仓 `android-native-timeline.js` 的 Windows 版（provider 改读 `window.__mpvPush` 的本地镜像） | ≈822 行（直接移植） | 手机仓垫片依赖**同步** provider（`window.AndroidMpv`）；桌面是异步 IPC，必须走它的 `push()` 路径（`android-native-timeline.js:731–780`） |
| N4 | `src/native-player.js`：接线层（250 ms 推状态、`open/close/pause/seek/rate/volume` 转发、`end-file`→`ended`、`file-loaded`→重扫轨表） | ≈250 行 | 对齐 `android-native-player.js:56–121`；桥面 API 名沿用手机仓（`window.DesktopMpv`） |
| N5 | 命令集：`mpv_tracks` / `mpv_set_aid` / `mpv_set_sid` / `mpv_add_sub` / `mpv_open` / `mpv_stop` / `mpv_video_rect` / `mpv_video_visible` | ≈150 行 | 取代删掉的 17 条命令 |
| N6 | 音轨菜单改造（数据源 `track-list`、点击 `set aid`）；字幕菜单改造（外挂 `scan_subtitles` + `sub-add`、内嵌 `sid`） | ≈150 行 | §2.1 第 9 条、C11 |
| N7 | 画面适配映射（`contain/cover/fill` → mpv 选项 + 子窗口矩形） | ≈60 行 | B1 |
| N8 | 字幕样式映射（32/38/44 → `sub-font-size`；白/黄/青 → `sub-color`；描边 → `sub-border-size`；位置 → `sub-pos`；延时 → `sub-delay`） | ≈80 行 | D4 |

**净账**：可删 ≈5,890 行、新增 ≈2,160 行 → **净减 ≈3,700 行**，但"删除的每一块都对应一条新增的接线"，不能按"删完就能跑"估工期。

---

## 3. 外围功能影响

### 3.1 缩略图

**本仓没有缩略图。** 证据：`src/index.html` 全文无 `poster` / `thumbnail`（grep 0 命中），`src-tauri/src/*.rs` 也无（grep 0 命中）；播放列表（`index.html:1898–1922`）只显示文件名 + "弹幕"徽标，没有封面。

→ **迁移零影响**。手机仓的 `ThumbnailDecodeService` 那套不要为了"对齐"引进来：那套是为触屏列表做的，桌面版列表是纯文本。

### 3.2 续播

| 依赖 | 位置 | 迁移后 |
|---|---|---|
| 存档纯函数 `resumeStore`（`localStorage`，30 天过期、时长容差） | `index.html:830–935` | **原样保留**（与内核无关） |
| `resumeReady` / `offerResume`（`loadedmetadata` 后问一次） | `index.html:3283–3290`、`3272–3280` | **垫片覆盖**，但要确认 mpv 在 `idle` 态不会误发 `loadedmetadata`（垫片只在 `duration>0` 时发） |
| 5 s 节流写盘 | `index.html:3291–3296` | **垫片覆盖**（`timeupdate` 4 Hz） |
| `seeked` / `pause` / `ended` 三个落盘点 | `index.html:3297–3308` | **垫片覆盖** |
| 续播条点"继续" → `art.currentTime = to` | `index.html:3311–3321` | **垫片覆盖**（`currentTime` setter → `seek`） |
| 停止播放时直接 `resume.save(...)` | `index.html:3367–3374` | **保留逻辑**，但 `art.video` 的 `currentTime/duration` 要在 `stop()` **之前**读（顺序不能反） |
| 换片后 `resumeHintedPath` 复位 | `index.html:3496–3500` | 保留 |

**唯一必改**：`stopPlayback` 末尾的卸媒体（`index.html:3428–3431`）要换成 `mpv_player.close()`；否则 mpv 还在放上一部片，而 `currentVideoPath` 已经清空。

### 3.3 单实例 / `WM_COPYDATA`

- 现状：官方 `tauri-plugin-single-instance`，**必须第一个注册**（`lib.rs:530–541`）；注释里写明理由（`lib.rs:519–528`）。第二实例的 argv 由插件用 `WM_COPYDATA` 转发，`open_file::stash()` 存 state + `emit`（`open_file.rs:43–47`），前端 `T.event.listen('bplayer://open-file')`（`index.html:3846–3848`）+ 启动时 `take_open_file`（`3849–3851`）。
- 迁移后：**机制完全不用改**，但两件事要重接：
  1. `lib.rs:521–522` 的注释理由（"两个 ffmpeg 写同一个 `.tmp.mka`"）已失效 → 改成"两个实例各 spawn 一个 mpv、抢音频设备与子窗口"。
  2. 第二实例转发的换片路径会走到 `desktopLoadVideo` → `setVideoFromUrl` → 垫片 `src` setter → 接线层 `open()`。**mpv 必须先 `stop` 再 `loadfile`**，否则旧片音频会延续（手机仓 §7「`sid` 是黏性 option」是同类问题：`loadfile` 不重置手动选过的 `aid`/`sid`）。

### 3.4 文件关联

- 现状：`tauri.conf.json:48–55` 注册 11 个扩展名；扩展名白名单唯一真相是 `lib.rs:22–24`（`VIDEO_EXTS`），被 `open_file::is_openable()`（`open_file.rs:50–59`）、`pick_video` 过滤器（`lib.rs:430`）、`scan_folder`（`lib.rs:376`）三处共用。
- 迁移后：**保留不动**。可选增强：mpv 能解的格式远多于 11 个（rmvb / mts / ogv / vob…），想扩就只改 `VIDEO_EXTS` 一处，三处自动跟上 —— 但 `tauri.conf.json` 的 `fileAssociations.ext` 是另一份副本，必须同步改（这是现在就存在的双份真相，不是迁移引入的）。

### 3.5 全屏 / 置顶 / 多显示器 / DPI

| 项 | 现状 | 迁移后 |
|---|---|---|
| **全屏** | 前端从不调 Tauri 窗口 API（grep `T.window` / `setFullscreen` = **0 命中**）；全屏交给 Artplayer 的两个 option：`fullscreen: true`（`index.html:1114`）+ `fullscreenWeb: !isMobile`（`1115`），即 DOM Fullscreen API / 容器 CSS 铺满**窗口客户区** | **必须重接**：容器 rect 变了，mpv 子窗口必须跟着 `SetWindowPos`。触发点至少四处：进入/退出全屏、窗口 resize、`fit` 切换、`loadedmetadata`（画面尺寸变）。手机仓对应实现只在 `pushState` 里做了 `notifyResize`（`android-native-player.js:84–88`），**桌面要额外做矩形同步** |
| **置顶** | 无此功能（grep `setAlwaysOnTop`/`alwaysOnTop` = 0） | 无需重接。反向要求：mpv 子窗口**不能**带 `--ontop`，否则会盖住弹幕层 |
| **多显示器** | 无任何显示器/工作区代码 | 子窗口是父窗口的 child，跨屏移动时随父窗口走；**但 DPI 变化要重算物理像素**（见下） |
| **DPI** | 现有代码全是 CSS px + `clientWidth/clientHeight`（如 `index.html:1786–1787`、`3021`） | **新增**：`Win32 SetWindowPos` 收物理像素，前端给的是 CSS px → 必须 `× window.devicePixelRatio`。每显示器 DPI 不同（Per-Monitor V2），拖到另一块屏时 `dpr` 会变、浏览器会发 `resize`，要重算 |
| **窗口标题** | Rust `setup` 里设（`lib.rs:582–587`），前端 `document.title` 改了不同步 | 保留；mpv 无窗口标题可设（`--title` 对它无意义，因为是嵌进去的） |

### 3.6 拖拽打开文件

- 现状：`T.webview.getCurrentWebview().onDragDropEvent(...)`（`index.html:3771–3827`），拿到**真实路径**（不是浏览器 `File`），按扩展名分三路：视频 / 弹幕(xml,json) / 字幕(srt,ass,ssa,vtt)；用 `dropSeq` + `videoLoadSeq` 双代际防串（`3782–3785`）。
- 迁移后：**逻辑全部保留**，只改一处 —— `desktopLoadVideo` 里 `setVideoFromUrl(mediaUrl(path), …)`（`index.html:3493`）改成传**原始路径**（`mediaUrl` 退役）；拖入字幕仍走 `addDroppedSubtitle` → 改 `sub-add`（原来登记完立刻 `mountSubtitle` 挂 blob，`3806–3815`）。
- 注意：`dragover` 的 CSS 高亮（`index.html:118`、`3775–3776`）不受影响。

### 3.7 其它外围

| 功能 | 依赖 | 迁移后 |
|---|---|---|
| 自动下一集 | `art.on('video:ended')`（`index.html:1160`）→ `window.__BplayerNext`（`3763–3768`） | **垫片覆盖**（mpv `end-file` reason=EOF → `ended`）；注意 `end-file` 的 STOP/QUIT 不能当 `ended`，手机仓只认 `reason===0`（`android-native-player.js:112–119`） |
| 信息栏 | `updateVideoInfo`/`updateProgressInfo`（`937–952`）读 `duration/videoWidth/currentTime` | **垫片覆盖**（A1/A2/A4） |
| 进度条 / 倍速 / 音量 / 画中画 / 翻转 | Artplayer 内置，全部经 `$video` | 倍速/音量**垫片覆盖**；**画中画（`pip: true`，`index.html:1120`）与翻转（`flip: true`，`1119`）在垫片下无意义** —— `requestPictureInPicture` 在假元素上会 reject，`flip` 是 CSS transform（对 mpv 窗口无效）→ 建议显式关掉这两个 option |
| 设置页 | 自启动 / 自动音轨 / 自动字幕（`index.html:547–573`） | 自启动保留；**自动音轨、自动字幕两个开关失去语义**（`appSettings.autoAudio` = `index.html:607`，开关绑定 = `3674–3684`）→ 建议删开关或改文案；配套 `SETTINGS_VER` 升版（`index.html:606`） |
| 弹幕密度/屏蔽 | 纯前端 | 保留 |
| 版本号 | `app_version`（`lib.rs:512–515`） | 保留 |

---

## 4. 风险清单：只有真 `<video>` 才有的行为 → 判定

判定口径：**垫片已覆盖** = 移植 `android-native-timeline.js` 后即生效；**需新增** = 垫片不管，必须写接线代码；**无解** = 垫片与 mpv 都没有对应能力，只能改设计或删功能。

| # | 行为 | 出现位置 | 为什么只有真 `<video>` 有 | 判定 | 处置 |
|---|---|---|---|---|---|
| 1 | `createMediaElementSource(video)` 抓音轨做隔离 | `index.html:2229` | 必须从真解码器取音频节点 | **无解**（也不需要） | 删 C2；mpv 只有一路输出，双声问题不存在 |
| 2 | `video.seeking`（MSE 落点不在缓冲里就重起后端） | `index.html:2392`、`2401`、`1171`、`3096` | 播放头位置 = 内核缓冲位置 | **垫片已覆盖** | 垫片 `currentTime` setter 同步发 `seeking`（`android-native-timeline.js:466–483`）；消费方 C1/C7 删除，只剩弹幕清队列（`1171`）继续用 |
| 3 | `sb.buffered` / 前瞻窗口 / `QuotaExceededError` 回收 | `index.html:2333`、`2381`、`2491`、`2556` | MSE 才有配额 | **垫片已覆盖但消费方消失** | 删 C1；不要试图用垫片的伪 `buffered` 复刻"缓冲进度条"，mpv 有自己的 cache |
| 4 | `v.readyState >= 1` 兜底 | `index.html:1167` | 元数据是否就绪 | **垫片已覆盖** | 保留 |
| 5 | `duration = Infinity`（`empty_moov`） | `index.html:940`、`951`、`2498`、`2461–2463` | Chromium 对 fragmented MP4 的既有 bug | **无解 / 不需要** | 删 MSE 相关；垫片要容忍 `Infinity`（移植时确认 `isNum` 放行 ±Infinity，`android-native-timeline.js:40`） |
| 6 | `videoWidth` / `videoHeight` 供几何计算 | `index.html:943`、`1789`、`3023` | 解码器才知道真实画面尺寸 | **需新增** | provider 加 `size()` → mpv `width`/`height`；**并且要在 `width>0` 时补发一次 `loadedmetadata`**（`android-native-player.js:84–88` 的真机教训：否则永远停在 0×0，字幕/位图全错位） |
| 7 | `video:ended` 自动连播 | `index.html:1160`、`3303` | 播放到底 | **垫片已覆盖** | 接线层只认 `end-file reason=EOF`，STOP/QUIT 不认 |
| 8 | `video.error` → "编码不支持"提示 | `index.html:1168–1170` | 内核解封装失败才发 | **需新增** | mpv `end-file` reason=error + `mpv://error` 事件 → `shim.fail()`；文案改成 mpv 的错误串 |
| 9 | 暂停态不发 `timeupdate` | 全局（`index.html:3291–3296` 的节流依赖它不停发） | 规范如此 | **垫片已覆盖，但要手补** | 手机仓实测：暂停中拖进度条后 UI 停在旧秒数，必须 `emitTimeupdate()` 补一发（`android-native-player.js:89–91`） |
| 10 | `video:waiting` / 缓冲转圈 | 前端无直接消费，Artplayer 内部 | 缓冲耗尽才发 | **需新增（可选）** | mpv `paused-for-cache` → `emit('waiting'/'playing')` |
| 11 | `art.video.crossOrigin` 必须在首次设 `src` 前 | `index.html:1127–1134` | W9 跨源污染 | **无意义** | 删；垫片元素永不加载媒体 |
| 12 | 弹幕插件的 seek 代数守卫（Bplayer 本地补丁） | `src/vendor/artplayer-plugin-danmuku.js:2–4` | 依赖真 `seeking`/`timeupdate` 的时序 | **需重验** | 垫片下的 `seeking` 是"立刻发、异步落地"，与真 `<video>` 的 `seeking→seeked` 延迟结构不同；**seek 后残留弹幕要真机验一遍**（这是补丁当初修掉的问题，可能以另一种形态回来） |
| 13 | `playbackRate` 写 → `ratechange` | Artplayer 内部（`index.html:1118`） | 内核倍速 | **垫片已覆盖** | provider `rate` → mpv `speed` |
| 14 | `volume` / `muted` | `index.html:1113` | 内核音量 | **垫片已覆盖** | 注意换算：垫片 0..1 ↔ mpv 0..100（手机仓 `android-native-player.js:37–40`） |
| 15 | DOM Fullscreen / Web Fullscreen 改容器 rect | `index.html:1114–1115` | 元素尺寸变化 | **需新增** | 容器 rect 变化 → 立即同步子窗口矩形；漏一次的表现是"全屏后画面还停在原来那个小方块" |
| 16 | `sid` / `aid` 是**黏性** option | 无（新增风险） | 不是 `<video>` 的问题，是 mpv 的 | **需新增** | 换片必须显式复位（手机仓 §7「`sid` 是黏性 option」：上一部选的轨号甚至 `sid=no` 会带到下一部，表现为"连播时这集没字幕"） |
| 17 | 字幕双渲染路径互斥 | `index.html:1767`、`2910`、`3123`、`3471` | Artplayer 文本层 vs libass | **无解（必须二选一）** | 全交 libass：删 D4 全部行 + `applySubtitleStyle`/`layoutSubtitle`/`setSubtitleVar`/`subtitleEl`（`1749–1797`）；否则两层重影。**手机仓 §7 已记录这个坑** |
| 18 | `sub-pos` 对文本/位图语义不同 | 无（新增风险） | mpv 行为，不是 DOM | **需新增** | 手机仓 2026-11-19 实测：文本是"百分比 × 窗口高"，位图是"只推动画布下半部"。**按 `codec` 分派，不能看 `track-list` 的 `image` 字段**（mpv 对 `hdmv_pgs_subtitle` 返回 `image:false`） |
| 19 | `object-fit` 三档画面适配 | `index.html:1587–1598` | CSS 只作用于 DOM 元素 | **无解** | 改 mpv 选项 + 子窗口矩形；`fill`（拉伸）在 mpv 侧要单独确认可用的选项组合 |
| 20 | `blob:` 字幕 URL + `fetch(blobUrl)` | `index.html:2897`、`2910` | Artplayer 只吃 URL | **无解** | 改 `sub-add <path>`；`tauri.conf.json:29` 的 `connect-src blob:` 随之可删 |
| 21 | `asset` 协议 Range 直读视频 | `index.html:1896`、`1135` | `<video src>` 靠 HTTP Range | **无解** | mpv 自己读盘；`assetProtocol`（`tauri.conf.json:36–39`）可降为只读兜底或整体关掉 |
| 22 | 面板/弹幕浮在画面之上 | `.stage`（`index.html:412`）、`#player`（413）、`.art-danmaku` | WebView2 内容天然在 `<video>` 之上 | **无解（架构级）** | `--wid` 子窗口在 WebView2 **下面**：必须把 WebView2 背景做成透明，否则视频看不见/弹幕看不见。**这是本次迁移第 1 号风险**，见下 |

### 4.1 第 1 号风险的补充证据（透明与层级）

- wry 在 Windows 上做透明走 `controller.SetDefaultBackgroundColor()`（RGBA 0,0,0,0），前提是窗口开 `transparent`；本仓 `tauri.conf.json:11–20` 的窗口配置**没有** `transparent` 字段，`html/body` 也没有透明背景（`index.html` 的 `body` 与 `.stage` 都是不透明底色）。
- WebView2 的透明背景在部分运行时上**已知失效**：Runtime 154 上即使 `DefaultBackgroundColor` alpha=0 也画成不透明主题色（[WebView2Feedback #5752](https://github.com/MicrosoftEdge/WebView2Feedback/issues/5752)）。
- 透明窗口在 Windows 上还有"幽灵标题栏"这类已知副作用（[tauri #14764](https://github.com/tauri-apps/tauri/issues/14764)）。
- 结论：**先做一次最小的"mpv 子窗口 + 透明 WebView2 + 弹幕浮层"真机验证，再动大迁移**。这条不通过，整个 `--wid` 方案要重新掂量（备选是双窗口：mpv 自己一个窗口 + 弹幕/控件独立透明窗口，或回到 libmpv dll + 自绘）。

---

## 5. 可删除量级

口径：物理行。基线 = `src-tauri/src/*.rs`（5,900）+ `src/index.html`（3,962）+ `src/vendor/*.js`（37）+ `tests/audio-plan.mjs`（121）= **10,020 行**。

| 文件 | 实测 | 物理 | 可删 | 占比 | 依据 |
|---|---|---|---|---|---|
| `src-tauri/src/mkv_sub.rs` | 808 | 870 | **870** | 100% | A1 |
| `src-tauri/src/pgs_render.rs` | 739 | 806 | **806** | 100% | A2 |
| `src-tauri/src/mkv_probe.rs` | 434 | 472 | **472** | 100% | A3 |
| `src-tauri/src/audio_stream.rs` | 647 | 706 | **706** | 100% | A4 |
| `src-tauri/src/subtitle_text.rs` | 610 | 647 | **647** | 100% | A5 |
| `src-tauri/src/transcode.rs` | 1052 | 1138 | **≈1,048** | 92% | A6（保留 ≈90 行：`hidden_command` 26–31、`job` 36–84、`CACHE_TAG` 103、`is_cache_name` 262–276） |
| `src-tauri/src/lib.rs` | 855 | 931 | **≈80** | 8.6% | A7（17 条命令 + 5 个 `mod` + 3 处 `.manage` + ffmpeg 注入 + 关窗回收 + `sidecar_cache_files` 及其单测） |
| `src-tauri/src/open_file.rs` | 181 | 201 | 0 | — | 保留 |
| `src-tauri/src/autostart.rs` | 71 | 80 | 0 | — | 保留 |
| `src-tauri/src/blocking.rs` | 41 | 44 | 0 | — | 保留 |
| `src-tauri/src/main.rs` | 4 | 5 | 0 | — | 保留 |
| `src/index.html` | 3,744 | 3,962 | **≈1,130** | ≈28.5% | C 组合计 |
| `src/vendor/artplayer-plugin-audio-track.js` | 7 | 7 | **7** | 100% | B6 |
| `src/vendor/artplayer.js` / `artplayer-plugin-danmuku(.orig).js` | 8 / 14 / 8 | 8 / 14 / 8 | 0 | — | 保留 |
| `tests/audio-plan.mjs` | — | 121 | **121** | 100% | B9/D1 |
| `src-tauri/Cargo.toml` | 26 | 31 | **≈2** | — | B1 |
| `src-tauri/tauri.conf.json` | — | 63 | **≈10**（45–47、27–29、36–39，后两组可延后） | — | B3/B4/B5 |
| `src-tauri/resources/ffmpeg.exe` | — | 3.31 MiB | **整个文件** | 100% | B2 |
| **合计** | — | **10,020** | **≈5,890** | **≈58.8%** | — |

### 5.1 总账

- 可删 **≈5,896 行**（Rust 4,629 + 前端 1,130 + 测试/vendor/配置 ≈137），占基线 **58.8%**；另有 3.31 MiB 二进制下线。
- 按语言拆：Rust ≈4,629（占 Rust 源码 5,900 的 78.5%）、前端 ≈1,130（占 `index.html` 的 28.5%）。
- **但净减远小于这个数**：必须新增 ≈2,160 行（§2.3），净减 ≈3,700 行。手机仓的教训是"删得越多、接线越多"，本仓前端比手机仓更集中（单文件 IIFE），但 `art.*` 引用有 **79 处**、其中 `art.video` **17 处**，全都要重新确认（§2.2 D 组）。
- `index.html` 删完预计落在 **2,830 行**左右，仍是单文件 IIFE，不引入构建步骤。

---

## 6. AGENTS.md 需要改的条目（共 466 物理行 / 335 实测行）

### 6.1 会直接变成"错的"（必须改，否则误导后人）

| 位置 | 现在写的 | 迁移后 |
|---|---|---|
| `AGENTS.md:12` | "后端是 Rust，9 个模块" | 5 个模块（`blocking` / `open_file` / `autostart` / `proc` / `mpv`） |
| `AGENTS.md:22–30`（§2 代码地图的 9 行模块描述） | `mkv_probe` / `mkv_sub` / `pgs_render` / `subtitle_text` / `transcode` / `audio_stream` 六行的职责 | 整段删，换 `mpv.rs` 与 `proc.rs` 两行 |
| `AGENTS.md:70–216`（§3.3–§3.8） | MKV 轨道表 / 稀疏抽取 / 外挂字幕解析 / PGS 渲染 / 转码双槽 / 流式音轨六大节 | **整段作废**（约 147 行）；建议保留一小节"历史（已下线）"，像手机仓 §4.1/§4.3 那样只解释"为什么曾经要这么写" |
| `AGENTS.md:280`（§3.12） | "视频走 Tauri 官方 asset 协议…`crossOrigin` 必须在首次设 `src` 之前" | 改成"视频由 mpv 直接读盘；`asset` 协议退役；前端不再有 `src`" |
| `AGENTS.md:293–309`（§3.14 字幕） | 三条候选来源、文本字幕 blob 路径、位图覆盖层、自动挂载优先级 | 改成"字幕全交 mpv：`sub-auto=fuzzy` + `sid` + `sub-add`；样式走 `sub-*` 选项；`sid` 是黏性 option，换片要复位" |
| `AGENTS.md:311–333`（§3.15 音轨） | 探测 → 决策 → 三条通道（A 原生 / B copy / C 流式转码） | 整段删；换成"音轨菜单数据源 = `track-list`，切轨 = `set aid`" |
| `AGENTS.md:344–347`（§3.17 进度胶囊） | 胶囊按双记账位渲染、点它 `transcode_cancel_all` | 删（胶囊与转码一起消失） |
| `AGENTS.md:390`（§5 WebAudio 隔离） | "`crossOrigin` 必须在首次设 `src` 前，否则抓到纯静音" | 删；换一条"mpv 只有一路音频输出，不要再造 WebAudio 隔离" |
| `AGENTS.md:396`（§5 ffmpeg 随包分发） | 3.31 MiB 裁剪版、`find_ffmpeg` 三级查找 | 删；换"mpv.exe 随包分发 + 定位顺序（随包 → exe 同目录 → PATH）" |
| `AGENTS.md:406–417`（§5 流式音轨 12 条） | MSE 全套（接缝 21 ms、pull 背压、`mfra`、`-ac 2`、`duration=Infinity`、`timestampOffset`、`QuotaExceededError`、缓冲回收、`sourceopen` 重入） | **整段删**（12 行）；其中"`duration=Infinity`""`buffered` 只进不出"两条可以降级成"历史坑"注脚 |
| `AGENTS.md:426`（§5 单实例） | 理由："两个实例同时对同一片转码会让两份 ffmpeg 写同一个 `.tmp.mka`" | 改理由："两个实例各 spawn 一个 mpv、抢音频设备与子窗口" |
| `AGENTS.md:430–438`（§5 双 Job 槽 / 代际号 / cancelled 事件 / 双记账位） | 四条任务模型约束 | 删（`transcode.rs` 只剩 `proc.rs` 的进程回收） |
| `AGENTS.md:370–372`（§4 验证命令） | `cargo test --lib` 83 条、`npm run test:audio` | 条数重算；`test:audio` 删 |
| `AGENTS.md:374–376`、`380–384` | 两条"不需要片源"的端到端 + `SPARSE_TEST_SRC` | 删 |
| `AGENTS.md:398–400`（删文件前精确匹配 / 字幕只进内存） | `clean_sidecar_tmp` 与 `is_our_sidecar_tmp` 的精确匹配 | `clean_sidecar_tmp` 删后整条作废；但"删文件前先精确匹配"这条**方法论要留**（换 mpv 后如果还要清理旧产物） |

### 6.2 会变成"数字/结构不对"（建议同步改）

- `AGENTS.md:16–30` 的代码地图行数与职责（`index.html (~3700 行)` → ≈2,830；`9 个模块` → 5 个）。
- `AGENTS.md:246–262`（§3.11 的 12 个分区行号表）：本次删除会让 `index.html` 行号整体前移，**这张表必须重测重写**（照现在的规矩：改完代码立刻维护 AGENTS.md）。
- `AGENTS.md:269–274`（运行时状态块）：`audioJob` / `subJob` / `probeTracks` 三个变量消失。
- `AGENTS.md:182–190`（§3.7 的 7 条 `transcode_*` 命令表）、`AGENTS.md:200–205`（§3.8 的 5 条 `audio_stream_*`）。

### 6.3 不需要改但容易被误删的

- `AGENTS.md:38–48`（§3.1 `blocking.rs`）：继续用，且新命令（`mpv_*`）全部要套 `blocking()`。
- `AGENTS.md:419–422`（CSP 两个例外）：`style-src 'unsafe-inline'` 与 `dangerousDisableAssetCspModification` **必须留**；`connect-src blob:` 才可删。
- `AGENTS.md:424`（`read_capped` 强制入口）：弹幕/文本路径继续走，一条都别绕过。
- `AGENTS.md:442`（画面定位按可见画面）：**语义要转**——从前端算矩形变成"把容器矩形告诉 mpv 子窗口"，但"不能用容器尺寸当画面尺寸"的教训要继承（`fit` 与黑边）。
- `AGENTS.md:446`（字幕延时在 SRT 文本层）：改成 `sub-delay`，但"每次改延时都会叠加"的教训要继承（`sub-delay` 是绝对值，反而更安全）。

---

## 7. 建议执行顺序（降低"半删"风险）

1. **先做 P0 真机验证（不动主分支）**：mpv 子窗口 + 透明 WebView2 + 弹幕浮层 + 全屏矩形同步。这一条不过，后面全白干（§4.1）。
2. **建新骨架，不删旧代码**：`mpv.rs`（IPC + 子进程）→ `mpv_open/stop/set/get/tracks` 命令 → 前端 `src/native-timeline.js`（垫片移植）+ `src/native-player.js`（接线）→ 用**一个新开关**（如 `?engine=mpv`）双轨跑。此时 `<video>` 路径仍然完整。
3. **一条一条切能力**：先切"播放/暂停/seek/倍速/音量/全屏"（垫片已覆盖的部分），再切音轨菜单（`track-list`+`aid`），最后切字幕（`sub-add`/`sid`/`sub-*`）。
4. **切完一条删一条**：每切一条，删对应 C 组区块 + 对应 Rust 命令，跑 `cargo test --lib` 与 `H:\tmp\bplayer-audit\syntax-check.mjs`（AGENTS.md:378）。
5. **最后删资源与依赖**：`ffmpeg.exe`、`Cargo.toml` 的 `libpgs`/`png`、`resources` 映射、`assetProtocol`/CSP、`tests/audio-plan.mjs`、`package.json` 的 `test:audio`。
6. **改 AGENTS.md**（§6 清单），并把本文件 §4 的判定结果回填成"已验证/已知限制"。

---

## 附录 A：判定速查

迁移完成后，下面这些模式在 `src/index.html` 里应该**全部 0 命中**（`AGENTS.md` 的历史描述除外交给 §6 处理）：

```powershell
# 前端：补偿链残留
Select-String -Path src\index.html -Pattern 'transcode_|audio_stream_|pgs_|probe_mkv_tracks|createMediaElementSource|MediaSource|addSourceBuffer|timestampOffset|QuotaExceeded|mountSubtitleText|shiftSrtTimes|videoPictureBox|subtitleLayout|USE_STREAM_AUDIO|externalOrdinal|probeTracks|audioJob|subJob'
# 前端：asset / crossOrigin
Select-String -Path src\index.html -Pattern 'convertFileSrc|crossOrigin|asset\.localhost'
# Rust：已删模块
Get-ChildItem src-tauri\src\*.rs | Where-Object { $_.Name -in @('mkv_sub.rs','mkv_probe.rs','pgs_render.rs','subtitle_text.rs','audio_stream.rs','transcode.rs') }
# 配置/资源
Select-String -Path src-tauri\tauri.conf.json -Pattern 'ffmpeg|assetProtocol'
Select-String -Path src-tauri\Cargo.toml -Pattern 'libpgs|png'
```

迁移完成后，这些模式应该**各有且仅有一处**（新增面）：

```powershell
Select-String -Path src-tauri\src\*.rs -Pattern 'CreateWindowExW|SetWindowPos'      # 子窗口宿主
Select-String -Path src-tauri\src\*.rs -Pattern 'input-ipc-server|--wid'             # mpv 启动参数
Select-String -Path src\index.html   -Pattern 'native-timeline|native-player|__mpvPush|DesktopMpv'   # 垫片与接线
```
