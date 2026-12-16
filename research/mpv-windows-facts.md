# mpv on Windows 事实核查（Tauri 2 + WebView2，`--wid` 子窗口 + JSON IPC 方案）

- 核查日期：2026-11-19（所有 URL 访问日期均为 2026-11-19）
- 目标机器：Windows 10/11 x64（本机实测）
- 方案前提：mpv.exe 独立子进程 + Windows 命名管道 JSON IPC + `--wid` 子窗口嵌入 + 透明 WebView2 叠层
- 证据分级：**官方文档/官方仓库** > 源码（mpv master `9c3a0f903`，2026-11-18 检出）> **本机实测**（下载真实构建、启动 mpv、跑双客户端 IPC、跑 `--wid` 父窗口 resize）> 标「未核实」

本报告所有「本机实测」都是 2026-11-19 在本机跑的：下载并解压 5 个真实构建、`mpv.exe --version`、`--input-ipc-server` 双客户端互通、WinForms 父窗口 + `--wid` 子窗口跟随/尺寸/z-order 观察。

---

## 1. mpv Windows 构建的获取方式、版本、体积、LGPL 变体

### 1.1 官方分发点（mpv.io 指向哪里）

mpv.io 安装页 Windows 区块原文列出的入口（https://mpv.io/installation/ ，2026-11-19）：

| 入口 | 链接 |
|---|---|
| Windows builds by shinchiro (git) | https://github.com/shinchiro/mpv-winbuild-cmake/releases |
| Windows builds by zhongfly (git) | https://github.com/zhongfly/mpv-winbuild/releases |
| First-party builds by GitHub CI (latest commit) | https://github.com/mpv-player/mpv/releases/tag/git-release |
| Scoop / Chocolatey / MSYS2 | scoop.sh、chocolatey.org/packages/mpvio、packages.msys2.org/base/mingw-w64-mpv |

- 页面同时写明：「**All binary packages are unofficial third-party builds, except as noted. The first-party CI builds are intended mainly for testing and may be missing certain features.**」以及页面开头「**It is recommended to use the latest version from the git master branch.**」（https://mpv.io/installation/ ，2026-11-19）
- 也就是说：mpv.io **不再**把 Windows 用户导向 SourceForge；shinchiro 的仓库 README 里仍保留 SourceForge 镜像链接（https://sourceforge.net/projects/mpv-player-windows/files/ ，见 https://github.com/shinchiro/mpv-winbuild-cmake/blob/master/README.md ，2026-11-19）。
- 官方 GitHub Release 现在**也带 Windows 二进制**（0.42.0 起明确列在 release 资产里，含 full 与 Clang 两套），不再只有源码包（https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19）。

### 1.2 当前版本号

| 渠道 | 版本 | 日期 |
|---|---|---|
| 最新稳定版 | **mpv 0.42.0**（tag `v0.42.0`） | 2026-11-05 |
| 官方 CI 开发版（`git-release` tag，滚动更新） | **v0.42.0-102-g9c3a0f903**（commit `9c3a0f903`） | 正文标注 built 2026-11-18 |
| shinchiro 最新构建 | tag `20261111`，**v0.42.0-38-gbcde6b93c** | 2026-11-11 |
| zhongfly 最新构建 | tag `2026-11-18-f92afa75cd`，**v0.42.0-101-gf92afa75c** | 2026-11-18 |

出处：GitHub Releases API / release 正文（https://github.com/mpv-player/mpv/releases/tag/v0.42.0 、https://github.com/mpv-player/mpv/releases/tag/git-release 、https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261111 、https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-11-18-f92afa75cd ，2026-11-19）。本机对每个包跑 `mpv.exe --version` 的输出与上表一致。

### 1.3 体积（本机实测：下载字节数 + 解压后 mpv.exe 字节数）

| 构建 | 下载包 | 包体积 | 解压后 mpv.exe |
|---|---|---|---|
| 官方 0.42.0 full（static mingw-w64） | `mpv-v0.42.0-x86_64-w64-mingw32-full.zip` | 65,699,428 B（62.66 MiB） | **159,645,696 B（152.25 MiB）** |
| 官方 0.42.0 Clang（Windows SDK） | `mpv-v0.42.0-x86_64-pc-windows-msvc.zip` | 28,696,222 B（27.37 MiB） | **66,039,808 B（62.98 MiB）**（另带 `vulkan-1.dll`） |
| shinchiro 20261111 x86_64 | `mpv-x86_64-20261111-git-bcde6b93cc.7z` | 34,181,485 B（32.60 MiB） | **121,794,560 B（116.15 MiB）**（另带 `d3dcompiler_43.dll` 4.27 MiB、`mpv.com`、`mpv-register.bat` 等） |
| zhongfly 2026-11-18 x86_64 | `mpv-x86_64-20261118-git-f92afa75cd.7z` | 34,005,295 B（32.43 MiB） | **123,330,048 B（117.62 MiB）** |
| zhongfly `mpv-dev-lgpl` x86_64 | `mpv-dev-lgpl-x86_64-20261118-git-f92afa75cd.7z` | 29,319,392 B（27.96 MiB） | **不含 mpv.exe**，只有 `libmpv-2.dll`（102,647,296 B / 97.89 MiB）+ `libmpv.dll.a` + headers |

- 资产清单与字节数与 GitHub Releases API 返回一致；mpv.exe 大小为本机解压后实测（2026-11-19）。
- 包内文件（本机解压核验，2026-11-19）：官方 full 包 = `mpv.exe` + `mpv.com` + 两个 `libbluray-*.jar` + **`LICENSE.GPL`（实测内容是 GPLv2 全文）** + 两个注册 bat；官方 Clang/MSVC 包 = `mpv.exe` + `mpv.com` + `vulkan-1.dll` + 两个 bat，**不含任何许可证文本**；shinchiro 包 = `mpv.exe` + `mpv.com` + `d3dcompiler_43.dll` + `updater.bat` + `doc/` + `installer/` + `mpv/fonts.conf`；zhongfly 包 = `mpv.exe` + `mpv.com` + `updater.bat` + `doc/` + `installer/` + `mpv/fonts.conf`（无 `d3dcompiler_43.dll`）；**官方 Clang/MSVC 包、shinchiro 包、zhongfly 包都没附许可证文本**——只有官方 full 包附了，而且附的是 GPLv2 文本而不是实际组合的 GPLv3 文本（见 2.1/2.2）。
- 官方 release 说明：full 是「static mingw-w64 builds with the most complete feature set, including DVD and Blu-ray playback. Clang builds are smaller, made with the Windows SDK, and come with debug symbols, but do not include all optional features.」（https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19）

