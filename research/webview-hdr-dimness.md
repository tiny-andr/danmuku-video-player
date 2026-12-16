# WebView2 / Chromium 的 HDR 画面为什么偏暗

- 日期：2026-12-16
- 仓库：`H:\Project\Bplayer`，基线 `main` `16c9fa6`（v1.3.6 release）
- 测试机：Intel UHD Graphics 770（核显，无独显）；当前桌面输出为 SDR 2560×1440
- 片源：`Oppenheimer.2023.IMAX.BluRay.2160p.Dovi.HDR.x265.DDP.5.1-MTeam.mkv`
- 结论先行：**main 的 HDR 偏暗不是解码失败、不是 WebView2 版本旧，也不是缺一个颜色旗标或插件；它是 Chromium 在向 SDR 桌面出图时固定执行的 HDR→SDR tone mapping 结果。** 在当前 WebView2 的页面/插件层改不了这条曲线。

## 1. 片源与解码都没问题

ffprobe 信息：

| 项 | 值 |
|---|---|
| 视频 | HEVC Main 10，yuv420p10le，3840×2160，23.976 fps，约 31.08 Mbps |
| HDR | BT.2020 / PQ；Dolby Vision configuration `profile 8, bl+RPU`（dv_bl_signal_compatibility_id=1） |
| 音频 | E-AC-3 5.1，640 kbps |
| 字幕 | 多条内嵌 PGS / SubRip |
| 时长 / 大小 | 10822.187 s / 42,042,571,812 bytes |

main 在 WebView2 中播放时：

- `<video>` 的 `videoWidth/videoHeight = 3840×2160`，`readyState=4`，无 `error`。
- 约 60.04 s 时 `getVideoPlaybackQuality()`：`totalVideoFrames=1443, droppedVideoFrames=0, corruptedVideoFrames=0`。
- `new VideoFrame(video)` 为 3840×2160，`colorSpace = { matrix: bt2020-ncl, primaries: bt2020, transfer: pq }`，即交给合成器的仍是 PQ/BT.2020 帧。
- WebCodecs `VideoDecoder.isConfigSupported` 对 `hvc1.2.4.L150.B0` / `hev1` 返回 supported，偏好硬解。

所以 main 能硬解 4K HEVC Main10 + DoVi P8，也没有丢帧。画面变暗发生在解码之后、呈现到 SDR 桌面之前。

## 2. 实际亮度差多少

### 测法

1. main 用 release exe + WebView2 CDP 远程调试启动，打开上面的片源，暂停在 `currentTime = 60.0`；临时隐藏页面上的弹幕和控制条，只留视频画面。
2. mpv 用独立进程播放同一片源，参数保持 mpv-engine 的现有画面设置（`--gpu-api=d3d11 --hwdec=auto-safe --hdr-compute-peak=no --tone-mapping=bt.2446a --scale=bicubic`），`--start=60 --pause`，`sid=no` 关闭字幕，`time-pos=60.0`。
3. 都在同一台机器的 SDR 桌面上抓像素（2560×1440 桌面），裁出真正的视频画面，计算 8-bit RGB 的 `Y = 0.2126R + 0.7152G + 0.0722B` 分布。

注意：main 的测试截图是在窗口 1624×961、视频区 1590×801、`object-fit: contain` 后实际画面 1424×801 时抓的；mpv 的 1624×913 是窗口客户区去掉上下各 24 px 黑边后的结果。两边的画面内容位于同一时间点，场景一致。

### 结果

| 播放器 / 出图路径 | mean RGB | 平均 Y | p50（暗部） | p90 | p99（高光） | 最大 RGB |
|---|---|---:|---:|---:|---:|---|
| main · WebView2 149 实际屏幕 | 39.90, 17.79, 1.92 | **21.39** | 6.3 | 62.7 | 180.1 | — |
| Chrome 158 独立窗口 · 实际屏幕 | 40.11, 18.28, 2.46 | **21.78** | 6.6 | 62.5 | 180.7 | 255, 236, 187 |
| mpv 0.42 · `bt.2446a` · 实际屏幕 | 71.98, 35.98, 7.42 | **41.59** | 27.1 | 88.4 | 199.9 | 255, 244, 206 |

