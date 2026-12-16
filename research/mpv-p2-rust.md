# mpv 内核 P2（Rust 侧）：画面几何命令

> 分支 `mpv-engine`；日期 2026-11-19；本文件对应 P2 的**后端新增命令**（`lib.rs` 里
> 「命令：画面几何」那一段）。**只改了 `src-tauri/src/lib.rs` 与本文件**：`ipc.rs` / `proc.rs` /
> `hostwnd.rs` 的既有逻辑一行没动，`Cargo.toml` 也不用改（没有新依赖 / 新 feature）。
> 前端（`src/index.html`、`src/native-*.js`）**尚未接线**，这批命令只按约定名字注册好。
>
> 依据：P1 交付说明 `research/mpv-p1-rust.md`、`research/mpv-migration-inventory.md` B1
> （`object-fit` 三档在 mpv 引擎里无解）、以及**随本机 mpv 构建分发的官方手册**
> `tmp/spike-embed/mpv/doc/manual.pdf`（v0.42 手册，下称「手册」）。

## 1. 新增命令一览

`generate_handler!` 已注册（名字就是前端契约，别改）：

| 命令 | 参数键 | mpv 属性 / 命令 | 归一化 | 语义 |
|---|---|---|---|---|
| `mpv_set_panscan(v: f64)` | `v` | `panscan` | 非有限值忽略；其余夹 0..1 | **cover（裁剪填满）**：1.0 放大铺满并裁掉溢出，0 恢复留黑边 |
| `mpv_set_aspect_override(aspect: f64)` | `aspect` | `video-aspect-override` | 非有限值忽略；`<= 0` → `"no"`；`> 0` → JSON 浮点 | **fill（拉伸填满）**：把画面强行拉成 `aspect`；0 恢复自动 |
| `mpv_set_video_rotate(deg: i32)` | `deg` | `video-rotate` | 吸附到 0/90/180/270 | 画面旋转（先加命令，前端未接） |
| `mpv_screenshot(path: String)` | `path` | `screenshot-to-file <path> video` | 空路径 → Err；路径 trim | 截图落盘（给以后做缩略图用） |

- 全部是 `async fn` + `crate::blocking::blocking()` 薄壳（与 P1 那批一致：Tauri 2 的 invoke
  共用一条串行通道，纯 IPC 调用也照样套壳）。失败一律 `Result<(), String>`，mpv 的错误原文
  直接给前端 toast；没有「静默吞成 Option」的路径。
- `mpv_status` 一类「永不 reject」的语义不适用于这批：属性写失败要报出来。
- 命令薄壳里没有真 mpv 可测（要 `AppHandle`），所以单测覆盖的是**纯归一化函数**，见 §6。

## 2. 参数语义（逐条）

### 2.1 `panscan`（cover）

手册原文：`--panscan=<0.0-1.0>` —— *"Enables pan-and-scan functionality (cropping the sides of
e.g. a 16:9 video to make it fit a 4:3 display without black bands). The range controls how much
of the image is cropped."*

- `1.0` = 一直放大到画面铺满窗口（哪一维先满就裁另一维），等价 CSS `object-fit: cover`。
- 只有在**画面比例 ≠ 窗口比例**时才有可见效果；比例一致时设不设都一样。
- Rust 侧必须先夹：mpv 对越界值不是静默夹紧，而是整个 `set_property` 失败（§4.1 实测）。
- 非有限值（NaN / ±INF）**忽略**（直接 `Ok(())`，不碰 mpv）：前端拖滑块/窗口最小化时算出
  NaN 不应该变成一条 toast 报错。

### 2.2 `video-aspect-override`（fill）

手册原文：`--video-aspect-override=<ratio|no>`，**特殊值**：

```
no:  use the method of the --video-aspect-method option (default)
 0:  disable aspect ratio handling, pretend the video has square pixels
     (deprecated, use --video-aspect-override=no --video-aspect-method=ignore instead)
-1:  strictly prefer the container aspect ratio
     (deprecated, use --video-aspect-override=no --video-aspect-method=container instead)
```

- `aspect > 0`：写 JSON 浮点数（比例，如 `1.7777778`）。mpv 会按这个比例把画面**拉伸**，
  再按 `keepaspect`（默认 yes）铺进窗口 —— 只要传的正好是宿主窗口的 `w/h`，画面就精确铺满，
  即 CSS `object-fit: fill`。**不用** `--keepaspect=no`：那个是「不管窗口多大都拉满」，
  窗口尺寸还得前端同步，反而多一个状态。