### 1.4 两个自动构建的命名规则

- **shinchiro/mpv-winbuild-cmake**（tag 为构建日期 `YYYYMMDD`）资产命名：
  - 播放器：`mpv-{x86_64|x86_64-v3|i686|aarch64}-YYYYMMDD-git-<9位commit>.7z`
  - libmpv：`mpv-dev-{arch}-YYYYMMDD-git-<hash>.7z`
  - FFmpeg：`ffmpeg-{arch}-git-<hash>.7z`
  - 实测该 release 共 12 个资产（https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261111 ，2026-11-19）
- **zhongfly/mpv-winbuild**（tag 为 `YYYY-MM-DD-<9位commit>`，每小时检查 mpv 上游更新）资产命名：
  - 播放器：`mpv-{x86_64|x86_64-v3|aarch64}-YYYYMMDD-git-<hash>.7z`
  - libmpv：`mpv-dev-*-...`（normal）与 **`mpv-dev-lgpl-*-...`（LGPL）**
  - FFmpeg：`ffmpeg-*-git-*.7z`、**`ffmpeg-lgpl-*-git-*.7z`**
  - 另有 `mpv-debug-*`、`sha256.txt`；实测共 19 个资产（https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-11-18-f92afa75cd ，2026-11-19）
- zhongfly README 说明：`mpv-dev-xxxx.7z` 是 libmpv（`libmpv-2.dll`）；`mpv-dev-lgpl-xxxx.7z` 是 **LGPLv2.1+ 的 libmpv**，静态链接 LGPLv3 的 FFmpeg，并声明「I'm not a lawyer and can't guarantee that I've disabled all LGPL-incompatible packages, use at your own risk.」（https://github.com/zhongfly/mpv-winbuild/blob/main/README.md ，2026-11-19）

### 1.5 LGPL 变体：有，但**只有 libmpv，没有 mpv.exe**

- zhongfly 提供 `mpv-dev-lgpl-*`（libmpv，解压后无 mpv.exe，见 1.3 实测）。
- shinchiro **不提供任何 LGPL 资产**：扫描其最近 30 个 release，无任何含 `lgpl` 的文件名（GitHub Releases API，2026-11-19）。
- 官方 0.42.0 release 的 libmpv 资产同时有 GPL 与 LGPL 两套（`libmpv-...-gpl.zip` / `libmpv-...-lgpl.zip`，https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19），但那是 **libmpv-2.dll**，不是 mpv.exe。
- **结论：三个来源都没有「LGPL 版 mpv.exe」。** 要用 LGPL 只能自己 `-Dgpl=false` 构建 mpv CLI（官方明确不推荐，见 1.6）。

### 1.6 LGPL 变体和普通版的差别（哪些组件被禁用）

mpv 官方 `Copyright` 文件（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/Copyright ，2026-11-19）原文：

- mpv 默认 GPLv2+；`-Dgpl=false` 只排除下列 GPL-only 文件，构建系统「provided as is」，**`-Dgpl=false` 本身不构成 LGPLv2.1+ 的授权声明**。
- LGPL 模式禁用的功能（原文列举）：Linux X11 视频输出、BSD OSS 音频、NVIDIA/Linux 硬解（vdpau）、以及「minor features: jack, DVD, CDDA, DVB, CACA, legacy direct3d VO」；并明确「**The intended use for LGPL mode is with libmpv, and currently it's not recommended to build mpv CLI in LGPL mode at all.**」
- GPL-only 文件清单：`ao_jack.c`、`ao_oss.c`、`stream/dvb*`、`stream_cdda.c`、`stream_dvdnav.c`、`vo_caca.c`、`vo_direct3d.c`、`vo_vaapi.c`、`vo_vdpau.c`、`vo_x11.c`、`vo_xv.c`、`x11_common.*`、`vdpau*`、`DOCS/man/` 等。

meson 层面的门控（本机检出 mpv master `9c3a0f903` 核对）：`cdda`、`dvbin`、`dvda`、`dvdnav`、`caca`、`direct3d` 六个依赖都 `.require(get_option('gpl'))`（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/meson.build#L647-L690 、#L981-L1000 ）。官方 CI 的 LGPL 构建脚本只对 GPL 构建追加 `-D{dvda,dvdnav,rubberband}=enabled`（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/ci/build-mingw64-full.sh#L146-L149 ）。

对 Windows 播放器真正有影响的是：

| 能力 | 普通（GPL）构建 | LGPL 构建（`-Dgpl=false`） |
|---|---|---|
| DVD-Video 导航（dvdnav） | 有 | **无** |
| DVD-Audio（dvda） | 有 | **无** |
| CDDA / DVB / CACA / legacy Direct3D VO | 有 | **无**（Windows 上 DVB/CDDA 本来也用不到） |
| `--audio-pitch-correction`（变速不变调，依赖 GPL 的 rubberband） | 有 | **CI 的 LGPL 构建不带 rubberband → 无** |
| Blu-ray（libbluray）/ 硬解 / `--wid` / JSON IPC | 有 | 有（`w32_common.c`、`ipc-win.c` 文件头都是 LGPLv2.1+） |
| DTS / TrueHD / AC3 等解码 | 有 | **有**——FFmpeg 的 DCA/MLP 解码器是内置解码器，不在 GPL-only 列表里；LGPL 门控的是 x264/x265 一类外部库（推断，未单独实测 LGPL 构建的 `-decoders` 列表） |

（表中「有/无」依据：`Copyright` 的 GPL-only 清单、`meson.build` 门控、`ci/build-mingw64-full.sh` 的 LGPL 参数；「DTS 解码仍在」为源码/FFmpeg 门控推断，标 **未实测**。）

---

## 2. 许可证：GPL 还是别的、分发义务、IPC 是否算「独立程序」

### 2.1 mpv 自身：GPL-2.0-or-later；官方 Windows 二进制实际是 GPLv3

