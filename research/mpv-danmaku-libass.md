# mpv 原生绘制弹幕可行性实验（libass / osd-overlay）

> 分支 `exp/danmaku-mpv-libass`（从 `mpv-engine` 的 `de74007` 新建）；日期 2026-12-15。
> 本文只记录**最小实验**，不改产品代码、不提交。所有探针脚本与抓帧都在
> `H:\tmp\bplayer-libass-exp\`（临时资产，不入库）。

## 1. 问题与测试环境

前三条路线（CSS 动画、JS 驱动 DOM、单 Canvas）都没有解决卡顿；Canvas 原型把整张透明
WebView2 图层藏起来后网页 rAF 从 50 回到 160fps，说明瓶颈是**透明 WebView2 每帧整体合成**
与 mpv 抢 GPU。本轮验证“让 mpv 自己把弹幕画进输出前同一帧”的 libass 路线。

| 项 | 值 |
|---|---|
| mpv | `v0.42.0-101-gf92afa75c`（release 资源里的同一份），libplacebo `v7.398.0`，FFmpeg `N-129046` |
| GPU | Intel UHD 770（无独显） |
| 片源 | 《星际穿越》4K HDR HEVC 10bit，`D:\12TB旧文件\HC320NFS\nas14Tbackup\电影院\星际穿越\Interstellar.2014.IMAX.Bluray.2160p.HDR.x265.DTS-HD.MA.5.1.2Audio-MTeam.mkv`（36.7 GB） |
| 弹幕 | 同名 XML，20,789,599 bytes；位置 3691s 附近 10s 窗口内有 175 条，其中 152 条滚动 |
| 输出 | 2560×1440，165 Hz 显示器，mpv 独占全屏（测试时 `--mute=yes`，直接启动 mpv，不经 Tauri） |
| 基线参数 | 完整保留现有启动参数：`--hwdec=auto-safe --gpu-api=d3d11 --hdr-compute-peak=no --tone-mapping=bt.2446a --scale=bicubic` 等；解码为 `d3d11va` |
| OSD 负载 | 27 行 ASS 事件（`\an7\pos(x,y)\fs30\bord1.5\shad0`），颜色/描边/中文渲染正常；为了顶部 118px 抓帧能检测到位移，27 行放在 3 条水平基线上重叠排列（测试局限见 §4） |
| 测量 | ① ffmpeg `ddagrab` 抓屏到 raw gray，逐帧比较大像素差算“屏幕上真正不同的画面数”；② `Get-Counter '\GPU Engine(*)\Utilization Percentage'` 采 `engtype_3d`；③ mpv `frame-drop-count` / `vo-delayed-frame-count` / `time-pos` |

## 2. 三条 libass 通路的实测结果

### 2.1 `osd-overlay` 的 ASS 时间标签：完全不计时

- 先试 `ass-events` 数据里写 `Dialogue` 行 → 不显示；正确格式只要每行事件正文（不带 `Dialogue:`），
  弹幕立刻出现在屏幕上，中文、颜色、字号、描边、`\pos` 都正常。外部 OSD 不受普通字幕样式影响，
  断开 IPC 连接后 mpv 自动移除该 sender 的 overlay。
- 但 `{\move(x1,y,x2,y)}` / `{\t(...)}` **不会动**：
  `sub/osd_libass.c` 的 `append_ass()` 调 `ass_render_frame(..., 0, &ass_changed)`，渲染时间恒为 0；
  `osd-overlay` 文档也写明 ASS 的 timing 标签被忽略（mpv issue #8086 讨论过）。
- 结论：要让 OSD 弹幕滚动，必须由外部（前端/宿主）持续按时间重发每帧坐标，mpv 只负责把当前
  快照栅格化并叠加。

### 2.2 `secondary-sid` 挂真实 ASS 动画：24fps 硬上限

- 生成一份独立 ASS 弹幕轨（`BplayerDanmaku`，滚动条目用 `\move`，另有 `\pos` 的顶部/底部条目），
  mpv 启动时用 `--sub-auto=no`，运行时 `sub-add` 进来，设 `secondary-sid`，同时另挂一份 PrimaryTest SRT。
- 结果：`\move` 真的会动，与普通 SRT 字幕**同时显示**；`secondary-sub-ass-override=no` 下主字幕样式
  （颜色/字号/描边）不会串到弹幕，两条轨道样式互不影响；顶部/底部 `\pos` 也正常。
- 但滚动动效**只在源视频帧率更新**：60fps 抓顶部区域，带 ASS 弹幕播放时只有 **23.1 个不同画面/秒**
  （等于片源 23.976fps）；mpv `estimated-vf-fps` 23.976，丢帧 0。此时 mpv 3D 平均 58.4%、与无弹幕
  基线 58.4% 持平——libass 动画本身几乎不增加代价，但也不会超过视频帧率。
- 源码确认：`player_video.c:1260-1263` 把 OSD 强制到视频帧 PTS；
  `sub/sub.c` 对内部/次级字幕按视频帧的 pts 取位图（`sub_get_bitmaps(..., video_pts)`），
  所以 `interpolation=yes` 插帧也不会产生更密集的 ASS 重绘。实机：原生 165Hz + interpolation=yes
  时 60fps 抓帧仍只有约 17–23 个变化/秒，`vo-delayed-frame-count` 反而上升，GPU 约 78%。
- 结论：想靠 ASS 自身 `\move` 得到 60fps 滚动，在本机 24fps 片源上**做不到**。

### 2.3 外部 60Hz 重发 `osd-overlay` + `display-resample`：GPU 顶到约 42fps

这是唯一可能突破源帧率的 libass 通路。`--video-sync=display-resample` 下 VO 会对同一视频帧
重复 `draw_frame`（`num_vsyncs>1`），每次都会重新 `osd_render` + 上传 overlay 纹理；
`osd-overlay` 的 ASS 渲染时间恒 0，所以外部每 16.7ms 重发一份新 `\pos` 快照可以被重复帧画出来。

Node 脚本以 **60.2Hz** 发 `osd-overlay`（ASS 绝对坐标按墙钟 330px/s 移动，27 行），同时抓屏 + 采 GPU：

| 配置 | 抓帧方式 | 画面变化率 | GPU（mpv 3D / 全适配器 3D） | mpv 丢帧 / delayed |
|---|---|---:|---|---|
| `display-fps-override=60`，interpolation=no，合成文本 | 60fps | 24.9–28.5/s | 76%（60fps 抓帧下只有一个活跃样本，采样错位） | 0 / 0→45 |
| `display-fps-override=60`，interpolation=no，合成文本 | 120fps | 42.1/s | 稳态 ~71% / ~87% | 0 / 34（3.46s） |
| 原生 165Hz，interpolation=no，合成文本 | 120fps | 42.5/s | 稳态 ~70% / ~86%（3 个活跃样本：36→68→70，首样本含爬坡） | 9 / 37（3.25s） |
| 原生 165Hz，interpolation=no，**27 条真实弹幕文本**（3691s 窗口） | 120fps | **41.4/s** | 稳态 ~70% / ~86–87% | 13 / 38（3.34s） |
| 旧 `vo=gpu`，override=60，interpolation=no | 60fps | 22.0/s | mpv 3D ~80.6% | 1 / 77（15s） |

要点：

- **只看 60fps 抓帧会低估**：真实屏幕上 OSD 更新时间不均匀（120fps 抓帧下变化间隔分布为
  1–5 个抓帧周期，即约 8–42ms，偶尔到 67ms），在 60Hz 采样下会被“漏拍”成约 25/s。
  120fps 抓帧显示真实的不同画面数约 **41–42/s**；`display-fps-override=60` 的原生 165Hz 显示器
  并无改善，仍是 ~42/s。
- **每个新增 OSD 帧的代价约 16–17ms GPU 时间**：synthetic 与真实文本结果接近（42.5 vs 41.4/s），
  真实 27 条并没有更慢，说明此时更接近 GPU 侧整帧渲染/合成受限，而不是 libass 中文字形栅格化。
- **为什么到不了 60**：mpv 自己的 3D 利用率已约 70%，全适配器 3D 约 86–87%；剩余空间约 14%。
  42fps × 16.7ms ≈ 700ms/s，若 60fps 需要约 1000ms/s，即 mpv 要吃满 100% 且其他进程不抢 GPU，
  实际不可达。`--vo=gpu` 更慢。
- **为什么 `display-resample` 的 `num_vsyncs` 不是 60fps 保证**：源码 trace 显示 165Hz 原生时
  24fps 帧分到 `vsyncs=2/3`（虚拟 60Hz 时）或 `vsyncs≈7`（原生 165Hz 时），但
  `vo_gpu_next` 每次重绘仍要 `pl_render_image_mix`；变换后的色调映射/缩放缓存无法在
  overlay 变化的重复帧间免掉整帧渲染成本（实测每新增一帧 ~16.7ms）。
  源码位置：`player_video.c:850-965`（display-sync 调度）、`vo.c:921-1071`（重复 draw）、
  `video_out_vo_gpu_next.c:1368-1379, 1666-1774`（`cache_frame`/`update_overlays`/`pl_render_image_mix`）、
  `sub_osd.c:365-428`（`osd_render` 每次调用）、`sub_osd_libass.c:663-685`（外部 ASS 固定时间 0）。

## 3. 结论（本轮）

1. **`osd-overlay` + ASS 计时**：不能自行动画，不受理 `\move` 时间轴，必须外部每帧重发。
2. **`secondary-sid` + ASS `\move`**：样式和语法都能正确工作，也能与普通字幕双轨共存，但最多
   **24fps**（严格跟片源 PTS），达不到顺滑目标。
3. **外部每帧重发 `osd-overlay` + `display-resample`**：在本机 UHD770、4K HDR、27 行同屏下，
   上限约 **41–42 个不同画面/秒**，且间隔 8–33ms 不稳；GPU 全适配器 3D 已 86–87%。
   **libass 路线在本机 4K HDR 下不能提供 60fps 的滚动弹幕**；真实弹幕文本与合成文本差异不大，
   说明瓶颈主要在 GPU 整帧重复渲染，而非字形栅格化。
4. 因此**不建议把 libass 方案接进产品**，也不应改用旧的 `vo=gpu`（更差）。这是一条经实测否决的
   路线，而不是写法/参数还没调对。

## 4. 测试局限

- 抓取区域是屏幕顶部 2560×118，OSD 27 行放在 3 条基线上重叠；真实弹幕是 27 条分散在不同
  车道，字形更多样、更宽。但真实文本 27 条与合成文本的更新率差不到 1fps（41.4 vs 42.5），
  主要结论（GPU 上限约 42fps）对文本复杂度不敏感。
- 测试用独立的 `mpv.exe` 直接播放（`--fullscreen --mute=yes`），没有走 Tauri 宿主与 WebView2；
  WebView2 透明层若同时存在只会额外抢 GPU，不会让上限更高。没有测试 1080p/非 HDR 片源。
- GPU 采样 1 秒间隔、3 秒窗口只有 3 个样本，首样本含启动爬坡；稳态读数为 mpv ~70%、
  全适配器 ~86–87%。更精细的帧呈现时间戳（PresentMon/ETW）未采，但 120fps 抓帧 + GPU 利用率
  已足以判断 60fps 不可达。
- 未做暂停/拖动/倍速/换片/全屏切换的产品级验证——在性能上限已被否决的情况下没有继续投入。

## 5. 后续候选（未开始，按约定先等用户决策）

- **原生 D2D/D3D/DirectComposition 弹幕叠加层**：绕开 WebView2 的整窗透明合成，用原生小窗口/交换链
  只画文字并尽量只更新脏区；需要新的最小原型，同样用 120fps 抓帧 + GPU 3D + mpv
  `frame-drop-count`/`vo-delayed-frame-count` 验收，不能退回 Chromium 播视频。
- **libmpv render API 自控合成**：在宿主内用 libmpv 渲染视频纹理，再把视频与弹幕合成到同一 swapchain；
  工作量更大，属于最后手段。
- 是否接受约 40fps 的 libass 兜底，也应由用户决定（本轮数据不支持把它当作 60fps 方案）。

## 6. 临时资产索引

所有脚本/抓帧：`H:\tmp\bplayer-libass-exp\`。主要文件：
`probe-overlay-live.mjs`、`probe-secondary.mjs`、`probe-displayresample-osd.mjs`、
`probe-hires-osd.mjs`（120fps 抓帧 + 可选 GPU 采样、真实文本 `real_lines.json`）、
`analyze-motion2.py`、`analyze-hires.py`、`diag-redraw.mjs`、`sample-gpu.ps1`、`bench-gpu.mjs`、
`query-state.mjs`、`gen-motion-ass.mjs`、`motion-test.ass`、`primary-test.srt`；
mpv 源码快照 `mpv-src\`；日志 `mpv-gpunext-trace.log` 等。