- `aspect <= 0`：写字符串 **`"no"`** 恢复自动。**不能写 0**（见 §3）。
- 合法上界：mpv 只接受 `(0, 10]`（§4.3 实测，`10.1` 起直接报错）。正常窗口比例最宽也就
  32:9≈3.56，够用；故意不做夹紧 —— 传超界值说明前端算错了，让 mpv 的报错透出来比静默
  夹成 10 好。
- 非有限值忽略（窗口最小化时 `w/h` 可能是 0/0 = NaN）。

### 2.3 `video-rotate`

手册原文：`--video-rotate=<0-359|no>` —— *"Rotate the video clockwise, in degrees. ……(The
rotation value is added to the rotation metadata, which means the value 0 would rotate the
video according to the rotation metadata.) When using hardware decoding without copy-back, only
90° steps work, while software decoding and hardware decoding methods that copy the video back
to system memory support all values between 0 and 359."*

- 归一化到 0/90/180/270：`rem_euclid(360)` 取正角，再吸附到最近的四分之一圈（正好在中点的
  ±45° 统一向上取整，这样 `-45°` 与 `315°` 这种同一角度必得同一结果）。
- 为什么不直接用 mpv 的 0..359：① 本应用 `--hwdec=auto-safe` 在 Windows 上大概率落到
  `d3d11va`（无 copy-back），那种路径只有 90° 步进能渲染；② mpv 对负数 / 360 **直接报错**
  （§4.2 实测），前端传 `-90` 或累加出 `360` 都会失败。
- `0` 的准确含义是「跟随文件自带的 rotation 元数据」，不是「绝对不转」—— 这正是想要的默认值，
  手机仓的软横屏也是用同一属性（`AndroidMpv.kt:226–236`）。
- 现在只加命令、不接前端，等以后做「画面旋转」。

### 2.4 `screenshot-to-file`

手册原文：*"Take a screenshot and save it to a given file. The format of the file will be guessed
by the extension …… The second argument is like the first argument to screenshot and supports
subtitles, video, window. If the file already exists, it's overwritten."*

- 第二个参数固定 **`video`**：只要画面，不带字幕/OSD（给缩略图用就该这样；`window` 会连
  黑边一起拍，`subtitles` 会把弹幕/字幕烧进去）。
- 空路径在发 IPC 之前就 Err（「截图路径为空」），其余错误原样透传。没加载视频时实测是
  `mpv 执行 screenshot-to-file 失败：error running command`。
- **路径会被 mpv 做属性展开**（手册：*"Like all input command parameters, the filename is
  subject to property expansion"*）：含 `%` 或 `${...}` 的路径会被改写。缩略图路径由前端从
  视频路径派生，正常不会命中；真命中时表现是文件写到别的名字或写入失败，错误会透传。
- **写文件是异步的**（手册：*"For normal standalone commands, this is always asynchronous,
  and the flag has no effect"*）：命令回 success 只代表截图被接单，不代表文件已经写完。
  前端若「截完立刻读/显示」，要容忍文件暂不存在（重试或直接让 `<img>` 失败重试）。

## 3. 为什么这么映射：cover / fill 各用哪个属性

mpv 里没有 CSS `object-fit`。三档的落法：

| 前端 `appSettings.fit` | CSS 语义 | mpv 侧做法 |
|---|---|---|
| `contain`（默认） | 保比例 + 留黑边 | `panscan=0` + `video-aspect-override="no"`（mpv 默认行为，不用动） |
| `cover` | 保比例 + 裁掉溢出 | `panscan=1.0` + `video-aspect-override="no"` |
| `fill` | 不保比例，拉满窗口 | `video-aspect-override=<窗口 w/h>` + `panscan=0` |

- **cover 用 `panscan`** 而不是 `video-zoom`：`panscan` 的放大上限天然是「刚好铺满」（放大到
  **任一维**填满窗口就停），不需要前端算缩放倍数；`video-zoom` 是 log2 任意缩放，算错就裁过头
  或留黑边。手册也明说两者差别就在这。
- **fill 用 `video-aspect-override`** 而不是 `keepaspect=no`：`keepaspect=no` 是「视频总是
  拉满窗口」，听起来更直接，但它把「窗口比例」这个状态交给 mpv 的窗口（我们的窗口是 Win32
  宿主子窗口，由 `mpv_set_video_rect` 摆），前端切 contain 回来还得记着复位；而
  `video-aspect-override` 是有确定数值的显式状态：`w/h` 就是 fill，`"no"` 就是 contain/cover，
  一次 set 搞定，也和前端 `videoPictureBox()` 已经算出来的矩形同源。
