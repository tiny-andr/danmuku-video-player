# mpv Windows 运行时随包分发：版本、校验、体积与许可

> 产物：`src-tauri/resources/mpv/`（本次新增）
> 复现脚本：`scripts/fetch-mpv.ps1`（本次新增）
> 相关：`research/mpv-windows-facts.md`（Windows 构建 / 许可 / IPC 事实核查）、`research/mpv-spike-embed.md`（嵌入实测）、`research/mpv-migration-plan.md`（迁移方案）

## 1. 一句话结论

内置的是 **zhongfly/mpv-winbuild 2026-11-18 构建的 `mpv.exe`（`v0.42.0-101-gf92afa75c`）** 加 **LunarG 官方 Vulkan Runtime 1.4.341.0 的 `vulkan-1.dll`**（`mpv.exe` 的硬依赖，加载器没它起不来）。落进 `resources/mpv/` 的是 **5 个文件、合计 125,060,410 B = 119.27 MiB**。按同算法（LZMA）实测压缩后 mpv.exe 31.64 MiB + vulkan 相关 0.31 MiB，**NSIS 安装包预计增大约 32–34 MB**。mpv/FFmpeg 部分是 **GPLv3 组合**，分发必须附 GPLv3 全文与对应源码获取说明（§10）；`vulkan-1.dll` 是 MIT + Apache-2.0（§10）。

## 2. 版本与来源

