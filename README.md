欢迎查看 本播放器的移动版本 [android-danmuku-video-player](https://github.com/tiny-andr/android-danmuku-video-player)

# danmuku-video-player

本地视频弹幕播放器（Danmuku Video Player 桌面版）：打开本机视频，自动加载同名弹幕与字幕一起播放。

![播放器界面](docs/screenshot.png)

## 功能

- **MKV / HEVC / DTS / TrueHD / AC-3 直接播**，内置 mpv 解码，不转码、不落盘、不改原文件
- 内嵌字幕（含 PGS 位图与 ASS 特效）由播放器直接渲染，字号 / 颜色 / 描边 / 延迟都可调
- 视频与同目录同名 `.xml` / `.json` 弹幕自动配对，兼容 B 站导出格式；弹幕参数可调，屏蔽词即时生效
- 拖入文件夹即生成剧集播放列表，换集连播、断点续播、记住播放位置

## 运行要求

Windows 10 1809+ / Windows 11（x64）。应用需要 Microsoft Edge WebView2 运行时；正式安装器已内嵌微软签名的官方 Evergreen bootstrapper，检测到缺失时会静默安装（这一步需要联网），已有运行时则跳过。主程序同目录随包附带 VC++ 2015-2022 x64 运行库（`MSVCP140.dll` 等三份）和 mpv/Vulkan 运行时，不要求预装 VC++ 运行库或 mpv。

## 构建

需要 Node.js 18+、Rust 工具链、PowerShell 7 和 Inno Setup 6（`ISCC.exe`，也可用 `-Iscc` / `ISCC_EXE` 指定）。mpv 运行时（约 120 MB）不在仓库里，首次构建前先拉取：

```powershell
npm install
pwsh -NoProfile -File scripts/fetch-mpv.ps1   # 固定 URL + SHA256，已存在则跳过
npm run build                                 # = pwsh -NoProfile -File installer/build.ps1
```

正式 Windows 打包只有一个 Inno Setup 安装器：`src-tauri/Cargo.toml` 的 `[package] version` 是唯一版本源（构建脚本先同步 `package.json` / `tauri.conf.json` / `package-lock.json` 派生副本）；Tauri 仅用 `--no-bundle` 构建应用，再由 `installer/DanmukuVideoPlayer.iss` 打包白名单载荷并编译。脚本编译前验证 `installer/redist/MicrosoftEdgeWebview2Setup.exe` 是已审阅的官方微软有效签名文件，编译后从最终字节计算大小/SHA-256，写出 `dist/latest.json` 并逐项核对。安装器与清单统一输出在仓库根 `dist/`（已 gitignore）；Windows 安装包固定命名为 `<产品名称>-v<版本号>-<平台>-<架构>.exe`（文件名里的版本带 `v` 前缀，平台/架构显式写为 `win-x64`；清单的 `version` 字段仍是不带 `v` 的数字版本），本仓库当前产物是 `Danmuku.Video.Player-v2.0.2-win-x64.exe`。`npm run build:app` 只编 release exe，不变动已有安装包或清单；脚本本身不安装、不启动、不签名、不上传。

`dist/` 里旧名 `Danmuku.Video.Player_*_x64-setup.exe` 是历史 Tauri NSIS 产物、`DanmukuVideoPlayer-Setup-*.exe` 是迁移初期旧 Inno 命名，均仅供归档，不再由构建、更新清单或应用内更新接受；现行正式产物统一为 `Danmuku.Video.Player-v*-win-x64.exe`。首次从旧 NSIS 版迁到新版只需运行一次新 Inno 安装器：即使旧版和它的 mpv 子进程仍在运行，安装器也会直接结束旧安装目录里的进程并等待退出，再静默调用旧卸载器清理其登记和程序文件、继续安装新版，不需要先手动关闭旧版；`%APPDATA%\com.danmuku.video.player` 下的用户数据保留。旧版应用内更新器只会 NSIS `/S /R`，不能自动驱动新安装器。新安装器不再抢占系统视频默认打开方式，运行中卸载会先结束本应用进程再删净安装文件，也只清本应用自有登记和保留用户数据。

安装器验证分两层：`npm run test:packaging` 做版本/命名/载荷白名单/双退出策略/Rust↔安装器常量等静态契约；真实安装、覆盖升级、运行中/托盘隐藏卸载、静默自升级等运行时矩阵需在一次性 Windows 沙箱执行，不能用静态测试代替。

## 弹幕文件获取

可以让你的 agent 帮你从 B 站获取指定视频/剧集的弹幕文件，参考仓库的 skill（`SKILL/SKILL_GET_Bilidanmu.md`）；本播放器不提供弹幕文件。

## 许可证

GPL-3.0-or-later。安装包内含预编译的 mpv（链接 GPL 版 FFmpeg），整包按 GPLv3 分发；第三方组件与对应源码获取方式见 `src-tauri/resources/licenses/THIRD-PARTY.md`。

## 致谢

- [mpv](https://mpv.io/) — 解码、音频与字幕渲染内核
- [ArtPlayer](https://github.com/zhw2590582/ArtPlayer) — 界面层与弹幕插件
