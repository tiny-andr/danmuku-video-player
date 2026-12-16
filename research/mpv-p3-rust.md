# mpv 内核 P3（Rust 侧）：删掉旧绕路链路

> 分支 `mpv-engine`；日期 2026-11-19。本文件对应 P3 的 **Rust 侧地基清理**：删 6 个模块、
> `lib.rs` 里 18 条命令、依赖与打包资源，并把 `CACHE_TAG` / `is_cache_name` 搬进 `lib.rs`。
> 前端（`src/index.html`、`src/native-*.js`）由另一路同时删，**本路一行没碰**；最终集成验证
> 由 Lead 统一做。**未 commit**（按约定改动留在工作区）。
>
> 依据：`research/mpv-migration-inventory.md` §1.1（A 组）、§1.2（B 组）、§2.1（命令矩阵）。

## 1. 删除前确认（破坏性操作的前置检查）

- 7 个待删文件（6 个 `.rs` + `resources/ffmpeg.exe`）`git ls-files` 全是 **tracked**，
  且删除前 `git status --porcelain -- <这 7 个路径>` **为空**（工作区没有未提交改动）
  → 全部可以从 `HEAD` 捞回。
- `transcode.rs` 里要留的两段**先核对过 `proc.rs` 已有完整副本**，才删 transcode：
  - `proc.rs:30–35` `hidden_command()`（`CREATE_NO_WINDOW`）—— 一致；
  - `proc.rs:38–86` `mod job`（`JOB: OnceLock<Option<JobHandle>>` + `CreateJobObjectW` +
    `KILL_ON_JOB_CLOSE` + `assign()`）—— 与 transcode 原实现一致；
  - 两处都在用：`proc.rs:144`（`MpvProc::spawn` 里 `hidden_command(mpv_exe)`）、
    `proc.rs:156`（spawn 后 `job::assign(&child)`）。

## 2. 删掉的模块（6 个文件，合计 4,639 行）

| 文件 | HEAD 行数 | 职责 | 为什么能删 |
|---|---|---|---|
| `src-tauri/src/mkv_sub.rs` | 870 | 纯 std 解析 EBML：`Cues` 稀疏抽内嵌文本字幕 → SRT（含 10 条单测） | mpv `sid` 直接渲染内嵌字幕 |
| `src-tauri/src/pgs_render.rs` | 806 | `libpgs` 抽 PGS → RLE 解码 → RGBA → PNG base64（9 条单测） | mpv libass 直接渲染 PGS |
| `src-tauri/src/mkv_probe.rs` | 472 | 纯 std 读 EBML `Tracks`，给前端「内核解不了的音轨」判定（5 条单测） | `track-list` 属性直接给 codec/lang/title |
| `src-tauri/src/audio_stream.rs` | 706 | ffmpeg → fMP4 管道 + MSE pull 流式音轨（9 条单测） | mpv 原生解码所有音轨 |
| `src-tauri/src/subtitle_text.rs` | 610 | 外挂 srt/vtt/ass/ssa → SRT，含编码探测（GBK 936）（14 条单测） | mpv `sub-add` 直接吃这些格式 |
| `src-tauri/src/transcode.rs` | 1,138 | 音轨转 mka、字幕 ffmpeg 兜底、双任务槽、Job Object（10 条单测） | 同上；两段通用代码已收进 `proc.rs` |

删除后 `src-tauri/src/` 只剩 8 个 `.rs`（见 §6），`git status` 里它们是 7 个 `D`。

## 3. `lib.rs` 的删除与搬迁

### 3.1 删除（2,037 行 → 1,909 行，净 -128）