- 两个属性**互斥使用**（同一时刻只有一个非默认值），但 Rust 侧不强制：前端切档时把另一个复位
  就行，多一层状态机反而容易卡死。属性都是全局 option，**换片 / `mpv_stop` 不会自动复位**
  （和 `sid` 的黏性一样），所以前端必须在 `applyFitMode()` 和换片路径里主动重放当前档位。

## 4. 实测记录（mpv v0.42.0-101-gf92afa75c，2026-11-19 本机）

环境：`tmp/spike-embed/mpv/mpv.exe`（同目录有 `manual.pdf`）；用
`--no-config --no-terminal --input-ipc-server=\\.\pipe\<name> --idle=yes` 起无窗口 mpv，
PowerShell `NamedPipeClientStream` 发 JSON 行命令（探针脚本在 `tmp/p2-rust-probe/`，**不入库**）。
渲染对照用 `--vo=image`（把每帧写成 PNG，按 IHDR 读宽高）跑真片源
`tmp/p1/only43/only43.mp4`（**640x480，4:3**）。

### 4.1 `panscan` 越界不是夹紧，是整条失败

| 写入 | 回复 | 之后读回 |
|---|---|---|
| `0.42` | `{"error":"success"}` | `0.420000` |
| `1.0` | `{"error":"success"}` | `1.000000` |
| `1.5` | `{"error":"unsupported format for accessing property"}` | `0.420000`（保持原值） |
| `-0.5` | `{"error":"unsupported format for accessing property"}` | `0.420000`（保持原值） |

→ 前端滑块只要算出 `1.0000001`，不夹的话就是一条 toast 报错 + 档位没生效。所以
`normalize_panscan()` 先 `clamp(0.0, 1.0)`。

### 4.2 `video-rotate` 只收 0..359

| 写入 | 回复 | 读回 |
|---|---|---|
| `90` / `270` | success | `90` / `270` |
| `45` | success | `45`（接受并存储，但硬解无 copy-back 时渲染不出来，手册见 §2.3） |
| `-90` | `unsupported format for accessing property` | 保持原值 |
| `360` | `unsupported format for accessing property` | 保持原值 |

→ 必须模块内归一化，不能把 `-90` / `360` 丢给 mpv。

### 4.3 `video-aspect-override` 的合法范围是 `(0, 10]`

| 写入 | 回复 |
|---|---|
| `2.0` / `9.0` / `10.0` | success |
| `10.1` / `16.0` / `20.0` / `50.0` / `99.0` / `1e9` | `unsupported format for accessing property` |
| `0.05` / `0.01` / `0.0001` | success |
| `1e-9` | success，但读回 `0.000000`（32 位浮点下溢成 0 → 变成「方形像素」模式） |

### 4.4 `video-aspect-override` 写 0 到底是不是「恢复自动」——**不是**

**结论：恢复自动必须写字符串 `"no"`；写数字 0 不是自动，而是「关闭宽高比处理、按方形像素
显示」（手册 §2.2 的 deprecated 语义）。** 任务书里怀疑的这一点，实测站得住。

| 写入 | 回复 | 读回 | 实际含义（手册 + 实测） |
|---|---|---|---|
| （不写，初始） | — | `-2.000000` | 自动：按 `--video-aspect-method`（默认 container） |
| `"no"`（字符串） | success | `-2.000000` | **自动**（读回值与初始默认值完全相同） |
| `0`（数字） | success | `0.000000` | **不是自动**：关闭宽高比处理、按方形像素（deprecated） |
| `-1`（数字） | success | `-1.000000` | 强制用容器比例（deprecated），也不是自动 |
| `1.7778`（数字） | success | `1.777800` | 覆盖显示比例为 16:9 |
| `"16:9"`（字符串） | success | `1.777778` | 同上（字符串比例也接受，但我们只用数字） |

`get_property video-aspect`（旧别名）→ `property not found`：属性名只有
`video-aspect-override`（`--video-aspect` 只是命令行别名）。

**渲染侧对照**（`--vo=image` + 640x480 源，输出 PNG 尺寸）：

| 设置 | 输出尺寸 | 说明 |
|---|---|---|
| 不写（auto） | 640x480 | 原样 |
| `"no"` | 640x480 | 与 auto 完全一致 → `"no"` 确实是恢复自动 |
| `0` | 640x480 | 源本来就是方形像素，看不出差别（差异只在非方形像素片源上现形） |
| `1.0` | **640x640** | 画面被拉成正方形 → **拉伸确实生效，fill 可用这条路** |
| `"16:9"` | **853x480** | 拉成 16:9（480×16/9≈853） |