- mpv 源码：`Copyright` 原文「mpv as a whole is licensed under the GNU General Public License GPL version 2 or later (called GPLv2+ in this document) by default.」（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/Copyright ，2026-11-19）；meson 元数据也是 `license: ['GPL2+', 'LGPL2.1+']`（同一 commit 的 `meson.build` 第 3 行）。
- mpv.exe 内嵌版本资源写着「mpv is distributed under the terms of the GNU General Public License Version 2 or later.」（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/osdep/mpv.rc ，2026-11-19）。
- **但官方 0.42.0「full」构建链接的 FFmpeg 是 GPLv3 配置**：CI 用 `ghcr.io/ffmpeg-builds/ffmpeg-builds/win64-gpl` 镜像（`ci/build-mingw64-full.sh` 第 11 行），该变体定义为 `FF_CONFIGURE="--enable-gpl --enable-version3 --disable-debug"`、`LICENSE_FILE="COPYING.GPLv3"`（https://github.com/FFmpeg-Builds/FFmpeg-Builds/blob/master/variants/defaults-gpl.sh ，2026-11-19）。0.42.0 release notes 也明说：「GPL builds are GPLv3, mpv with all its GPL parts and FFmpeg with `--enable-gpl --enable-version3`.」（https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19）
- shinchiro 的 FFmpeg 同样是 `--enable-gpl --enable-version3`（https://github.com/shinchiro/mpv-winbuild-cmake/blob/master/packages/ffmpeg.cmake ，2026-11-19），即其 mpv.exe 也是 GPLv3 组合。zhongfly 基于 shinchiro 的构建体系，推断同为 GPLv3（**未逐项核实其 ffmpeg.cmake**）。
- 官方 **Clang/MSVC** 变体（`mpv-v0.42.0-x86_64-pc-windows-msvc.zip`）的 FFmpeg 参数本次未逐项确认（`ci/build-win32.ps1` 里没有出现 `--enable-version3`，该构建自述「do not include all optional features」）→ **其二进制许可未核实**，保守按 GPL 处理。
- 注意：官方 full zip 里只附了 `LICENSE.GPL`（实测内容为 **GPLv2** 全文，6 行首即「Version 2, June 1991」），并没有 FFmpeg 的 GPLv3 文本；Clang/MSVC 包与 shinchiro/zhongfly 包干脆没有许可证文件——打包合规时需要自己补许可证全文与对应源码信息（本机解压核验 + 上述构建脚本，2026-11-19）。

**一句话**：源码许可 GPL-2.0-or-later；官方 full 构建与 shinchiro 构建（以及推断的 zhongfly 构建）因 FFmpeg `--enable-version3` 实际按 **GPLv3** 分发；官方 Clang/MSVC 变体未核实，保守按 GPL 处理。

### 2.2 GPL 二进制随应用分发时的义务（GPLv3 为主）

- GPLv3 §6：以目标代码形式传递时，必须一并提供「对应源码」（或书面要约），且不得加额外限制；需附许可证全文。GPLv2 §3 同理（https://www.gnu.org/licenses/gpl-3.0.html#section6 、https://www.gnu.org/licenses/old-licenses/gpl-2.0.html#section3 ，2026-11-19）。
- 与你的 MIT 应用**放在同一个安装包/介质里**分发，属于「聚合（aggregate）」，不会把 MIT 应用「传染」成 GPL：GPLv2 §2 末段原文「mere aggregation of another work not based on the Program with the Program (or with a work based on the Program) on a volume of a storage or distribution medium does not bring the other work under the scope of this License.」（https://www.gnu.org/licenses/old-licenses/gpl-2.0.html#section2 ，2026-11-19）；FSF FAQ 同义（https://www.gnu.org/licenses/gpl-faq.html#MereAggregation ，2026-11-19）。
- 实操上需要：附 mpv 的许可证文本 + 获取对应源码的说明（指向 mpv 对应 commit/tag 与 FFmpeg 版本即可，若分发的是未修改官方二进制，源码就是上游 tag；若自己改过/自己编译，需提供你的源码）、不要修改 mpv 后闭源发布、不要把 mpv 代码静态链进主程序。**（这一段是工程合规清单，不是法律意见。）**
- 官方 full 构建里的 `LICENSE.GPL` 是 GPLv2 文本，但你实际分发的是 GPLv3 组合 → 建议同时附 GPLv3 全文（依据 2.1）。

### 2.3 「应用通过 JSON IPC 控制独立 mpv.exe」是否算独立程序

**只给 FSF 原文，不下结论。** FSF GPL FAQ「What is the difference between an “aggregate” and other kinds of “modified versions”?」原文（https://www.gnu.org/licenses/gpl-faq.html#MereAggregation ，2026-11-19）：

> Where's the line between two separate programs, and one program with two parts? This is a legal question, which ultimately judges will decide. We believe that a proper criterion depends both on the mechanism of communication (exec, pipes, rpc, function calls within a shared address space, etc.) and the semantics of the communication (what kinds of information are interchanged). If the modules are included in the same executable file, they are definitely combined in one program. If modules are designed to run linked together in a shared address space, that almost surely means combining them into one program.
>
> By contrast, **pipes, sockets and command-line arguments are communication mechanisms normally used between two separate programs. So when they are used for communication, the modules normally are separate programs.** But if the semantics of the communication are intimate enough, exchanging complex internal data structures, that too could be a basis to consider the two parts as combined into a larger program.

即：判据是「通信机制 + 通信语义」两点；`exec` + 命名管道（socket 类）+ 命令行参数通常意味着「两个独立程序」，但若交换的是复杂内部数据结构、语义足够紧密，也可能被认定为组合。**这是法律判断，最终由法官决定**——mpv 官方文档中没有针对「用 IPC 控制 mpv 的闭源应用」的授权性声明（mpv.io 与 mpv 仓库均未找到此类声明，2026-11-19 检索；只有 libmpv 的 LGPL 构建是官方为闭源软件准备的路径，见 0.42.0 release notes 的「for software that cannot link GPL」）。

### 2.4 LGPL 变体能否让主程序保持 MIT