| 项 | 内容 |
|---|---|
| `mod` 声明 | 删 `audio_stream` / `mkv_probe` / `mkv_sub` / `pgs_render` / `subtitle_text` / `transcode` 共 6 行 |
| 命令（18 条） | `read_bytes`、`probe_mkv_tracks`、`audio_stream_start/read/stop/state`、`transcode_target`、`transcode_audio_start`、`extract_subtitle_text`、`subtitle_to_srt_text`、`transcode_audio_cancel`、`transcode_cancel_all`、`clean_sidecar_tmp`、`pgs_open/image/close/current`、`sidecar_cache_files` —— 函数体与 `generate_handler!` 条目一起删（inventory 数的是 17 条 + 被 `mpv_tracks` 取代的 `probe_mkv_tracks` = 18） |
| 命令辅助 | `read_bytes_impl` / `b64_encode` / `B64` 常量（唯一消费者是 `read_bytes`）、`sidecar_cache_files_impl` |
| state 注册 | `.manage(audio_stream::StreamState)` / `.manage(transcode::JobState)` / `.manage(pgs_render::PgsState)` 三行 |
| `setup` | 删「解析随包 `ffmpeg.exe` → `transcode::set_bundled_ffmpeg`」整块（mpv 自带解码，不再有随包 ffmpeg） |
| `on_window_event` | 删 `JobState::cancel_all()` 与 `audio_stream::shutdown(app)`，只留 `MpvState::shutdown()`（注释同步：mpv 子进程 + 宿主子窗口） |
| 单测（2 条） | `read_text_and_bytes_impl_read_file_and_report_errors`、`sidecar_cache_files_impl_only_lists_own_products`；`oversized_...` 里保留 `read_text` 断言、删掉 `read_bytes` 那行 |
| 顺带同步的注释 | ① 顶部「视频流走 asset 协议」→ 改为「解码/渲染/字幕交给 mpv.exe」；② 单实例理由（ffmpeg 写同一 `.tmp.mka` → 两个实例各 spawn 一个 mpv）；③ `reveal_path` 的「清理缓存」措辞；④ `scan_subtitles` 里「菜单另有内嵌轨条目」的旧说法；⑤ `open_file.rs` 对 `pgs_render::lock_doc` 的引用、`blocking.rs` 对 `pgs_render::pgs_open` 的引用（改成现有的 `lock_inner` / mpv 命令） |

### 3.2 搬迁：`CACHE_TAG` + `is_cache_name` → `lib.rs`（L43–58）

```rust
/// 旧版音轨转码缓存标记（加在基名后、扩展名前）：`xxx (AAC).mkv`。
///
/// P3 已删掉整条 ffmpeg 转码链，但这个标记**不能跟着删**：老用户磁盘上还留着以前转出来
/// 的 `xxx (AAC).mkv`，不挡住就会在播放列表里出现「同一部片两个条目」。
const CACHE_TAG: &str = " (AAC)";

/// 播放列表过滤：基名以 ` (AAC)`（或半成品 ` (AAC).tmp`）结尾的是旧版转码产物。
fn is_cache_name(name: &str) -> bool {
    match name.rfind('.') {
        Some(i) => {
            let stem = &name[..i];
            stem.ends_with(CACHE_TAG) || stem.ends_with(&format!("{CACHE_TAG}.tmp"))
        }
        None => false,
    }
}
```

- 位置：`base_name()` 之后（`lib.rs:43–58`），和其它文件名规则在一起。
- 消费点：`scan_subtitles_impl` 用 `CACHE_TAG`（`lib.rs:145`）、`scan_folder_impl` 用
  `is_cache_name`（`lib.rs:368`）—— 老用户磁盘上的 `xxx (AAC).mkv` 继续被挡在播放列表外。
- 原来是 `pub`，搬进来后收成私有（只在 `lib.rs` 内用，不再跨模块）。

## 4. 依赖 / 打包资源 / 配置

### 4.1 `src-tauri/Cargo.toml`