- main 画面平均亮度约为 mpv 的 **0.51 倍（mpv 约 1.94×）**；暗部 p50 只有 mpv 的约 1/4。
- 这不是“稍微暗一点”：mpv 更亮、红橙更饱和，main 的暗部和中低亮度被整体压低，且高光没有大面积 clip（main 屏幕最大通道约 255？——屏幕抓图有窗口/抗锯齿影响；内部 canvas 最大约 R195/G174/B138，未到 255）。肉眼和数值都指向两条不同的 tone mapping 曲线。
- mpv 抓图时仍显示着内嵌 PGS 字幕（只占少量像素），后续关字幕后用 mpv 自带的 `screenshot-to-file` 导出窗口图，平均 Y=33.35、p50=18.2、p99=195.0；仍显著高于 main。**屏幕实际输出**（Y=41.59）高于 mpv 自己导出的 PNG（Y=33.35），说明不能拿 mpv 的 `screenshot-to-file` 和 main 的屏幕抓图直接混比。本报告的主表两边都采用实际屏幕/合成器输出。

### 抓图口径的坑

- 在 WebView2 149 页面里用 3840×2160 的 2D canvas `drawImage(video)` 读回，得到平均 Y=15.38、p50=3.6、p99=137.3；但同一个窗口的实际屏幕抓图以及 CDP `Page.captureScreenshot` 都是 Y=21.39、p50=6.3、p99=180.1。**页面 canvas 的读回值低于合成器真正上屏的值**，不能把 canvas 读回当成屏幕亮度。
- mpv 同样有口径差：`screenshot-to-file` 导出 Y=33.35，但实际桌面抓图是 Y=41.59。
- 因此比较“看起来有多亮”必须用同一层级的输出：要么两边都抓实际屏幕，要么都用 CDP/合成器输出；不要一边用 canvas/自截图、另一边用屏幕抓图。

## 3. 不是 WebView2 版本太老