- **对「子进程 + IPC」方案：不适用。** LGPL 只在「链接」场景有意义；而三个来源都没有 LGPL 版 mpv.exe（见 1.5），所以不存在「换个 LGPL 包就绕开 GPL」的选项。当前方案下主程序保持 MIT 的依据是 2.2/2.3 的聚合与独立程序论证，不是 LGPL。
- **若改成进程内 libmpv**（架构不同，不在本方案内）：官方 libmpv 的 LGPL 包是 LGPLv3、由 `-Dgpl=false` 构建（https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19）；LGPLv3 允许闭源/MIT 主程序动态链接，但需满足「允许用户替换库版本」等条件（LGPLv3 §4，https://www.gnu.org/licenses/lgpl-3.0.html#section4 ，2026-11-19）。代价：`stream_dvdnav` 等 GPL-only 功能被移除，`--audio-pitch-correction` 在 CI 的 LGPL 构建里也不可用（见 1.6）。
- **自建 LGPL mpv.exe** 技术上可行（`-Dgpl=false`，Windows 的 `--wid`/IPC 代码是 LGPL 头，见 1.6），但 mpv 官方明说「not recommended to build mpv CLI in LGPL mode at all」，且会丢 DVD/变速不变调——**不推荐作为本方案主线**。

---

## 3. JSON IPC 协议细节（Windows）

官方文档：https://mpv.io/manual/master/#json-ipc （即 `DOCS/man/ipc.rst`，源码 https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/DOCS/man/ipc.rst ，2026-11-19）。除特别注明外，本节格式类结论均出自该文档 + 本机实测。

### 3.1 启用与命名管道路径

- 启动参数 `--input-ipc-server=<filename>`；Windows 用**命名管道**，路径属于管道命名空间 `\\.\pipe\<name>`；**若给的路径缺少 `\\.\pipe\` 前缀，mpv 会自动补上**，所以 `--input-ipc-server=/tmp/mpv-socket` 与 `--input-ipc-server=\\.\pipe\tmp\mpv-socket` 在 Windows 上等价（手册 `--input-ipc-server` 段；源码同样逻辑：https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/input/ipc-win.c#L495-L510 ，2026-11-19）。
- 本机实测：`mpv.exe --no-config --idle=yes --vo=null --ao=null --input-ipc-server=dshmpvtestXXXX` 启动后 **72 ms** 管道 `\\.\pipe\dshmpvtestXXXX` 就出现（用 `Test-Path \\.\pipe\...` 探测，2026-11-19）。
- 另有 `--input-ipc-client=fd://<N>` / `handle://<N>`：0.42.0 起支持 Windows 继承句柄（release notes「input/ipc-win: allow Windows handles for `--input-ipc-client`」，https://github.com/mpv-player/mpv/releases/tag/v0.42.0 ，2026-11-19）；适合「父进程先建管道再传给子进程」，可避开管道名冲突（本报告未实测该路径）。

### 3.2 消息格式

- 命令：`{ "command": ["command_name", "param1", "param2", ...] }`；**每条消息必须以 `\n` 结尾，且消息内部不能出现 `\n`**（实践上必须 minify）。
- 回复：`{ "error": "success", "data": null }`；`data` 可为 null/值。
- 事件：`{ "event": "event_name", ... }`。
- `request_id`：可选整数（`-2^63..2^63-1`），会原样复制到回复；**不提供时回复里 `request_id` 为 0**；用非整数类型已弃用、未来会报错。
- 异步命令：`"async": true`，完成时照常返回 `request_id` 回复；命令执行期间 mpv 不服务 socket，但**事件可能在回复之前到达**（文档「Data flow」段）。
- 若首个非空白字符不是 `{`，按 input.conf 纯文本命令处理；`#` 开头与空行忽略；嵌入的 0 字节会截断当前行（不要依赖）。
- 只允许 UTF-8 JSON，且禁止用 `\u` 构造代理对；mpv 在极端情况下可能输出坏 UTF-8（需客户端容错）。
- 本机实测（2026-11-19，单管道双客户端）：
  - 回复：`{"data":"mpv v0.42.0-38-gbcde6b93c","request_id":101,"error":"success"}`（key 顺序不固定，不能按顺序解析）。
  - 未带 request_id 的命令回复：`{"request_id":0,"error":"success"}`。
  - **事件与回复会交错**：一个客户端先发 `get_property pause`，实际先收到另一条 `{"event":"property-change",...}`，后才收到 pause 的回复 → 客户端必须按「是否含 `event`」「是否含 `request_id`」分发，不能假设「一行 = 一条命令的回复」。

### 3.3 订阅属性：`observe_property`

- 命令：`{ "command": ["observe_property", <整数id>, "<属性名>"] }`；属性变化时产生 `property-change` 事件：`{ "event": "property-change", "id": 1, "data": 52.0, "name": "volume" }`。
- **注册后立即会推一次当前值**（本机实测：刚 observe `volume` 就收到 `data: 100.000000`，随后另一客户端把 volume 改成 33 又收到 `data: 33.000000`，2026-11-19）。
- 取消：`unobserve_property <id>`。
- 重要警告（手册原文）：「If the connection is closed, the IPC client is destroyed internally, and the observed properties are unregistered... **You must keep the IPC connection open to make it work.**」→ 事件订阅必须用**长连接**，不能每个命令新开一个连接。
- `observe_property_string` 可强制以字符串返回；`request_log_messages` 可把日志当事件收（官方声明**不要解析日志**取信息）。
- 本机实测的可用做法（uuplayer 的写法）：单条长连接，命令带自增 `request_id`，事件按 `event` 字段走回调/转发，`property-change` 按 `id` 映射回属性名。

### 3.4 单个 mpv 实例能否多客户端连接：**能**

- 源码：`input/ipc-win.c` 用 `PIPE_UNLIMITED_INSTANCES` 创建管道；主循环 `ConnectNamedPipe` 后**先建下一个实例**再开客户端线程，每个客户端是独立的 mpv client（名字 `ipc-N`，见 `client_name` 命令），互不影响（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/input/ipc-win.c#L350-L460 ，2026-11-19）。
- 管道安全：SD 只授权「当前用户 + 当前完整性级别及以上」，并带 `PIPE_REJECT_REMOTE_CLIENTS`（同文件 `create_restricted_sd()` 与 `ipc_thread`，2026-11-19）→ 默认只有同用户进程能连。
- 本机实测：同一 mpv 实例上开 2 个客户端，客户端 A `observe_property`、客户端 B `set_property volume 33`，A 正常收到 `property-change`；两端命令都返回 `error:"success"`（2026-11-19）。
- 工程含义：可以「控制连接 + 事件连接」分离，也可以单连接多路复用（推荐单连接 + `request_id` 分发，少一份状态）。