- 删直接依赖 `libpgs = "0.6"`、`png = "0.17"`（`png` 只剩 tauri 的传递依赖 0.18.1）。
- `windows-sys` feature 删 `Win32_Globalization`（只被已删的 GBK 解码用）。
- 保留：`Win32_Foundation` / `Win32_Security` / `Win32_System_JobObjects` / `Win32_System_Registry` /
  `Win32_System_Threading` / `Win32_UI_WindowsAndMessaging` / `Win32_Graphics_Gdi` /
  `Win32_System_LibraryLoader` / `Win32_System_Pipes`。
- `Cargo.lock` 随之变化（32 行）：`libpgs` 与它带进来的 `png 0.17.x` 链消失；
  `cargo tree --depth 1` 现在只剩 6 个直接依赖（rfd / serde / serde_json / tauri /
  tauri-plugin-single-instance / windows-sys）+ build-dep tauri-build。

### 4.2 打包资源

- 删 `src-tauri/resources/ffmpeg.exe`（3,474,944 B，tracked）。
- `src-tauri/tauri.conf.json` 的 `bundle.resources` **只删 `resources/ffmpeg.exe` 一条**，
  `resources/mpv/` 与 `resources/licenses/` 两条保留。

### 4.3 本次**没动**的配置

`csp` 里的 `http://asset.localhost` / `blob:` 与 `assetProtocol.enable`（inventory B4/B5 标注
「可删但非必须」）保持原样，留给 P4 收尾统一处理；**`style-src 'unsafe-inline'` 与
`dangerousDisableAssetCspModification: ["style-src"]` 本来就绝不能删**，这次没碰。

## 5. 剩余命令清单（`generate_handler!` 全量 41 条，供前端对账）

| 分组 | 命令 |
|---|---|
| 文件系统 / UI（12） | `app_version`、`open_file::take_open_file`、`fs_stat`、`pair_danmaku`、`scan_folder`、`read_text`、`scan_subtitles`、`autostart::get_autostart`、`autostart::set_autostart`、`pick_video`、`pick_folder`、`reveal_path` |
| mpv 播放（25） | `mpv_init`、`mpv_open`、`mpv_status`、`mpv_tracks`、`mpv_play`、`mpv_pause`、`mpv_seek_to`、`mpv_set_rate`、`mpv_set_volume`、`mpv_set_mute`、`mpv_set_aid`、`mpv_set_sid`、`mpv_set_vid`、`mpv_set_sid_auto`、`mpv_add_audio`、`mpv_add_sub`、`mpv_set_sub_delay`、`mpv_set_sub_scale`、`mpv_set_sub_visible`、`mpv_set_sub_pos`、`mpv_set_sub_color`、`mpv_set_sub_border`、`mpv_stop`、`mpv_set_video_rect`、`mpv_video_visible` |
| mpv 画面几何（4） | `mpv_set_panscan`、`mpv_set_aspect_override`、`mpv_set_video_rotate`、`mpv_screenshot` |

### 5.1 已消失的 18 条（前端残留调用会直接 reject）

`read_bytes`、`probe_mkv_tracks`、`audio_stream_start/read/stop/state`、`transcode_target`、
`transcode_audio_start`、`extract_subtitle_text`、`subtitle_to_srt_text`、
`transcode_audio_cancel`、`transcode_cancel_all`、`clean_sidecar_tmp`、`pgs_open`、`pgs_image`、
`pgs_close`、`pgs_current`、`sidecar_cache_files`。

P3 Rust 侧完成时（2026-11-19 16:36）前端文件里还剩这些调用（另一路正在删，**最终以集成验证为准**）：

| 命令 | `index.html` / `native-*.js` 残留处数 |
|---|---|
| `read_bytes` | 1 |
| `probe_mkv_tracks` | 1（根替换为 `mpv_tracks`） |
| `audio_stream_start` / `read` / `stop` | 1 / 1 / 2 |
| `transcode_target` / `transcode_audio_start` | 1 / 1 |
| `extract_subtitle_text` / `subtitle_to_srt_text` | 1 / 1 |
| `transcode_cancel_all` | 3 |
| `clean_sidecar_tmp` | 1 |
| `pgs_open` / `pgs_image` / `pgs_close` | 1 / 1 / 1 |
| `sidecar_cache_files` | 1 |

