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

Windows 10 / 11（x64），需要 WebView2 运行时。

## 构建

需要 Node.js 18+ 和 Rust 工具链。mpv 运行时（约 120 MB）不在仓库里，首次构建前先拉取：

```powershell
npm install
pwsh -NoProfile -File scripts/fetch-mpv.ps1   # 固定 URL + SHA256，已存在则跳过
npm run build
```

安装包与更新清单 `latest.json` 统一输出到仓库根目录的 `dist/`（已加入 `.gitignore`，不入库）；`src-tauri/target/release/bundle/nsis/` 只是 Tauri 的中间目录，打包成功后产物会被移走。

安装包文件名会先把空白替换成点号（例如 `Danmuku.Video.Player_2.0.0_x64-setup.exe`），生成的就是适合直接上传 GitHub Release 的资产名；`npm run build -- --no-bundle` 只编 exe，不会改动已有安装包。

## 弹幕文件获取

可以让你的 agent 帮你从 B 站获取指定视频/剧集的弹幕文件，参考仓库的 skill（`SKILL/SKILL_GET_Bilidanmu.md`）；本播放器不提供弹幕文件。

## 许可证

GPL-3.0-or-later。安装包内含预编译的 mpv（链接 GPL 版 FFmpeg），整包按 GPLv3 分发；第三方组件与对应源码获取方式见 `src-tauri/resources/licenses/THIRD-PARTY.md`。

## 致谢

- [mpv](https://mpv.io/) — 解码、音频与字幕渲染内核
- [ArtPlayer](https://github.com/zhw2590582/ArtPlayer) — 界面层与弹幕插件