→ 所以 `aspect_override_value()` 里 `aspect <= 0.0` 统一返回 `json!("no")`：
0 按任务书是「恢复自动」，而 mpv 的 `0` 和 `-1` 都是**别的**（deprecated）语义，直接透传会让
「切回 contain/cover」的调用把画面搞成方形像素或强制容器比例 —— 这是个会静默出错的坑，
单测 `aspect_override_maps_zero_and_negatives_to_no` 钉住了它。

### 4.5 `screenshot-to-file` 可用

- 没加载视频：`{"error":"error running command"}`（错误透传路径已实测）。
- 加载真片源后 `screenshot-to-file <png> video`：`success`，PNG 落盘且尺寸与输出帧一致
  （§4.4 表格里每个 case 的「截图落盘 OK」都是这条命令写的）。`video` 模式不含字幕/OSD。

## 5. 代码位置（`src-tauri/src/lib.rs`）

- 纯归一化函数：`normalize_panscan()` / `aspect_override_value()` / `normalize_rotate()` /
  `screenshot_args()` —— 都是同步纯函数，不碰 Tauri / IPC，单测直接覆盖。
- 命令薄壳：`mpv_set_panscan` / `mpv_set_aspect_override` / `mpv_set_video_rotate` /
  `mpv_screenshot`，放在「命令：视频矩形」之后、「`app_version`」之前。
- 注册：`generate_handler!` 末尾加了一段带注释的 4 条（`// mpv 画面几何（P2）…`）。

## 6. 单测（`cargo test --lib`，不需要真 mpv）

| 测试 | 钉住的边界 |
|---|---|
| `normalize_panscan_clamps_and_ignores_non_finite` | `-0.5→0`、`1.0+ε→1.0`、`9.9→1.0`、`NaN/±INF→None`（= 忽略） |
| `aspect_override_maps_zero_and_negatives_to_no` | `0 / -0.0 / -1 / -1.5 → "no"`；正数必须是 JSON **数字**且值不变；非有限→`None` |
| `normalize_rotate_snaps_to_quarter_turns` | 0/90/180/270 原样；`360/720→0`；`450→90`；`-90→270`；`-270→90`；45° 中点向上取整且 `-45 ≡ 315 → 0`；`i32::MIN/MAX` 不 panic |
| `screenshot_args_trim_path_and_use_video_mode` | 3 个参数顺序正确、第三个必须是 `"video"`、路径 trim；`"" / 空格 / 制表符` 必须 Err |

## 7. 验证记录（2026-11-19 本机）

```
$ cargo check        →  Checking danmuku-video-player v1.3.1 (H:\Project\Bplayer\src-tauri)
                        Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.77s
                        （0 error / 0 warning：输出里没有 warning 行，逐行核对）

$ cargo test --lib   →  test result: ok. 96 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s
```

96 = P1 的 92 + 本次 4 条。新增 4 条都在 `lib.rs::tests`，不依赖真 mpv、不写临时文件。

## 8. 未验证项 / 留给后续

| 项 | 状态 | 说明 |
|---|---|---|
| 真实窗口里的 cover/fill 观感 | **未验证** | 本次只验到属性接受 + 输出帧几何（`--vo=image`）。`panscan` 的可见裁剪要求「窗口比例 ≠ 画面比例」，无窗口探针里两者总相等，所以看不到裁剪；`aspect-override` 的「正好铺满宿主窗口」也要等前端按 `w/h` 传值后实跑 |
| 与前端接线 | 未做 | 本路只加命令。`applyFitMode()` / 换片 / 全屏时要记得重放当前档位（属性是全局的，不随片复位） |
| `panscan` 与 `aspect-override` 同时非默认 | 未测 | 设计上互斥（cover 只设 panscan、fill 只设 aspect）。若两档切换时漏复位，行为未实测 |
| 硬解下的旋转 | 未验证 | 只验了属性接受度；`d3d11va` 无 copy-back 时 45° 是否真的不渲染，未在真实解码链路上看 |
| `mpv_screenshot` 真实路径 | 部分 | 命令成功/失败语义已验；**中文 / 空格 / 含 `%` 的路径**、以及「命令返回后文件是否已写完」未测（手册说写盘是异步的） |
| DPI / 多显示器 | 未验证 | fill 的比例来自前端算的矩形（物理像素），比例与 DPI 无关，但全屏切换后的重放顺序依赖前端 |
| `AGENTS.md` 更新 | 未做 | 与前端那路并发编辑会冲突，留给收尾统一补命令清单 |