---

## 4. `--wid` 在 Windows 上的行为

### 4.1 手册原文（win32 段）

`--wid=<ID|-1>`（https://mpv.io/manual/master/#options 的 `--wid` 条目；源码 https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/DOCS/man/options.rst#L3841-L3877 ，2026-11-19）：

> On win32, the ID is interpreted as ``HWND``. Pass it as value cast to ``uint32_t`` (all Windows handles are 32-bit), this is important as mpv will not accept negative values. **mpv will create its own window and set the wid window as parent, like with X11.** The value ``0`` is interpreted specially, and mpv will draw on top of the desktop wallpaper and below desktop icons.

另：`-1` 表示从当前附加窗口解绑；`--wid` 为 0 不能当作「普通窗口句柄」用（会画到桌面壁纸层）；X11 段落里的「window will always be resized to cover the parent window fully」描述，在 win32 上由源码同样保证（见 4.2）。

### 4.2 实现（源码核对）：会建 WS_CHILD 窗口、自动铺满父客户区、**父窗口 resize 自动跟随**

mpv master `9c3a0f903` 的 `video/out/w32_common.c`（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/video/out/w32_common.c ，2026-11-19）：

- 创建：`gui_thread()` 里若 `WinID > 0` 则 `parent=(HWND)WinID`；随后 `GetClientRect(parent)`，`CreateWindowExW(WS_EX_NOPARENTNOTIFY, class, ..., WS_CHILD|WS_VISIBLE, 0,0, r.right, r.bottom, parent, ...)` → **子窗口初始就铺满父窗口客户区**（L2086-L2104）。
- 自动跟随：创建后 `install_parent_hook()`：
  - 父窗口在同进程 → `SetWindowsHookExW(WH_CALLWNDPROC, ...)` 拦截 `WM_WINDOWPOSCHANGED`；
  - 父窗口在其他进程（我们的 Tauri 场景）→ `SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, ..., WINEVENT_OUTOFCONTEXT)`；两种回调都调用 `resize_child_win()`，里面直接 `SetWindowPos(child, NULL, 0,0, rp.right, rp.bottom, ...)` 把 mpv 子窗口设成父窗口客户区大小（L1786-L1850）。
- **本机实测**（WinForms 父窗口，2026-11-19）：父窗口从 800×600 改到 1200×900 后，mpv 子窗口客户区自动从 784×561 变为 **1184×861 = 新父客户区**，应用**没有**调用任何 `SetWindowPos`。→ 「父窗口 resize 时子窗口是否自动跟随」答案：**是，mpv 自己会调 `SetWindowPos`；应用不需要代劳**。
- 输入：创建后 `EnableWindow(w32->window, 0)`（L2172-L2173）→ 本机实测子窗口 style = `0x58000000`（`WS_CHILD|WS_VISIBLE|WS_DISABLED`）。**鼠标/键盘事件进不到 mpv**，会落到父窗口（Tauri/WebView2）→ 播放器控制必须走 IPC / 自己的 UI，mpv 自身的按键绑定在内嵌模式下基本收不到事件。
- 被忽略的选项：`update_window_style()` / `update_fullscreen_state()` / `update_maximized_state()` / `update_minimized_state()` / `window_set_pos()` / `update_affinity()` / `update_corners_pref()` 在 `w32->parent != 0` 时**直接 return**（同文件 L945-L958、L1037-L1078、L1896-L1900、L1147-L1163）→ **`--border/--no-border`、`--title-bar`、`--fullscreen`、`--window-maximized`、`--geometry`/位置类参数对内嵌窗口无效**；边框/标题栏/全屏都由宿主应用决定。

### 4.3 全屏怎么处理

- mpv 内嵌后**不再自己处理全屏**（`update_fullscreen_state` 提前 return，见 4.2）；`--fullscreen` 不会让子窗口变大。
- 正确做法：**应用把 Tauri 主窗口设为全屏/最大化**，mpv 子窗口由上面的 hook 自动跟随铺满新客户区（尺寸跟随已验证；跨显示器/独占全屏未实测）。
- 若要让视频只在「全屏区域」显示而不盖住弹幕/控制条：需要中间宿主窗口（见 4.5）来控制视频矩形。

### 4.4 DPI 感知（per-monitor v2）

- **mpv.exe 是 PerMonitorV2 感知**：`osdep/mpv.exe.manifest` 里 `<dpiAware>True/PM</dpiAware>`、`<dpiAwareness>PerMonitorV2,PerMonitor</dpiAwareness>`，并通过 `osdep/mpv.rc` 的 `1 24 "mpv.exe.manifest"` 编进 exe（https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/osdep/mpv.exe.manifest 、https://github.com/mpv-player/mpv/blob/9c3a0f903d051b48ba24fd5b75648d9ec5238233/osdep/mpv.rc ，2026-11-19）。
- **Tauri/tao 也是 PerMonitorV2**：tao 的 `become_dpi_aware()` 调 `SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)`（https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/dpi.rs ，2026-11-19），且窗口属性 `dpi_aware` 默认 true，窗口创建时调用（https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/event_loop.rs#L184-L185 ，2026-11-19）。
- 两边都 PMv2 → `GetClientRect`/`MoveWindow`/`SetWindowPos` 用的都是**物理像素**；mpv 子窗口按父客户区物理像素铺满、视频按物理像素渲染；mpv 内部 `update_dpi()` 用 `GetDpiForMonitor` 更新自身 DPI（同 `w32_common.c` L646-L660）。**含义**：宿主/视频区域尺寸要用物理像素计算，WebView 布局用的是 CSS 像素 → 需要按窗口 `scale_factor` 换算；跨不同缩放显示器拖动窗口的行为**未实测**。
- 不要把宿主窗口做成 DPI-unaware（否则 `GetClientRect` 会被 DPI 虚拟化，子窗口尺寸和鼠标坐标都会错位）——推断，未实测。

### 4.5 配套参数与 z-order（实测）