| 项 | 值 |
|---|---|
| mpv 版本 | `mpv v0.42.0-101-gf92afa75c`（本机跑 `mpv.com --version` 实测） |
| mpv commit | [`f92afa75cd`](https://github.com/mpv-player/mpv/commit/f92afa75cd)（在 tag `v0.42.0` 之后 101 个提交） |
| 构建时间 | Nov 18 2026 12:38:55（exe 内编译时间）；GitHub 发布 2026-11-18 12:50:56 UTC |
| 构建渠道 | zhongfly/mpv-winbuild，tag [`2026-11-18-f92afa75cd`](https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-11-18-f92afa75cd)（基于 [shinchiro/mpv-winbuild-cmake](https://github.com/shinchiro/mpv-winbuild-cmake)，见其 README「Based on …」） |
| 资产名 | `mpv-x86_64-20261118-git-f92afa75cd.7z`（**x86_64 通用版**，不是 `x86_64-v3`） |
| FFmpeg | `N-129046-g3a78197c4`（源码 commit [`3a78197c4`](https://github.com/FFmpeg/FFmpeg/commit/3a78197c4)）；libavcodec 63.28.100 / libavformat 63.20.101 / libavutil 61.21.100 |
| libplacebo | v7.398.0 (v7.387.0-132-gf2e04cb-dirty) |
| Vulkan 加载器 | `vulkan-1.dll` **FileVersion 1.4.341.0**，来自 **LunarG Vulkan Runtime 1.4.341.0 Components 包**（Khronos 官方 Windows 分发；同一版本也是本机 System32 里那一个） |

`mpv.com --version` 完整输出（2026-11-19 本机实测）：

```
mpv v0.42.0-101-gf92afa75c Copyright © 2000-2026 mpv/MPlayer/mplayer2 projects
 built on Nov 18 2026 12:38:55
libplacebo version: v7.398.0 (v7.387.0-132-gf2e04cb-dirty)
FFmpeg version: N-129046-g3a78197c4
FFmpeg library versions:
   libavcodec      63.28.100
   libavdevice     63.6.100
   libavfilter     12.12.100
   libavformat     63.20.101
   libavutil       61.21.100
   libswresample   7.7.100
   libswscale      10.6.100
```

**不要用 `x86_64-v3` 资产**：那是 AVX2 版本，老 CPU 直接 `Illegal Instruction` 起不来。`mpv-dev-*` 是给 libmpv 用的 DLL 包，不是本方案要的 `mpv.exe`。

## 3. 两个固定资产与校验

### 3.1 mpv 运行时（主包）

| 项 | 值 |
|---|---|
| 固定 URL | `https://github.com/zhongfly/mpv-winbuild/releases/download/2026-11-18-f92afa75cd/mpv-x86_64-20261118-git-f92afa75cd.7z` |
| 大小 | **34,005,295 B（32.43 MiB）** |
| SHA256 | `6C99E301D8FD858DEEDA6EBE3328A74C6A9D76AC69AE63CBCC80EA634D00CB38` |
| 校验来源 1 | GitHub Releases API 该资产的 `digest = sha256:6c99e301…`（2026-11-19 查询） |
| 校验来源 2 | 同一 release 的资产 `sha256.txt` 内同名行（内容一致；该文件自身 SHA256 `f0df8edab4ecbc39…`） |
| 校验来源 3 | 本机实际下载后 `Get-FileHash` 复算一致（2026-11-19） |
| 解压后 | 124,605,386 B（9 个文件 / 3 个目录） |
| 压缩方法 | LZMA2:27 + LZMA:20 + BCJ2，solid，2 块（`7z l` 实测） |

⚠️ **复现风险：zhongfly 只保留最近 30 天的构建**（其 README「Release Retention Policy」原文），这个 tag 与资产大约在 2026-12-18 之后会被删，届时 URL 直接 404。要在那之后仍能复现，需要把这个 32.43 MiB 的包**存档到我们自己的 Release 资产/网盘**并把 `-Url` 指向存档；否则只能升级新构建（版本和 SHA256 都变，按 §9 走一遍）。

### 3.2 Vulkan 加载器（第二资产）

| 项 | 值 |
|---|---|
| 固定 URL | `https://sdk.lunarg.com/sdk/download/1.4.341.0/windows/VulkanRT-X64-1.4.341.0-Components.zip` |
| 大小 | **20,000,413 B（19.07 MiB）** |
| SHA256 | `20571DCC8292B80A47D68BBBFA4094D87044041F50F4E2E1F326A01E3732B226` |
| 校验来源 | 本机实际下载后 `Get-FileHash`；LunarG 官方下载点（<https://vulkan.lunarg.com/sdk/home#windows>）不发布 `sha256.txt`，所以这个值是**首次下载时算出来 pin 进脚本的**，换版本时必须重新算 |
| 包内结构 | `VulkanRT-X64-1.4.341.0-Components/{x64,x86}/vulkan-1.dll`、同名 `.pdb`、`vulkaninfo.exe/.pdb`、`VulkanRT-License.txt`（PDB 占了 20 MB 里的大部分） |
| 取用文件 | `x64/vulkan-1.dll`：**1,720,248 B（1.64 MiB）**，SHA256 `98BC6E33B384F83E8CC36174CE1BA81357611D0CBE03462E1CA58D0663034039`，FileVersion `1.4.341.0` |
| 许可文本 | `VulkanRT-License.txt` 4,008 B，SHA256 `404DEB98DABF3E54BF9070D59676B31D69A3DA2F9F6E56BDF09AD315C04C718C` |

**为什么没用 mpv 官方包里的 vulkan-1.dll（优先级 ① 被否）**：mpv 官方 `mpv-v0.42.0-x86_64-pc-windows-msvc.zip`（28,696,222 B，SHA256 `8DD69CBAB0…5EF`）里确实带 `vulkan-1.dll`（565,760 B），但它的导入表里有 **`VCRUNTIME140.dll`** —— 那是 MSVC 运行库、**不是 Windows 自带**，干净机器要另装 VC++ 2015–2022 Redistributable，等于把「缺 vulkan-1.dll 起不来」换成「缺 VCRUNTIME140.dll 起不来」；而且该 DLL 没有版本资源（FileVersion 为空），来源不可核对。所以按优先级 ② 用 Khronos/LunarG 官方 Runtime：`vulkan-1.dll` 只导入 `ADVAPI32 / CFGMGR32 / KERNEL32` 三个系统 DLL，零额外运行库依赖，且带正式版本号。

## 4. 运行时文件清单（哪些进包、哪些不进）

上游 mpv 包内共 9 文件 / 3 目录。`scripts/fetch-mpv.ps1` 用「排除清单」而不是白名单：只排除下表标 ❌ 的路径，**上游将来新增的文件会自动进包**（进完再人工确认）。两个额外文件（`vulkan-1.dll`、`VulkanRT-License.txt`）从 LunarG 包取。

| 相对路径 | 字节 | 大小 | 进包 | 说明 |
|---|---:|---:|:---:|---|
| `mpv.exe` | 123,330,048 | 117.62 MiB | ✅ | 播放器本体（静态链接，见 §5.1） |
| `vulkan-1.dll` | 1,720,248 | 1.64 MiB | ✅ | Vulkan 加载器，mpv.exe 硬依赖（见 §5.4、§6） |
| `VulkanRT-License.txt` | 4,008 | 3.9 KiB | ✅ | Vulkan Runtime 许可文本（MIT + Apache-2.0，见 §10） |
| `mpv.com` | 3,584 | 3.5 KiB | ✅ | 控制台外壳（见 §5.2） |
| `mpv\fonts.conf` | 2,522 | 2.46 KiB | ✅ | fontconfig 配置（见 §5.3） |
| `doc\manual.pdf` | 1,050,116 | 1.00 MiB | ❌ | 上游 PDF 手册，运行不读 |
| `doc\mpbindings.png` | 190,376 | 185.9 KiB | ❌ | 手册配图 |
| `installer\updater.ps1` | 27,514 | 26.9 KiB | ❌ | zhongfly 的自动更新器 |
| `updater.bat` | 818 | 818 B | ❌ | 自动更新入口 |
| `mpv-register.bat` | 202 | 202 B | ❌ | 注册资源管理器右键/关联 |
| `mpv-unregister.bat` | 206 | 206 B | ❌ | 反向注册 |
| **入包合计（5 个文件）** | **125,060,410** | **119.27 MiB** | | |
| mpv 包全量解压 | 124,605,386 | 118.84 MiB | | 被排除的 6 个文件合计 1,269,232 B（1.21 MiB） |
| LunarG 包全量解压 | ~82 MB | | | 含 x86 DLL、两个 PDB、vulkaninfo，只取 x64 DLL + 许可 |

排除理由（不是体积问题 —— mpv 包里这 6 个被排除文件加起来才 1.21 MiB）：

- `doc\*`：给用户看的离线手册，运行期不读。真要给用户手册，README 放链接更好。
- `installer\updater.ps1` + `updater.bat`：zhongfly 自更新器，会联网把 `mpv.exe` 换成最新构建 —— 那会绕过我们 pin 的版本和 SHA256 校验，**必须排除**。
- `mpv-register.bat` / `mpv-unregister.bat`：把 mpv 注册进「打开方式」/右键菜单，会和 NSIS 安装包自己的 `fileAssociations`（11 种视频扩展名）打架，且卸载时会留注册表垃圾。

## 5. 为什么必须带这些文件（每个的判据）

### 5.1 `mpv.exe`：唯二的真正必需文件之一，单文件自包含

用 `pefile` 独立核对（2026-11-19）：

- PE `Subsystem = 2`（GUI 子系统，见 §7）；**延迟导入表为空**（没有 `delay-load` 兜底）。
- 导入表 47 个 DLL：46 个是 Windows 系统 DLL / API-set（`KERNEL32/USER32/GDI32/ADVAPI32/SHELL32/SHCORE/DWrite/d2d1/ole32/OLEAUT32/SETUPAPI/WINMM/WS2_32/…`），剩下 1 个就是 **`vulkan-1.dll`**。
- FFmpeg（libavcodec/libavformat/…）、libass、libplacebo、fontconfig 全部**静态链进 exe** → 目录里没有别的第三方 `.dll` 要搬（zhongfly 包本来也没有）。
- 二进制里有 `/__w/mpv-winbuild/mpv-winbuild/mpv-winbuild-cmake/src_packages/...` 这样的构建路径字符串，可用来核对构建来源（印证 §2 的构建链）。

结论：播放能力全在这一个 117.62 MiB 的 exe 里，**换版本只能整文件替换**，不能打补丁、不能只换 libav*。

### 5.2 `mpv.com`：3.5 KiB 的控制台外壳，用于一切可观测性

实测（2026-11-19）：

| 调用方式 | 耗时 | 输出行数 | 退出码 |
|---|---:|---:|---:|
| `& mpv.exe --version`（PowerShell 直接调） | 12 ms | **0** | 空（GUI 子系统不接控制台） |
| `& mpv.com --version` | 268 ms | 12 | 0 |
| `mpv.exe --version` + 重定向 stdio（`ProcessStartInfo`） | 90 ms | 12 | 0 |

`mpv.com` 只导入 `KERNEL32.dll`（pefile 核对），作用就是把控制台接给 mpv.exe。

用途：`fetch-mpv.ps1` 的版本自检、`--list-options` 之类排障、看 IPC 日志。没有它播放不受影响，但所有命令行可观测性都丢，而且**测试脚本里 `& mpv.exe --version` 会静默拿到空输出**（这次就踩到了）。3.5 KiB，必须带。

### 5.3 `mpv\fonts.conf`：2.5 KiB，可选但保留

- 内容：fontconfig 默认配置，只列字体目录 `<dir>WINDOWSFONTDIR</dir>`、`<dir>WINDOWSUSERFONTDIR</dir>`、XDG fonts 与缓存目录。
- mpv 的配置文件搜索路径是 `home → old_home → osxbundle → exe_dir → global`（[`options/path.c`](https://github.com/mpv-player/mpv/blob/v0.42.0/options/path.c)）；Windows 上最后一档 `global` 的解析结果就是 **`<exe 所在目录>/mpv`**（[`osdep/path-win.c`](https://github.com/mpv-player/mpv/blob/v0.42.0/osdep/path-win.c) 原文注释「Not really true, but serves as a way to return a lowest-priority dir.」）→ 这就是上游把 `fonts.conf` 放在 `mpv\` 子目录的原因。`sub/ass_mp.c` 里 `mp_find_config_file(..., "fonts.conf")` 就是从这个路径找。
- 但**默认不需要它**：这份构建的 libass 同时编进了 DirectWrite 与 fontconfig 两个 provider（exe 内字符串可见 `font-provider`、`directwrite (with GDI)`、`fontconfig`、`Using font provider %s`），Windows 上 autodetect 会选 DirectWrite，系统字体照样能匹配。
- 另外 **`--no-config` 会让所有平台配置路径返回 NULL**（同上 `options/path.c` 原文注释「Return NULL for all platform paths if --no-config is passed」）→ 方案里如果按 spike 那样用 `--no-config` 启动 mpv，这个 `fonts.conf` 根本不会被读。
- **保留的理由**：2.5 KiB、和上游布局一致、将来去掉 `--no-config` 或显式 `--sub-font-provider=fontconfig` 时立刻可用。
- 反向注意：`<exe>/mpv/` 同时是 `mpv.conf` / `input.conf` 的搜索位置，**不要往这个目录里放这两类文件**，否则 mpv 会读到我们不想要的原生配置（当前启动参数是 `--no-config`）。

### 5.4 `vulkan-1.dll`：另一个「缺了起不来」的文件

- `mpv.exe` 对它是**普通导入**（pefile：`DIRECTORY_ENTRY_IMPORT` 含 `vulkan-1.dll`，延迟导入表为空）→ 进程加载时由 Windows 加载器解析，缺了会在进入 `main` 之前直接失败：**没有窗口、没有日志、双击没反应**。
- `vulkan-1.dll` **不是 Windows 自带**，随显卡驱动 / Vulkan runtime 安装。zhongfly 的包不带它，所以之前的版本在「干净 Windows / LTSC / 没装显卡驱动的虚拟机」上必然起不来。
- 官方旁证：mpv 官方 CI 在 2024-05-17 特意把 `vulkan-1.dll` 打进 Windows 包（commit [`0125d3595`](https://github.com/mpv-player/mpv/commit/0125d359545ba2081a899834f80eeca5a721f33a)，提交说明原文「vulkan-1.dll is packaged, but is not neccessary in most cases where Vulkan Loader is already instaled by GPU driver.」，拼写为原文）；shinchiro/zhongfly 的包不带，社区也有「vulkan-1.dll was not found」的报错。
- 放到 `mpv.exe` 同目录即可生效：Windows 加载器搜索顺序里**应用目录优先于 System32**（实测见 §6），所以本机装了驱动也不会冲突（同一个 loader 家族，版本还正好一致 1.4.341.0）。

### 5.5 为什么不带 `doc\` 与 `installer\`

见 §4 表下三条理由：文档不读、自更新器会破坏版本固定、注册脚本与 NSIS 文件关联冲突。

## 6. Vulkan 加载器的验证与边界

本机实测（2026-11-19，运行时目录复制到 `tmp\mpv-selfcheck2` 隔离跑）：

1. `mpv.com --version`（在隔离副本目录里）→ exit 0，首行 `mpv v0.42.0-101-gf92afa75c …`。
2. 从隔离副本启动 `mpv.exe --no-config --idle --vo=null --ao=null`，枚举进程模块：**实际加载的是 `H:\Project\Bplayer\tmp\mpv-selfcheck2\vulkan-1.dll`**，不是 `C:\Windows\System32\vulkan-1.dll`（System32 里那个 1.73 MB 的 v1.4.341.0 确实存在）→ 证明 app 目录优先级生效，bundled loader 被真实使用。
3. 用 Vulkan 输出实跑一帧：`mpv.com --no-config --ao=null --vo=gpu --gpu-api=vulkan --frames=1 test.mp4` → exit 0，日志 `VO: [gpu] 640x360 yuv420p` → loader 与驱动 ICD 握手正常。

**边界（必须说清）**：我们**无法在不改系统的前提下证明**「mpv 完全不依赖系统 DLL」——本机 System32 仍有 vulkan-1.dll，不能卸载来做对照实验，所以「删掉系统那份也能跑」这一条**没有实测**。能证明的是两条更硬的：① `mpv.exe` 的导入表逐项核过，除 `vulkan-1.dll` 外**全部**是 Windows 自带 DLL/API-set；② `vulkan-1.dll` 自身的导入只有 `ADVAPI32/CFGMGR32/KERNEL32` 三个系统 DLL（无 VCRUNTIME/MSVCP 之类）。⇒ 除了已随包的这一个文件，不存在其他外部 DLL 依赖。要拿到更强的证据，需要在**没有 Vulkan 运行库的干净虚拟机**里跑一次（本次未做；要真验的话我随时可以拉个 VM 跑）。

## 7. 集成注意（给 Rust 侧）

1. **`mpv.exe` 是 GUI 子系统（PE Subsystem=2），不是控制台程序。** PowerShell 里 `& .\mpv.exe --version` 12 ms 就返回、**输出 0 行**；不要据此判断「mpv 没运行/没输出」。Rust 侧用 `std::process::Command` **显式 `Stdio::piped()`**（或重定向到文件）才能拿到 stdout/stderr（本机实测 90 ms / 12 行）；不重定向就什么也拿不到。
2. **命令行排障用随包的 `mpv.com`**（console 外壳，只导入 KERNEL32）：`mpv.com --version`、`mpv.com --list-options`。**应用内不要 spawn `mpv.com`** —— 它会给进程附一个控制台窗口（闪烁），播放器请 spawn `mpv.exe`。
3. 版本健康检查的判据：捕获到的 stdout 首行匹配 `^mpv v`（当前为 `mpv v0.42.0-101-gf92afa75c Copyright © 2000-2026 …`），退出码 0。
4. **`vulkan-1.dll` 必须和 `mpv.exe` 同目录**（已保证）；如果以后把 exe 挪到别处（例如解压到 `%TEMP%` 运行），必须连 DLL 一起搬，否则又回到「双击没反应」。
5. 打包时 `bundle.resources` 要把整个 `resources/mpv/` 目录带进安装目录（同 §11 的说明），Rust 侧用 `BaseDirectory::Resource` 解析到 `<install>/mpv/mpv.exe`；解析失败时的兜底见仓库 AGENTS.md 的 ffmpeg 定位思路。

## 8. 体积与安装包增量

| 口径 | 字节 | 大小 |
|---|---:|---:|
| 入包文件（5 个） | 125,060,410 | 119.27 MiB |
| mpv 上游 .7z | 34,005,295 | 32.43 MiB |
| Vulkan 上游 .zip | 20,000,413 | 19.07 MiB |
| 实测：`7z a -m0=lzma -mx=9`（无 BCJ，压 mpv.exe） | 33,169,131 | 31.64 MiB（26 s，`-mmt=4`） |
| 实测：同算法压 `vulkan-1.dll` + `VulkanRT-License.txt` | 320,562 | 313 KiB |
| 压缩后合计（估算安装包增量） | 33,489,693 | **31.94 MiB** |

安装包增量估算依据：

- Tauri 的 NSIS 打包器默认用 **LZMA** 压缩（`crates/tauri-bundler/src/bundle/windows/nsis/mod.rs`：`NsisCompression::Lzma` 是默认值，映射到 NSIS 的 `lzma`），没有 BCJ/BCJ2 这类 x86 滤镜。
- 用同算法（LZMA mx9，无 BCJ）实测：mpv.exe = 31.64 MiB，vulkan 相关 = 0.31 MiB，合计 **31.94 MiB**；上游用更强的 LZMA2+BCJ2 把「mpv.exe + 1.21 MiB 文档」压到 32.43 MiB，两者同量级。
- ⇒ **NSIS 安装包预计增大 约 32–34 MB**（比只带 mpv.exe 的估算多约 0.3 MB）。安装后磁盘占用 **+119.27 MiB**。
- 迁移方案里还要删掉随包的 `ffmpeg.exe`（3,474,944 B = 3.31 MiB，压缩后约 3 MB）→ **净增约 29–31 MB**。

⚠️ **git**：`src-tauri/resources/mpv/` 是 119.3 MiB 二进制，**不要提交进 git**（该 `.gitignore` 条目由 lead 负责）。

## 9. 如何更新版本

### 9.1 更新 mpv（常规操作）

1. 到 [zhongfly/mpv-winbuild releases](https://github.com/zhongfly/mpv-winbuild/releases) 选新 tag（形如 `YYYY-MM-DD-<sha>`），取 **`mpv-x86_64-YYYYMMDD-git-<sha>.7z`**。不要 `x86_64-v3`（AVX2 要求）、不要 `aarch64`、不要 `mpv-dev-*`（libmpv DLL 包）。
2. 从 GitHub API `/repos/zhongfly/mpv-winbuild/releases/tags/<tag>` 读该资产的 `size` 和 `digest`（`sha256:…`）；或下载 release 的 `sha256.txt` 对照。
3. 改 `scripts/fetch-mpv.ps1` 的 `-Url`、`-Sha256`、`-Bytes` 三个默认值；然后跑
   ```powershell
   pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Force -Proxy http://127.0.0.1:7897
   ```
   （`-Force` 会重下 mpv 34 MB + Vulkan 20 MB；只想复核不改版本时**不要**加 `-Force`。）
4. 看输出里的「运行时文件」列表：如果多出 `mpv.exe / mpv.com / mpv\fonts.conf / vulkan-1.dll / VulkanRT-License.txt` 之外的文件，判断要不要收（脚本按排除清单走，新文件会自动带上）。
5. 更新本文件：§2（版本/commit/FFmpeg 版本、`--version` 输出）、§3.1（大小/SHA256）、§4（体积表）、§8（压缩实测）。
6. 起程序播一个带 ASS 字幕的片 + 一个 HEVC/AV1 片，确认字幕字体、硬解和 `--wid` 嵌入都正常（内核改动都要真跑，见仓库 AGENTS.md §4）。
7. 越早越好：zhongfly 只留 30 天构建，别 pin `latest`（随时会漂）。

### 9.2 更新 Vulkan 加载器（只在需要时）

一般**不用**跟着 mpv 升级。确实要换时：

1. 到 <https://vulkan.lunarg.com/sdk/home#windows> 取当前版本的 `VulkanRT-X64-<版本>-Components.zip`，或把现有 URL 里的 `1.4.341.0` 换成新版本号。
2. 本地下载后算 SHA256 与字节数，改脚本的 `-VulkanUrl` / `-VulkanSha256` / `-VulkanBytes`，再 `-Force` 跑一次。
3. 跑 §6 的三条验证（隔离副本版本、模块路径、Vulkan 输出一帧）。
4. 更新本文件 §2/§3.2/§4/§8 里对应的版本、SHA256、体积。
5. 注意 LunarG 包有 20 MB，但只取其中的 `x64/vulkan-1.dll` 和 `VulkanRT-License.txt`；`x86/`、PDB、`vulkaninfo.exe` 都不进包。

## 10. 许可证要点

### 10.1 mpv + FFmpeg（GPLv3 组合；结论全部引用 `research/mpv-windows-facts.md` §2，本页不另行推论）

- **许可定性**：mpv 源码是 GPL-2.0-or-later；但官方 Windows「full」构建与 shinchiro 构建链接的 FFmpeg 是 `--enable-gpl --enable-version3`，因此**实际按 GPLv3 分发**（facts §2.1，含 mpv 0.42.0 release notes 原文）。zhongfly 基于 shinchiro 的构建体系（README「Based on …」+ exe 内构建路径字符串可证），属于同一个 FFmpeg 配置组合；**facts §2.1 明确标注「zhongfly 未逐项核实其 ffmpeg.cmake」**，本页沿用该标注：按 GPLv3 处理，不去假设例外。
- **不会传染主程序**：跟 MIT 主程序放在同一个安装包/介质里属于「聚合（aggregate）」，GPLv2 §2 末段与 FSF FAQ 都明确不因此把主程序纳入 GPL（facts §2.2）。本方案是「独立进程 + `--wid` + JSON IPC」，facts §2.3 只列 FSF 原文、不下法律结论；我们按最保守口径准备合规材料。
- **分发义务（GPLv3 §6）**：以目标码形式分发时要①附许可证全文，②提供获取对应源码的方式（或书面要约），③不得加额外限制，④不得修改后闭源发布。
- **特别注意**：zhongfly 包内**没有任何许可证文本**（facts §1.3 本机解压实测）；官方 full 包附的也只是 GPLv2 文本、不是实际的 GPLv3 组合文本。所以**许可证全文必须我们自己补**。

### 10.2 `vulkan-1.dll`（MIT + Apache-2.0）

- LunarG 包的 `VulkanRT-License.txt` 原文：「The Vulkan Runtime is comprised of 100% open-source components (MIT, and Apache 2.0).」文件里带了完整 MIT 文本与 Apache-2.0 的授权声明。
- 我们**已把这个许可文本随包放在 `resources/mpv/VulkanRT-License.txt`**（4 KB）→ 安装目录里自带，满足「随二进制分发许可与版权声明」的基本要求。
- Apache-2.0 的完整文本上游只给了链接（「You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0」）。严格合规（Apache-2.0 §4(a)：给收件人一份 License 副本）建议在 `licenses/` 里同时放 **Apache-2.0 全文**（以及 MIT 全文，虽已随包）。这是打包阶段的待办，列在下面清单。
- 我们不修改 `vulkan-1.dll`，原样分发。

### 10.3 发版前的合规清单（都还没做，属于打包任务，需要新增 `licenses/` 并改 `bundle.resources` —— 本次按约束没动 `tauri.conf.json`）

- [ ] 安装包内放 **GPLv3 全文**：`licenses/GPL-3.0.txt`（官方文本：<https://www.gnu.org/licenses/gpl-3.0.txt>）。
- [ ] 安装包内放 **Apache-2.0 全文**：`licenses/Apache-2.0.txt`（<https://www.apache.org/licenses/LICENSE-2.0.txt>），对应随包的 `vulkan-1.dll`。
- [ ] 安装包内放**源码获取说明**：`licenses/mpv-SOURCE.txt`，至少包含
  - mpv：<https://github.com/mpv-player/mpv/tree/f92afa75cd>（对应 tag 可用 `v0.42.0` + 101 提交定位）
  - FFmpeg：<https://github.com/FFmpeg/FFmpeg/commit/3a78197c4>
  - 构建脚本：<https://github.com/zhongfly/mpv-winbuild>、<https://github.com/shinchiro/mpv-winbuild-cmake>
  - 一句话声明：**我们未修改这些二进制，源码即上述 commit**（如果将来打补丁，必须提供修改后的源码）。
- [ ] README / 发布页加一句：「本软件内置 mpv（GPLv3）、FFmpeg（GPLv3）与 Vulkan 加载器（MIT/Apache-2.0），许可与源码获取方式见 `licenses/`」。
- [ ] 不要把 mpv 代码静态链进主程序（本方案不涉及）。
- [ ] 建议在 Release 资产里同时提供源码归档或指向上述 commit 的说明（GPLv3 §6(d) 的「等价访问」路线更省事）。

## 11. 复现与自检

```powershell
# 首次：下载 mpv + Vulkan 两个包 → 校验 → 解压 → 原子落位 → 跑 mpv --version
pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Proxy http://127.0.0.1:7897

# 第二次：已就绪则跳过（幂等）
pwsh -NoProfile -File scripts/fetch-mpv.ps1

# 强制重拉 / 换个目录 / 只看配置
pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Force
pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Dest tmp\mpv-runtime
pwsh -NoProfile -File scripts/fetch-mpv.ps1 -DryRun
```

判据：

1. `Get-ChildItem -Recurse -File src-tauri\resources\mpv` → 恰好 5 个文件，合计 125,060,410 B。
2. `& src-tauri\resources\mpv\mpv.com --version` → 首行 `mpv v0.42.0-101-gf92afa75c …`；**直接调 `mpv.exe` 不会输出**（GUI 子系统，见 §7），必须走 `mpv.com` 或重定向 stdio。
3. 再跑一次脚本 → 「已存在可用运行时，跳过下载」。
4. 单文件核对：`mpv.exe` `4B441DAFF2C57D777BA5909336B90B65BFDAB4E84CCCE8BA5E862AA1F04BED08`、`mpv.com` `08064FC5BF85217FB685931EDA99740D1DE876E5DEF5958E6B32B3B0FF91C5E6`、`mpv\fonts.conf` `CCB1A61F4B42A150CA9935C164697BD32174A848205F6BC261C22BC56ABE47A1`、`vulkan-1.dll` `98BC6E33B384F83E8CC36174CE1BA81357611D0CBE03462E1CA58D0663034039`、`VulkanRT-License.txt` `404DEB98DABF3E54BF9070D59676B31D69A3DA2F9F6E56BDF09AD315C04C718C`。
5. （可选）验证加载器真的来自包内，而不是 System32：

   ```powershell
   $dir = "src-tauri\resources\mpv"
   $p = Start-Process -FilePath "$dir\mpv.exe" -WorkingDirectory $dir `
        -ArgumentList '--no-config','--idle','--vo=null','--ao=null' -PassThru
   Start-Sleep -Milliseconds 1200
   ($p.Modules | Where-Object { $_.ModuleName -eq 'vulkan-1.dll' }).FileName   # 应指向 $dir\vulkan-1.dll
   Stop-Process -Id $p.Id -Force
   ```

脚本行为约定：下载写 `tmp/mpv-fetch/*.part` → 校验体积 + SHA256 → 解压到 `tmp/mpv-fetch/{staging,vulkan-staging}` → 只把需要的东西组装到 `tmp/mpv-fetch/payload`（mpv 包按排除清单，LunarG 包只取 x64 DLL + 许可文本）→ **先备份旧目录再重命名落位**（失败自动回滚）→ 清理临时文件。`tmp/` 已在 `.gitignore` 里。

## 12. 相关文档

- [`research/mpv-windows-facts.md`](mpv-windows-facts.md)：Windows 构建/许可/IPC 事实核查（§1.3 各包内文件、§2.1/2.2 许可义务、§2.3 IPC 与独立程序）
- [`research/mpv-spike-embed.md`](mpv-spike-embed.md)：mpv 子窗口 + 透明 WebView2 叠层实测
- [`research/mpv-migration-plan.md`](mpv-migration-plan.md)：迁移方案与体积取舍
- [`scripts/fetch-mpv.ps1`](../scripts/fetch-mpv.ps1)：拉取脚本