- Bplayer 实际加载的是 `C:\Program Files (x86)\Microsoft\EdgeWebView\Application\149.0.4022.80\msedgewebview2.exe`，crashpad 注解 `chromium-version=149.0.7827.156`，不是系统里另一个 154 版本。
- 本机还有 `C:\Windows\System32\Microsoft-Edge-WebView` 的 154.0.4258.62（部分系统组件使用），以及 **Chrome 158.0.8127.108**、Edge 159.0.4402.55。
- 用 **Chrome 158 可见窗口**播放同一文件的同一时间点（独立测试页 `edge-test.html`），实际屏幕抓图的平均 Y=21.78、p50=6.6、p90=62.5、p99=180.7，和 WebView2 149 的 21.39 / 6.3 / 62.7 / 180.1 几乎一致。**更新到 Chromium 158 级别的行为没有把 HDR 变亮。**
- 在 Edge 159 无头窗口里，分别用 `--force-color-profile` 的默认、`srgb`、`hdr10`、`scrgb-linear`、`display-p3-d65`、`rec2020` 测同一帧，canvas 读回全都是 meanRGB=(45.33,16.22,1.85)、Y=21.37、p50=7、p90=60、p99=180.2：**这些颜色旗标没有改变 tone mapping 输出。**
- 反而要小心：WebView2 Runtime 154.0.4258.37+ 有公开回归——在支持 HDR 的宽色域显示器、Windows HDR 关闭（SDR 模式）时，所有 WebView2 应用会出现整体偏黄/暖色；开启系统 HDR 才恢复中性（[WebView2Feedback #5734](https://github.com/microsoft/WebView2Feedback/issues/5734)，对应 Chromium issue 566216548）。不能把“升级 runtime”当修复方案。

## 4. Chromium 这条曲线做了什么

以下机制来自第三方对 Chromium/Skia 的逆向记录，不是微软官方文档；但它能解释实测现象。

Chromium 的 Canvas2D 在 HDR 帧转 SDR 时走 `ui/gfx/tone_map_util.cc` → Skia `skhdr::Metadata::makeToneMapColorFilter` / `src/codec/SkHdrAgtm.cpp`。按公开分析（Chrome 152 的 Canvas2D 路径）：

1. 以 **HDR 参考白 203 nits** 为基准，把 PQ 线性化（`nits / 203`）。
2. 没有 AGTM 元数据时使用 Reference White Tone Mapping Operator（RWTMO，SMPTE ST 2094-50 Annex C）。
3. 对 1000-nit 峰值内容，baseline headroom `H = log2(1000/203)`，SDR 输出 target headroom = 0，参考白增益 `y_white = 1 − 0.5·min(H / log2(1000/203), 1)` → **参考白约只有 SDR 白的一半光**，对应 sRGB 约 188 的代码值。
4. 通过 Bézier shoulder 压高光，做 BT.2020→BT.709，再裁进 sRGB。

这解释了为什么：

- HDR 画面里的“白”被放到比 HTML 白暗得多；电影里大量中低亮度内容被进一步压暗。
- 同一场景旁边放一个白色 HTML 元素，白元素反而比 HDR 视频里的白还亮——这是 Chromium 有意的“相对参考白”策略，不是解码错误。
- 外部网页能拿到的只是 tone-map 之后的 SDR 帧；滤镜只能二次处理已经丢失的暗部/高光。

参考资料：[celesta handoff — HDR video in SDR compositions (2026-10-16)](https://github.com/mika-f/celesta/blob/582222d9606570d6b8f92d2b4f7a41e7b52acd34/docs/handoff/2026-10-16-hdr-video-import.md)。该文档测的是 Chrome 152 的 Canvas2D 路径；`<video>` 元素的屏幕合成路径细节可能不同，但实测结果同样表现为“固定 HDR→SDR 压低”（见第 2 节）。

本轮测试环境是 **SDR 输出**（mpv 的 `target-params` 为 bt709 / gamma2.2；系统桌面为 2560×1440 SDR）。没有在真正开启 Windows HDR 的显示器上复测 Chromium 的 HDR 直通路径；如果显示器支持且系统 HDR 打开，Chromium 可能不再走这条 SDR tone map，这属于另一个待验证条件。

## 5. 外挂插件 / CSS 滤镜能不能修

### 5.1 CSS 滤镜试算

在真实的 WebView2 149 页面里用离屏 2D canvas：`ctx.filter = <滤镜>; ctx.drawImage(video, 0, 0, 960, 540)`，读回统计（没有把滤镜真的挂到可见 `<video>`；只是验证滤镜曲线能否把分布拉近 mpv）：

| 滤镜 | 平均 Y | p50 | p90 | p99 |
|---|---:|---:|---:|---:|
| 无（WebView2 canvas 读回口径） | 15.36 | 3.6 | 45.8 | 136.9 |
| `brightness(1.6)` | 24.10 | 5.4 | — | 216.6 |
| `brightness(1.8)` | 26.74 | 6.1 | — | 236.6 |
| `brightness(2.0)` | 29.70 | 7.3 | 91.4 | 237.3 |
| `brightness(2.2)` | 31.68 | 7.5 | 100.1 | 239.4 |
| `brightness(1.8) contrast(1.1) saturate(1.1)` | 22.99 | 0.4 | 78.4 | 236.6 |
| `brightness(2.0) contrast(1.1) saturate(1.15)` | 25.53 | 0.9 | 89.3 | 236.6 |
| `brightness(2.0) saturate(1.2)` | 29.86 | 7.5 | 92.7 | 236.6 |
| （参考）mpv `bt.2446a` 自截图无字幕 | 33.35 | 18.2 | 80.7 | 195.0 |

- `brightness(2.2)` 可以把平均值从 15.36 拉到 31.68，接近 mpv 的 33.35；但暗部中位数只有 **7.5 vs 18.2**，高光 p99 却被推到 **239.4 vs 195.0**。
- 也就是：亮度乘法只把中间调和亮部一起推高，暗部仍然没有抬起来，高光却先开始 clip。`contrast` 只会把低端继续压黑。
- 真正的修复需要在 tone mapping 之前拿到原始 HDR 帧，自己在线性光/PQ 里做曲线（例如 WebCodecs + WebGL/WebGPU shader），然后自己画视频、字幕和弹幕层。那已经是一个新的渲染器，不是 `<video>` 外面的插件，且要承担 4K 全屏 shader 的额外 GPU 开销；本报告不认为这是当前 Bplayer 的可行低成本路线。

### 5.2 那“插件”有没有别的入口

- WebView2 的浏览器旗标（`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`）在测试里没有改变这条曲线；Microsoft 也把 browser flags 定位为测试/诊断用途，不是稳定产品 API。
- WebView2/Chromium 没有公开“设置 HDR→SDR tone mapping 曲线”的 WebView2 API 或网页 CSS 属性。
- Windows 的“强制 HDR / SDR 白电平”属于系统显示设置层面，不是播放器插件；而且只对支持 HDR 的显示器有意义。当前这轮没有在开启系统 HDR 的显示环境复测。

## 6. 反向观察：mpv 自己的预设也不是“调一下就对上了”

为了确认是不是只差一个 mpv 选项，同一帧暂停、同分辨率比较（此处是 **mpv `screenshot-to-file` 无字幕窗口图** 与 **main 2D canvas 读回缩到 1624×913** 的统计；两边都不是屏幕实际值，只用于看曲线形状）：

| mpv tone mapping（target-peak=auto） | 平均 Y | p50 | p90 | p99 |
|---|---:|---:|---:|---:|
| `bt.2446a`（当前） | 33.35 | 18.2 | 80.7 | 195.0 |
| `clip` | 21.94 | — | — | — |
| `gamma` / `mobius` | 23.41 | — | — | — |
| `bt.2390` | 25.08 | — | — | — |
| `spline` | 28.62 | — | — | — |
| `hable` | 30.24 | — | — | — |
| `st2094-40` | 30.12 | — | — | — |
| `reinhard` | 30.57 | — | — | — |
| main canvas 读回（缩到 1624×913） | 15.38 | 3.6 | 45.9 | 137.4 |

再扫 `target-peak`（保持 `bt.2446a`）：100 nit→Y36.46、120→35.83、150→35.06、auto/203→33.35、300→28.45、400→25.20、500→22.89、600→21.15、800→18.63、1000→16.88。把 target-peak 拉到 1000 时平均 Y 接近 main canvas 的 15.38，但分布变成 p50=8.9 / p90=39.5 / p99=110.9，仍然既不如 main 的暗部那么黑，也不如 main 的高光那么强（main canvas p50=3.6 / p90=45.9 / p99=137.4）。

`hdr-reference-white` 设成 100/150/203/300/400/auto 时，SDR 输出完全没变（全都是 Y=33.35）；`target-colorspace-hint=source-dynamic` 才可能走 Dolby Vision 的动态 metadata 路径，但这属于 mpv 输出 HDR 的路径，不是把 SDR 桌面调亮。

结论：**mpv 和 Chromium 是两套不同的 tone mapping 设计，不是同一个算法的一组预设差一格**。想要 main 的“暗一点”可以调 mpv 的 target-peak 往下压，但形状仍不一样；反过来想在 main 上变成 mpv 的亮度和暗部层次，没有现成开关。

## 7. 对 Bplayer 选型的含义

1. **HDR 颜色正确性与弹幕卡顿是绑在一起的两个独立问题**：
   - main（WebView2 单内核）能让视频和弹幕在同一个 Chromium 合成器里，4K HDR 弹幕不会出现“透明 WebView2 叠在 mpv 子窗口上”的 GPU 竞争问题；代价是 HDR 被固定 tone-map 得偏暗。
   - mpv 内核的颜色/亮度更接近用户想要的效果；但弹幕要由 mpv 画或透明 WebView 叠在 mpv 上。之前的实验已经显示 libass 画弹幕只能跟着 24fps 源帧更新，透明 WebView 叠 mpv 又会回到抢 GPU 的卡顿。
2. **按片源规格分流（HDR→mpv、SDR→main）技术上能做，但它不是“两个问题都解决”**：
   - 分类要按传输函数/元数据（PQ、HLG、DoVi 等），不能只看 10 bit；10bit 也可以是 SDR。
   - SDR 片走 main 大概率没问题（本次没有单独实测 SDR 的 `MR.BONE`，这是范围边界；它的输出不经过 HDR→SDR tone map，风险主要在普通硬解能力）。
   - HDR 片走 mpv 时，UI 和弹幕仍需从透明 WebView 叠在 mpv 宿主窗口上，等于回到原先那套架构：HDR 4K（Oppenheimer、Interstellar 这类）的弹幕卡顿会回来。分流只是把“偏暗”换成了“HDR 片弹幕回到抢 GPU”。
   - 此外要维护两套视频/音频/字幕/拖动/倍速/全屏/弹幕定位路径，成本不低。
3. **当前可验证的选项**：
   - 如果主要看 SDR：把 main 当唯一播放内核最省心；不要为 HDR 偏暗给 `<video>` 叠 CSS 滤镜。
   - 如果最在意 HDR 电影的正确观感：接受 mpv 作为 HDR 或唯一播放内核，同时接受弹幕问题另案解决；或者等/测“系统 HDR 开启”下 Chromium 是否能走 HDR 输出。
   - 不建议：升级 WebView2 到 154 指望变亮（反而有 SDR 模式偏黄回归）；或写一个“外挂插件”试图在页面层修 HDR 亮度。

## 8. 复现材料与命令

临时实验资产在 `H:\tmp\bplayer-hdr-audit\`（**不入库**，系统清理可能删除；核心结论与数字已写在本报告）：

| 文件 | 用途 |
|---|---|
| `main_hdr_60.png` / `main_hdr_60_clean.png` | main 60s 屏摄，带弹幕 / 隐藏弹幕与控制层 |
| `main_cdp_videorect.png` | CDP 对 main 页面视频区域截图（与屏幕统计一致） |
| `main_canvas_60.png` | WebView2 页面内 2D canvas `drawImage(video)` 4K 读回（仅用于说明读回口径差） |
| `mpv_hdr_60.png` / `mpv_shot_window.png` | mpv 60s 屏摄 / mpv 自带无字幕窗口导出 |
| `edge_159_headless_page.png`、`chrome_158_visible_desktop.png`、`chrome_vis_video.png`、`chrome_vis_crop.png` | Chrome 158 / Edge 159 对照 |
| `edge-test.html` | 本地 HDR 测试页（`<video>` + 960×540 统计） |
| `cdp-eval.mjs`、`cdp-shot.mjs`、`mpv-query.mjs`、`mpv-cmd.mjs`、`stats.py`、`winlist.py` | CDP 查询/截图、mpv IPC 查询/命令、统计与窗口枚举 |
| `mpv-tm\`、`mpv-tm\tp_*.png`、`mpv-tm\rw_*.png` | mpv tone-mapping 与 target-peak 扫描输出 |
| `mpv-src\options.rst` | 下载的 mpv 0.42 master 选项文档（target-peak / hdr-reference-white 等） |

### 最小复现步骤

1. 启动 main（release）并开启 WebView2 调试端口，打开片源：
   ```powershell
   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'
   Start-Process 'H:\Project\Bplayer\src-tauri\target\release\danmuku-video-player.exe' --open '<Oppenheimer...mkv>'
   ```
2. 通过 `http://127.0.0.1:9333/json` 找到页面，CDP 执行 `document.querySelector('video').pause(); document.querySelector('video').currentTime=60;`。需要干净画面时临时注入 `<style>` 隐藏 `.art-danmuku,.art-subtitle,.art-controls,.art-mask,.art-loading,.art-notice,.art-poster,.art-mini-progress-bar,.art-layer-show::after`，测完删除。
3. 启动独立 mpv（同一片源）：
   ```powershell
   & 'H:\Project\Bplayer\src-tauri\resources\mpv\mpv.exe' `
     --no-config --no-terminal --force-window=yes --osc=no --osd-level=0 `
     --gpu-api=d3d11 --hwdec=auto-safe --hdr-compute-peak=no `
     --tone-mapping=bt.2446a --scale=bicubic --start=60 --pause --keep-open=yes `
     --geometry=1624x961+232+89 --input-ipc-server=\\.\pipe\bplayer-hdr-audit `
     '<Oppenheimer...mkv>'
   ```
   通过 IPC `set_property sid no`、`set_property time-pos 60.0`；`mpv-query.mjs` 可核对 `time-pos=60.0`、`tone-mapping=bt.2446a`、`target-params` 是 bt709/gamma2.2。
4. 在 SDR 桌面 2560×1440 上用桌面抓屏，裁出各窗口真实视频区域（main 的 object-fit contain 画面为 1424×801，mpv 客户区去掉 24px 上下黑边为 1624×913），用 `stats.py` 计算 Y 分布。
5. 版本对照：Chrome 158 可见窗口打开 `edge-test.html`（独立 profile、允许本地文件访问），等 `loadedmetadata` 后 seek 到 60 并在 `seeked` 后暂停，再抓桌面；Edge 159 无头只用于验证颜色旗标。

### 备注

- 测试过程中 main 窗口被用户调整过大小/移动过；最终报告用同一时间点、同尺寸视频区域统计，窗口位置不影响图像像素。实际屏幕抓图前后最好重新读取窗口矩形，不要复用旧坐标。
- 本轮没有修改仓库代码，也没有提交；报告为唯一新增文件。测试用 Bplayer 已恢复播放并移除临时样式，独立 mpv 已关闭。

## 9. 参考

1. celesta handoff（2026-10-16，Chrome 152 Canvas2D HDR→SDR 逆向记录）：  
   https://github.com/mika-f/celesta/blob/582222d9606570d6b8f92d2b4f7a41e7b52acd34/docs/handoff/2026-10-16-hdr-video-import.md
2. WebView2Feedback #5734（WebView2 154 在 HDR-capable 屏 SDR 模式发黄）：  
   https://github.com/microsoft/WebView2Feedback/issues/5734
3. Chromium issue 40229945（HDR / tone mapping 元数据相关）：  
   https://issues.chromium.org/issues/40229945
4. Microsoft Learn — WebView2 browser flags（测试/诊断用途说明）：  
   https://learn.microsoft.com/microsoft-edge/webview2/concepts/webview-features-flags
5. mpv manual（`--target-peak`、`--hdr-reference-white`、`--target-trc`、`--target-colorspace-hint` 等）：  
   https://mpv.io/manual/master/