- `--wid=<十进制uint32>` 必须非负；`--force-window=yes` 建议加（`--wid` 下也要保证空闲/加载时就存在视频窗口，uuplayer 即这么用）；其余常用：`--idle=yes --keep-open=yes --osc=no --no-input-default-bindings --no-config --no-terminal --input-ipc-server=<pipe> --hwdec=auto-safe --vo=gpu-next`（组合参考 uuplayer `mpv.rs` 实测可跑）。
- **z-order 实测**（Win32 裸子窗口，2026-11-19）：先建 A 后建 B，枚举顺序 top→bottom 为 `A, B` → **新建子窗口默认排在已有兄弟窗口的「下面」**；`SetWindowPos(hwnd, HWND_BOTTOM, ...)` / `HWND_TOP` 可显式调整（实测均生效）。
  - 含义：WebView2 的容器 HWND 先存在，后启动的 mpv 子窗口默认在它下面 → 视频不会盖住 UI；但顺序可能被 WebView2/其他控件重建/重排改变，**建议显式 `SetWindowPos(mpv_child, HWND_BOTTOM)` 或在中间宿主窗口上固定顺序**（uuplayer 就是自建宿主窗口后 `SetWindowPos(host, HWND_BOTTOM)`，https://github.com/zouni88/uuplayer/blob/HEAD/frontend_player/src-tauri/src/video_host.rs ，2026-11-19）。
- **限制**：mpv 会把子窗口拉满「它挂的那个父窗口」客户区，所以你**不能**直接把主窗口 HWND 交给 mpv 再指望视频只占窗口里某个子矩形（如 16:9 letterbox 区）。要控制视频矩形必须加一层「宿主子窗口」：应用创建/摆放宿主窗口，mpv 铺满宿主客户区（uuplayer 的 `set_video_rect` → `MoveWindow` 就是控制宿主窗口矩形，2026-11-19）。

---

## 5. Tauri 2 在 Windows 的透明 WebView2

### 5.1 官方文档对 `transparent: true` 的说明

- 配置 schema（Tauri 2 权威字段定义）：`transparent` 布尔，默认 `false`；描述原文「Whether the window is transparent or not. ## Platform-specific - **Windows**: Using `noRedirectionBitmap` can help avoid a white flash when creating a transparent window.」（https://schema.tauri.app/config/2 ，2026-11-19；文档页 https://v2.tauri.app/reference/config/#windowconfig ）
- 同 schema 的 `noRedirectionBitmap` 字段：「This sets `WS_EX_NOREDIRECTIONBITMAP`. This can avoid the white flash that may appear before the webview content is rendered when using a transparent window. **Windows only**.」
- 官方文档没有按平台列出「transparent 只在哪些平台可用」的完整兼容表；文档站 Window Customization 页只有 macOS「Transparent Titlebar」教程，没有 Windows 透明窗口的专门章节（https://v2.tauri.app/learn/window-customization/ ，2026-11-19）。
- 生效条件（来自实现与社区实践）：`transparent: true` + HTML/CSS 里 `html, body { background: transparent; }`；否则 WebView 内容自带不透明底色（tauri-plugin-mpv README 明确这两步，https://crates.io/crates/tauri-plugin-mpv/0.5.2 ，2026-11-19；uuplayer 同样配置，见 5.3）。

### 5.2 实现机制与已知限制

- wry（Tauri 的 WebView 库）在 Windows 上：
  - 窗口 `transparent=true` 时把 webview 背景色设为 `(0,0,0,0)`，并通过 `ICoreWebView2ControllerOptions3::SetDefaultBackgroundColor` 设置（https://github.com/tauri-apps/wry/blob/dev/src/webview2/mod.rs#L134-L149 、#L435-L447 ，2026-11-19）；
  - 创建后若 `attributes.transparent && !is_windows_7()`，再用 `ICoreWebView2Controller2::SetDefaultBackgroundColor(0,0,0,0)` 兜底（同文件 #L498-L501）→ **Windows 7 不支持透明 webview**。
- tao（窗口库）在 Windows 上：`transparent` 用 `DwmEnableBlurBehindWindow` + 空 blur region 实现全透明窗口（依赖 DWM 合成）；若设置了 `no_redirection_bitmap` 则跳过该路径（https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/window.rs#L1218-L1230 ，2026-11-19）。
- 已知问题（Tauri 官方 issue，均 open）：
  - **#16341**（2026-10-20 创建）：「[bug][Windows 11] Long-lived transparent window develops a black background」——长时间运行的透明窗口在应透出桌面的区域出现不透明黑矩形，官方尚未定位根因，且报告者用的是带自定义非客户区处理的 fork（https://github.com/tauri-apps/tauri/issues/16341 ，2026-11-19）。**这就是「黑底」类限制的当前官方记录，未修复。**
  - **#13906**（2025-07-28 创建，2026-11-18 仍更新）：`transparent: true` + 反复拖动窗口边缘缩放 → HTML 内容错位/溢出窗口（https://github.com/tauri-apps/tauri/issues/13906 ，2026-11-19）。
- 「硬件加速」与透明窗口的官方限制说明：**未找到**明确文档条目（搜索 tauri/tao/wry 仓库与文档，2026-11-19，标 **未核实**）；WebView2 仍走 GPU 渲染，透明只是 DWM 合成层行为。
- 以上问题对「mpv 子窗口在底层 + 透明 WebView 覆盖」方案的直接影响：**透明失效（黑底）时视频会被 WebView 的不透明黑底挡住**，属于该方案的核心风险，需要真机长跑验证并有回退方案（见结论）。

### 5.3 社区已验证案例：「mpv 子窗口 + 透明 WebView 叠加」

**案例 A：uuplayer（Tauri 2 + React + mpv 子进程，Apache-2.0，2026-10 发布 v1.0.0）**