## 6. 剩余文件与行数（`src-tauri/src/`，8 个文件 / 3,459 行）

| 文件 | 行数 | 职责 |
|---|---|---|
| `lib.rs` | 1,909 | 命令注册、文件系统命令、mpv 状态与命令、`CACHE_TAG`/`is_cache_name` |
| `ipc.rs` | 716 | mpv JSON IPC（命名管道） |
| `proc.rs` | 273 | mpv 子进程 + Job Object + 启动参数 + 看门狗 |
| `hostwnd.rs` | 231 | Win32 宿主子窗口 |
| `open_file.rs` | 201 | argv / 文件关联打开 |
| `autostart.rs` | 80 | 注册表自启动 |
| `blocking.rs` | 44 | `spawn_blocking` 薄壳 |
| `main.rs` | 5 | 入口 |
| **合计** | **3,459** | 删前 14 个文件；本次删 6 个（4,639 行） |

## 7. 编译 / 测试原文（2026-11-19 本机）

```
$ cargo check
    Checking danmuku-video-player v1.3.1 (H:\Project\Bplayer\src-tauri)
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.78s
（0 error / 0 warning：逐行核对了全量输出，warning/error 行数都是 0）

$ cargo test --lib
running 37 tests
...
test result: ok. 37 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
```

**测试数 96 → 37（-59）**，全部随被删代码一起消失，没有失败、没有跳过：

| 来源 | 删掉的 `#[test]` |
|---|---|
| `mkv_sub.rs` | 10 |
| `pgs_render.rs` | 9 |
| `mkv_probe.rs` | 5 |
| `audio_stream.rs` | 9 |
| `subtitle_text.rs` | 14 |
| `transcode.rs` | 10 |
| `lib.rs`（`read_bytes` / `sidecar_cache_files` 两条） | 2 |
| **合计** | **59** |

保留的 37 条构成：`lib.rs` 18、`open_file` 9、`ipc` 5、`proc` 2、`hostwnd` 2、`blocking` 1。

残留引用核对（验收项 6，结果为空）：

```
$ grep -rn 'mkv_sub\|pgs_render\|mkv_probe\|audio_stream\|subtitle_text\|transcode::' src-tauri/src
（无输出）
```

## 8. 刻意保留 / 未验证项

| 项 | 说明 |
|---|---|
| 旧缓存过滤 | `CACHE_TAG` / `is_cache_name` 保留（§3.2）；**旧产物清理命令 `clean_sidecar_tmp` 已删** —— 老用户磁盘上的 `(AAC).mkv` / `(音轨N).mka` / `(字幕N).srt` 以后不会再被自动清理（迁移后也不再产生），需要清理入口的话另行加 |
| `read_text` / `read_capped` / `MAX_READ_BYTES` | 保留（弹幕/文本 64 MB OOM 防线，与解码内核无关） |
| `reveal_path` | 保留（当前可能暂时无消费者，留作「打开所在目录」） |
| `proc.rs` 注释 | 仍提「与 `transcode.rs` 的关系」——那是搬迁历史说明，验收允许 |
| 前端集成 | **未做**（另一路同时在删）；`index.html` / `native-*.js` 里残留的对已删命令的调用会 reject，需等前端删完再由 Lead 跑真机回归 |
| 打包 / 真机 | **未验证**（P4）：`resources/mpv/` 仍是 untracked（123 MB 的 `mpv.exe` 等），NSIS 出包与装后自检留给 P4 |
| `Cargo.lock` | 已随依赖变更（32 行），属于预期改动，提交时要一起带 |
| `AGENTS.md` | 未改（与前端那路并发编辑冲突，收尾统一更新模块清单与命令表） |