- 仓库 https://github.com/zouni88/uuplayer ；作者文章 https://juejin.cn/post/7700999735198367798 （2026-10-26）；README 与源码本机核对（2026-11-19）。
- 窗口：`decorations:false` + `transparent:true`（`frontend_player/src-tauri/tauri.conf.json`）。
- 具体做法：
  1. Rust 侧用 Win32 在**主窗口内部**创建自己的子窗口当视频宿主：注册窗口类（`BLACK_BRUSH` 背景），`CreateWindowExW(... WS_CHILD|WS_VISIBLE|WS_CLIPCHILDREN ...)`，然后 `SetWindowPos(host, HWND_BOTTOM, ...)` 压到 z-order 最底（`video_host.rs`）。
  2. 把宿主 HWND 以 `--wid=<十进制>` 传给 mpv，mpv 在宿主里渲染；WebView 透明叠在上层只画 UI（`mpv.rs` / `lib.rs`）。
  3. 视频矩形由前端 command `set_video_rect` → `MoveWindow(host, ...)` 控制（所以他们能做出「视频区 + 上下 UI」的布局，而不是简单铺满窗口）。
  4. mpv 启动参数：`--wid=... --input-ipc-server=<name> --no-config --no-terminal --no-input-default-bindings --idle=yes --keep-open=yes --osc=no --force-window=yes --hwdec=auto-safe --sub-auto=fuzzy ...`，`CREATE_NO_WINDOW`（0x08000000）隐藏控制台；mpv.exe 与依赖打进安装包 resources。
  5. IPC 用 `tokio::net::windows::named_pipe::ClientOptions`，管道名带进程 ID；`observe_property` 用 60+ 的 id 一次订阅 time-pos/duration/pause/volume/track-list 等；事件经 Tauri event 广播给前端。
- 他们踩的坑（作者文章/代码体现）：z-order（必须自己建宿主窗口压到底，不能指望 mpv 窗口自己让位）、视频矩形与窗口尺寸解耦（必须自己 MoveWindow 宿主）、mpv 窗口不能收键鼠（控制全走 IPC）、便携化把 mpv.exe 整套打进包（体积换「免装解码器」）。

**案例 B：tauri-plugin-mpv 0.5.2（Tauri 2 插件，MPL-2.0，2025-11-18 发布；crates.io）**

- https://crates.io/crates/tauri-plugin-mpv/0.5.2 （源码 crate 已下载核对，2026-11-19）。
- 做法：**直接把 Tauri 窗口 HWND 作为 `--wid`**（不建宿主窗口），为每个窗口启动独立 mpv 实例 + 独立管道名（`\\.\pipe\tauri_plugin_mpv_socket_<pid>_<window_label>`），附加 `--profile=libmpv` 启动；用 `raw-window-handle` 取 `Win32WindowHandle.hwnd`（`utils.rs`）。
- README 要求：`transparent: true` + CSS `html,body{background:transparent}`（否则「mpv 无法正确嵌入」，说明社区靠透明叠层实现 UI 悬浮）。
- 代码里体现的坑：音频模式（`--no-video`/`--vid=no`）必须跳过嵌入并提示不要加 `--force-window`（否则弹独立窗口）；命令按自增 `request_id` 匹配、丢弃陈旧响应；事件监听独立长连接；窗口关闭要连带杀 mpv 进程；`LC_NUMERIC` 需为 C（mpv/浮点解析）。
- 与本方案的差异：它让 mpv 铺满整个 Tauri 窗口客户区（简单，但视频区不能是子矩形，且 z-order 依赖默认「后建窗口在下」的行为）。

**案例 C（参考，不同架构）：tauri-plugin-libmpv（nini22P）** —— 进程内链接 libmpv（用 zhongfly 的 libmpv-2.dll），不是 `--wid` 子进程方案；说明同时存在 libmpv 路线（https://github.com/nini22P/tauri-plugin-libmpv ，2026-11-19）。

---

## 6. Rust 侧现成 mpv IPC crate 与 windows-sys 特性

### 6.1 mpvipc 1.3.1（crates.io，2026-02-15）

- 版本/维护：最新 1.3.1（2026-02-15），仓库 https://gitlab.com/mpv-ipc/mpvipc ，许可证 **GPL-3.0**（crates.io 元数据；本机解包 `Cargo.toml` 核对，2026-11-19）。
- Windows 支持：代码 `#[cfg(windows)] type Source = File;`，连接用 **`std::fs::File::open(socket)`（只读打开）**；发送命令走 `serde_json::to_writer(source, ...)` + `source.write_all(b"\n")`（`src/ipc.rs` L473-L492）→ **只读句柄写命令会失败**（当前实现等于 Windows 只能读、不能发命令）；`disconnect()` 在 Windows 上是空实现（代码核对，**未在 Windows 上编译/实测**）。
- 结论：**不建议使用**——一是许可证 GPL-3.0（Rust 静态链接进 MIT 应用会冲突），二是 Windows 写路径按源码看是坏的。

### 6.2 libmpv2 7.0.1（crates.io，2026-11-07）/ libmpv-sys

- `libmpv2` 7.0.1（2026-11-07，LGPL-2.1，仓库 kohsine/libmpv-rs）：**进程内 libmpv 绑定**（依赖 `libmpv2-sys ^4.0.1`），文档自述「abstractions for libmpv of the mpv media player」，需要 `libmpv-2.dll` + import lib + headers（https://crates.io/crates/libmpv2/7.0.1 、https://docs.rs/libmpv2/7.0.1/libmpv2/ ，2026-11-19）。
- `libmpv-sys` 3.1.0 停在 2020-07-22（未维护）。
- 结论：**与 `--wid` 子进程方案无关**（它不是 IPC 客户端）；只有改走进程内 libmpv 才会用到。

### 6.3 其他

- `mpv-client` 1.1.0（2025-06-28，crates.io）也是 IPC 客户端类 crate，**Windows/命名管道支持未核实**（未逐项查源码，标 **未核实**）。
- 实测最省事的路子（uuplayer / tauri-plugin-mpv 都在用，无第三方 crate）：
  - `tokio::net::windows::named_pipe::ClientOptions::open(r"\\.\pipe\<name>")`（异步，uuplayer）；
  - `std::fs::OpenOptions::new().read(true).write(true).open(r"\\.\pipe\<name>")`（同步，tauri-plugin-mpv）；
  - 自己按行读写 + `serde_json`，注意 3.2 的事件/回复交错与 `\n` 结尾、消息内不得含 `\n`。

### 6.4 `--wid` 子窗口管理需要的 windows-sys 特性

`windows-sys` 最新 **0.61.2**（2026-10-06，crates.io；docs.rs 特性页核对，2026-11-19）。Bplayer 现在已经是 `windows-sys = { version = "0.61", features = [Win32_Foundation, Win32_Globalization, Win32_Security, Win32_System_JobObjects, Win32_System_Registry, Win32_System_Threading] }`（`src-tauri/Cargo.toml`，2026-11-19）→ 只需补下列特性：

| 用途 | 需要的 feature | 函数（在 docs.rs 上均存在，2026-11-19 核对） |
|---|---|---|
| HWND / RECT / HINSTANCE | `Win32_Foundation`（已有） | `Win32::Foundation::HWND` |
| 建宿主子窗口 / 改 z-order / 尺寸 | `Win32_UI_WindowsAndMessaging` | `CreateWindowExW`、`RegisterClassExW`、`DefWindowProcW`、`SetWindowPos`、`MoveWindow`、`GetClientRect`、`DestroyWindow`、`SetParent`、`ShowWindow`、`GetWindowLongPtrW` |
| 子窗口背景刷 | `Win32_Graphics_Gdi` | `GetStockObject`、`HBRUSH` |
| 取模块实例 | `Win32_System_LibraryLoader` | `GetModuleHandleW` |
| 自己算 DPI（可选） | `Win32_UI_HiDpi` | `GetDpiForWindow`、`SetProcessDpiAwarenessContext` |
| 事件 hook（不需要） | `Win32_UI_Accessibility` | `SetWinEventHook`（mpv 自己装 hook，应用不用） |

- 最小可行集合：`Win32_Foundation` + `Win32_UI_WindowsAndMessaging` + `Win32_Graphics_Gdi` + `Win32_System_LibraryLoader`（uuplayer 用 `windows` crate 0.61 时的特性集合就是 Foundation/Graphics_Gdi/System_LibraryLoader/UI_WindowsAndMessaging，没有 HiDpi；https://github.com/zouni88/uuplayer/blob/HEAD/frontend_player/src-tauri/Cargo.toml ，2026-11-19）。
- 取 Tauri 窗口 HWND 的两条路（都无需 windows-sys）：
  - Tauri 2 自带 `WebviewWindow::hwnd()`（返回 windows crate 的 `HWND`，`tauri` 自身依赖 `windows` crate；源码 https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/src/webview/webview_window.rs ，2026-11-19），uuplayer 用它取 `.0 as isize`；
  - `raw-window-handle` 0.6（tauri-plugin-mpv 用）：`window.window_handle()?.as_raw()` → `RawWindowHandle::Win32(h).hwnd`。
- 注意 Tauri 2 稳定版当前为 **2.12.7**（2026-11-18，crates.io）；tauri `dev` 分支已升级到 `windows` crate 0.62，2.12.7 与你本地实际解析版本可能不同——用 `.hwnd()` 时不要让 `windows`/`windows-sys` 版本与 Tauri 内部依赖打架（用 `.0` 取 isize 再转即可规避类型版本问题）。

---

## 结论：哪些事实会改变方案

1. **「LGPL 变体」不存在于 mpv.exe，只存在于 libmpv（`mpv-dev-lgpl-*` 里只有 `libmpv-2.dll`，无 mpv.exe）。** 因此「换成 LGPL 包让主程序保持 MIT」在子进程方案里走不通：主程序 MIT 的依据只能是「独立程序 + 聚合分发」（FSF FAQ 的 pipes/sockets/exec 判据，法律判断），不是 LGPL。要 LGPL 只有两条路：自建 `-Dgpl=false` 的 mpv.exe（官方明说不推荐，且丢 DVD/变速不变调），或改进程内 libmpv。→ **改许可证策略，不改架构。**
2. **官方 full 构建（以及 shinchiro 构建）实际是 GPLv3 组合，不是 GPLv2**（FFmpeg `--enable-gpl --enable-version3`；官方 zip 里却只附 GPLv2 文本）。随安装包分发时必须准备 GPLv3 全文 + 对应源码获取方式，不能只复制 zip 里的 `LICENSE.GPL`。→ **改合规清单。**
3. **体积：mpv.exe 是 63–159 MB（压缩后 27–63 MB），而现有随包分发的 `src-tauri/resources/ffmpeg.exe` 只有 3.31 MiB（3,474,944 B，本机实测）。** 打 NSIS 安装包会显著变大/变慢；若产品定位是「小体积」，需要决定「内置 mpv」还是「首次运行下载/可选安装」。→ **可能改打包与分发方案。**
4. **mpv 内嵌窗口会自动拉满它挂的父窗口客户区**（源码 + 实测），所以「视频只占窗口内某个子矩形（16:9 letterbox / 侧边栏留白）」**不能**靠直接把主窗口 HWND 传给 mpv 实现，必须加一层应用自建的 Win32 宿主子窗口，并由应用 `MoveWindow` 控制该宿主矩形。这一层同时解决 z-order（新建子窗口默认在兄弟窗口下方，但建议显式 `HWND_BOTTOM`）。→ **方案里必须增加「Win32 宿主子窗口」模块。**
5. **mpv 子窗口是 `WS_DISABLED` 且内嵌时忽略 `--border/--fullscreen/--geometry` 等**：控制条、快捷键、全屏逻辑必须 100% 由 Tauri/WebView + IPC 负责，mpv 自身的 OSC/按键/全屏一律指望不上。→ **确认现有交互都要迁到 IPC。**
6. **透明叠层有未修复的官方 issue**：#16341（Win11 长时间运行透明窗口变黑底，open）、#13906（反复缩放导致 HTML 错位，open）。黑底一旦出现视频会被 WebView 挡住，是这个方案的核心运行风险。→ **需要真机长跑验证 + 明确回退方案（如不透明窗口 + 视频区域布局）。**
7. **现成 Rust IPC crate 不可用**：`mpvipc` 是 GPL-3.0 且 Windows 分支用只读 `File` 打开管道（发命令会失败）；`libmpv2` 是进程内 libmpv 绑定，不是 IPC 客户端。→ **自己实现命名管道客户端（~200 行，tokio 或 std 均可），不要引第三方依赖。**
8. **IPC 单连接的消息会「事件/回复」交错，且 `observe_property` 必须长连接**（实测 + 手册警告）。→ **实现上必须按 `event`/`request_id` 分发，不能按「一行一回复」写。**
9. **版本选择**：mpv.io 官方推荐 git master，稳定版 0.42.0 也带 Windows 构建；shinchiro/zhongfly 是逐日构建。→ **必须 pin 具体版本 + 记录 commit（并随 GPL 分发说明写明源码版本）。**

（其余核查事实——管道格式、消息格式、多客户端、`--wid` 行为、DPI、windows-sys 特性——不改变已定方案，只影响实现细节。）
