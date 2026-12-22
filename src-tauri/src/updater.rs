//! 软件更新：读取静态版本清单、下载安装包并校验 SHA-256、启动安装程序。
//!
//! 清单固定放在 GitHub Release 的 `latest.json` 资产里（普通文件下载，不走 GitHub
//! REST API，因此不受匿名 API 每小时 60 次限流）。清单是信任锚：安装包下载地址以后
//! 即使换成 CDN/镜像，只要清单里的 sha256 与大小对得上，被替换的文件就装不上。
//! 缺 SHA-256 / 大小或字段不合法时直接拒绝下载，不写盘、不发请求。

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, Once};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};

pub const MANIFEST_URL: &str =
    "https://github.com/tiny-andr/danmuku-video-player/releases/latest/download/latest.json";
pub const RELEASES_PAGE: &str = "https://github.com/tiny-andr/danmuku-video-player/releases";
const UA: &str = "Danmuku-Video-Player-Updater";
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_BUF: usize = 64 * 1024;
const ASSET_PREFIX: &str = "Danmuku.Video.Player_";
const ASSET_SUFFIX: &str = "_x64-setup.exe";
const WINDOWS_PLATFORM: &str = "windows-x64";

static CRYPTO_INIT: Once = Once::new();

/// ureq 的 tls 走 rustls；rustls 0.23 需要进程里装好一个加密提供者，
/// 否则第一次 HTTPS 请求会 panic。和 hermes 的 Windows 客户端用同一套 ring 提供者。
#[allow(deprecated)] // rustls 提示 ring 默认提供者缺后量子算法；这里只需要普通 HTTPS 校验
fn ensure_crypto_provider() {
    CRYPTO_INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateAsset {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FoundUpdate {
    pub version: String,
    pub notes: String,
    pub asset: UpdateAsset,
}

/// 最近一次下载并通过大小 + SHA-256 校验的安装包路径。
/// `updater_install` 只认这份路径，不接受前端随手传任意 exe 来执行。
#[derive(Default)]
pub struct VerifiedDownload {
    path: Mutex<Option<PathBuf>>,
}

fn download_dir() -> PathBuf {
    std::env::temp_dir().join("bplayer-updater")
}

/// 按点分隔的数字比较，缺的段当 0；与前端 `compareVersions` 口径一致。
pub fn compare_versions(a: &str, b: &str) -> i32 {
    let pa = version_parts(a);
    let pb = version_parts(b);
    let n = pa.len().max(pb.len());
    for i in 0..n {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return if x > y { 1 } else { -1 };
        }
    }
    0
}

fn version_parts(v: &str) -> Vec<i64> {
    v.split('.').map(js_parse_int).collect()
}

/// `parseInt(part, 10) || 0` 的 Rust 版本：跳过前导空白与符号，取最长数字前缀。
fn js_parse_int(part: &str) -> i64 {
    let bytes = part.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] as char).is_ascii_whitespace() {
        i += 1;
    }
    let mut neg = false;
    if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
        neg = bytes[i] == b'-';
        i += 1;
    }
    let start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if start == i {
        return 0;
    }
    let n: i64 = part[start..i].parse().unwrap_or(i64::MAX);
    if neg {
        -n
    } else {
        n
    }
}

/// 安装包名必须是我们自己发布的 NSIS 安装包命名，且不能带路径分隔符/上跳。
/// 防止缺字段或恶意清单把任意文件名（例如 `..\..\x.exe`）带进临时目录。
fn is_installer_asset(name: &str) -> bool {
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return false;
    }
    match name.strip_prefix(ASSET_PREFIX) {
        Some(rest) => rest.len() > ASSET_SUFFIX.len() && rest.ends_with(ASSET_SUFFIX),
        None => false,
    }
}

fn asset_digest_ok(asset: &UpdateAsset) -> bool {
    is_installer_asset(&asset.name)
        && asset.size > 0
        && asset.sha256.len() == 64
        && asset.sha256.bytes().all(|b| b.is_ascii_hexdigit())
}

/// True when the asset has both a usable digest/size and an HTTPS download URL.
pub fn asset_is_verifiable(asset: &UpdateAsset) -> bool {
    asset_digest_ok(asset) && asset.url.starts_with("https://")
}

pub fn missing_digest_message() -> String {
    format!(
        "该版本安装包缺少有效的 SHA-256 摘要或大小信息，已拒绝自动下载。请到 {RELEASES_PAGE} 手动下载。"
    )
}

fn check_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(true)
        .timeout(CHECK_TIMEOUT)
        .build()
}

fn download_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(true)
        .timeout_connect(CONNECT_TIMEOUT)
        .build()
}

fn http_error(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, _) => format!("更新服务器返回 HTTP {code}"),
        ureq::Error::Transport(t) => format!("网络请求失败：{t}"),
    }
}

/// 解析静态清单；只有清单版本高于 `current_version` 才返回 `Some`。
/// 同时兼容按平台分列的 `platforms.windows-x64` 和单平台简写 `asset`。
fn parse_manifest(text: &str, current_version: &str) -> Result<Option<FoundUpdate>, String> {
    let manifest: Value =
        serde_json::from_str(text).map_err(|e| format!("更新清单不是有效 JSON：{e}"))?;
    let tag = manifest.get("version").and_then(Value::as_str).unwrap_or("");
    let version = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(tag)
        .trim()
        .to_string();
    if version.is_empty() {
        return Err("更新清单缺少 version".to_string());
    }
    if compare_versions(&version, current_version) <= 0 {
        return Ok(None);
    }
    let platform = manifest
        .get("platforms")
        .and_then(|p| p.get(WINDOWS_PLATFORM))
        .or_else(|| manifest.get("asset"))
        .ok_or_else(|| "更新清单缺少 Windows 安装包信息".to_string())?;
    let name = platform
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !is_installer_asset(&name) {
        return Err(format!("更新清单里的安装包名称不合法：{name}"));
    }
    let url = platform
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if url.is_empty() {
        return Err("更新清单缺少安装包下载地址".to_string());
    }
    if !url.starts_with("https://") {
        return Err("更新清单里的安装包下载地址不是 HTTPS".to_string());
    }
    Ok(Some(FoundUpdate {
        version,
        notes: manifest
            .get("notes")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        asset: UpdateAsset {
            name,
            size: platform.get("size").and_then(Value::as_u64).unwrap_or(0),
            sha256: platform
                .get("sha256")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            url,
        },
    }))
}

fn check_with_agent(
    agent: &ureq::Agent,
    url: &str,
    current_version: &str,
) -> Result<Option<FoundUpdate>, String> {
    let response = agent
        .get(url)
        .set("User-Agent", UA)
        .set("Accept", "application/json")
        .call()
        .map_err(http_error)?;
    let body = response.into_string().map_err(|e| e.to_string())?;
    parse_manifest(&body, current_version)
}

pub fn check(current_version: &str) -> Result<Option<FoundUpdate>, String> {
    ensure_crypto_provider();
    let agent = check_agent();
    check_with_agent(&agent, MANIFEST_URL, current_version)
}

/// 下载安装包到 `dir`，边下边回报进度；大小与 SHA-256 都对上才返回路径。
/// 校验失败/中途失败会删除半成品，绝不把未校验的文件留给安装步骤。
pub fn download(
    asset: &UpdateAsset,
    dir: &Path,
    on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    if !asset_is_verifiable(asset) {
        return Err(missing_digest_message());
    }
    ensure_crypto_provider();
    let agent = download_agent();
    download_with_agent(&agent, asset, dir, on_progress)
}

fn download_with_agent(
    agent: &ureq::Agent,
    asset: &UpdateAsset,
    dir: &Path,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    if !asset_digest_ok(asset) {
        return Err(missing_digest_message());
    }
    fs::create_dir_all(dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
    let target = dir.join(&asset.name);
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    let result = (|| -> Result<(), String> {
        let response = agent
            .get(&asset.url)
            .set("User-Agent", UA)
            .call()
            .map_err(http_error)?;
        let total = response
            .header("content-length")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(asset.size);
        let mut reader = response.into_reader();
        let mut file = File::create(&target).map_err(|e| format!("创建安装包文件失败：{e}"))?;
        let mut buf = vec![0u8; READ_BUF];
        let mut done: u64 = 0;
        let mut next_report: u64 = 0;
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => return Err(format!("下载安装包失败：{e}")),
            };
            done += n as u64;
            if done > asset.size {
                return Err(format!(
                    "安装包大小超过清单声明（{} 字节）",
                    asset.size
                ));
            }
            file.write_all(&buf[..n])
                .map_err(|e| format!("写入安装包失败：{e}"))?;
            if done >= next_report {
                on_progress(done, total);
                next_report = done + 128 * 1024;
            }
        }
        file.flush().map_err(|e| format!("写入安装包失败：{e}"))?;
        drop(file);
        on_progress(done, total);
        if done != asset.size {
            return Err(format!(
                "安装包大小不符：清单 {} 字节，实际 {done} 字节",
                asset.size
            ));
        }
        let got = sha256_file(&target)?;
        if !got.eq_ignore_ascii_case(&asset.sha256) {
            return Err("安装包 SHA-256 校验失败，文件可能被篡改或下载不完整。".to_string());
        }
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&target);
        return Err(err);
    }
    Ok(target)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("打开安装包失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; READ_BUF];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// NSIS /S 静默安装，/R 让 Tauri 安装器安装完自动重开程序；
/// 开头等 2 秒是为了让当前进程先完全退出、释放 exe 文件占用。
fn install_command_line(installer: &Path) -> String {
    format!(
        "timeout /t 2 /nobreak >nul & \"{}\" /S /R",
        installer.display()
    )
}

pub fn install_and_restart(installer: &Path) -> Result<(), String> {
    if !installer.is_file() {
        return Err(format!("安装包不存在：{}", installer.display()));
    }
    let line = install_command_line(installer);
    let mut command = crate::proc::hidden_command("cmd.exe");
    command.arg("/c");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.raw_arg(&line);
    }
    #[cfg(not(windows))]
    {
        command.arg(&line);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法启动安装程序：{e}"))
}

pub fn open_releases_page() -> Result<(), String> {
    let line = format!("start \"\" \"{RELEASES_PAGE}\"");
    let mut command = crate::proc::hidden_command("cmd.exe");
    command.arg("/c");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.raw_arg(&line);
    }
    #[cfg(not(windows))]
    {
        command.arg(&line);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("打开发布页失败：{e}"))
}

#[tauri::command]
pub async fn updater_check() -> Result<Option<FoundUpdate>, String> {
    crate::testmode::guard("updater_check")?;
    crate::blocking::blocking(|| check(env!("CARGO_PKG_VERSION"))).await?
}

#[tauri::command]
pub async fn updater_download(
    app: AppHandle,
    asset: UpdateAsset,
    state: State<'_, VerifiedDownload>,
) -> Result<String, String> {
    crate::testmode::guard("updater_download")?;
    let verified = crate::blocking::blocking(move || -> Result<PathBuf, String> {
        let dir = download_dir();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let path = download(&asset, &dir, |done, total| {
            let now = Instant::now();
            if done >= total || now.duration_since(last_emit) >= Duration::from_millis(120) {
                last_emit = now;
                let _ = app.emit(
                    "updater://progress",
                    json!({ "downloaded": done, "total": total }),
                );
            }
        })?;
        Ok(path)
    })
    .await??;
    *state.path.lock().unwrap_or_else(|e| e.into_inner()) = Some(verified.clone());
    Ok(verified.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    state: State<'_, VerifiedDownload>,
) -> Result<(), String> {
    crate::testmode::guard("updater_install")?;
    let path = {
        let guard = state.path.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .clone()
            .ok_or_else(|| "还没有校验通过的更新安装包".to_string())?
    };
    crate::blocking::blocking(move || install_and_restart(&path)).await??;
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn updater_open_releases() -> Result<(), String> {
    crate::testmode::guard("updater_open_releases")?;
    open_releases_page()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest(version: &str) -> String {
        json!({
            "version": version,
            "notes": "修复若干问题\n优化播放",
            "platforms": {
                "windows-x64": {
                    "name": format!("Danmuku.Video.Player_{version}_x64-setup.exe"),
                    "size": 123u64,
                    "sha256": "a".repeat(64),
                    "url": format!("https://github.com/tiny-andr/danmuku-video-player/releases/download/v{version}/Danmuku.Video.Player_{version}_x64-setup.exe")
                }
            }
        })
        .to_string()
    }

    #[test]
    fn compare_versions_dotted_numeric() {
        assert_eq!(compare_versions("2.1.0", "2.1"), 0);
        assert_eq!(compare_versions("2.10.0", "2.9.9"), 1);
        assert_eq!(compare_versions("2.9.9", "2.10.0"), -1);
        assert_eq!(compare_versions("2.0.0", "2.0.0"), 0);
        assert_eq!(compare_versions("2.0.1", "2.0.0"), 1);
        assert_eq!(compare_versions("2.x.0", "2.0.0"), 0);
    }

    #[test]
    fn manifest_offers_only_newer_versions() {
        let text = sample_manifest("2.1.0");
        let found = parse_manifest(&text, "2.0.0").unwrap().unwrap();
        assert_eq!(found.version, "2.1.0");
        assert!(found.notes.contains("修复"));
        assert_eq!(
            found.asset.name,
            "Danmuku.Video.Player_2.1.0_x64-setup.exe"
        );
        assert_eq!(found.asset.size, 123);
        assert!(asset_is_verifiable(&found.asset));
        assert_eq!(parse_manifest(&text, "2.1.0").unwrap(), None);
        assert_eq!(parse_manifest(&text, "2.2.0").unwrap(), None);

        // 带着 v 前缀也认
        let mut with_v: Value = serde_json::from_str(&text).unwrap();
        with_v["version"] = "v2.1.0".into();
        assert_eq!(
            parse_manifest(&with_v.to_string(), "2.0.0")
                .unwrap()
                .unwrap()
                .version,
            "2.1.0"
        );

        // 兼容单平台简写 asset
        let simple = json!({
            "version": "2.1.0",
            "notes": "n",
            "asset": {
                "name": "Danmuku.Video.Player_2.1.0_x64-setup.exe",
                "size": 1,
                "sha256": "b".repeat(64),
                "url": "https://example.invalid/a.exe"
            }
        })
        .to_string();
        assert_eq!(
            parse_manifest(&simple, "2.0.0").unwrap().unwrap().asset.sha256,
            "b".repeat(64)
        );
    }

    #[test]
    fn manifest_rejects_bad_payloads() {
        assert!(parse_manifest("not json", "2.0.0").is_err());
        assert!(parse_manifest("{}", "2.0.0").is_err());
        assert!(parse_manifest(r#"{"version":"2.1.0"}"#, "2.0.0").is_err());

        let mut bad_name: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        bad_name["platforms"]["windows-x64"]["name"] = "evil.exe".into();
        assert!(parse_manifest(&bad_name.to_string(), "2.0.0").is_err());

        let mut traversal: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        traversal["platforms"]["windows-x64"]["name"] =
            "Danmuku.Video.Player_..\\evil_x64-setup.exe".into();
        assert!(parse_manifest(&traversal.to_string(), "2.0.0").is_err());

        let mut no_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        no_url["platforms"]["windows-x64"]["url"] = "".into();
        assert!(parse_manifest(&no_url.to_string(), "2.0.0").is_err());

        let mut http_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        http_url["platforms"]["windows-x64"]["url"] = "http://example.invalid/a.exe".into();
        assert!(parse_manifest(&http_url.to_string(), "2.0.0").is_err());
    }

    #[test]
    fn missing_digest_or_size_is_not_verifiable() {
        let base = UpdateAsset {
            name: "Danmuku.Video.Player_2.1.0_x64-setup.exe".into(),
            size: 123,
            sha256: "a".repeat(64),
            url: "https://example.invalid/a.exe".into(),
        };
        assert!(asset_is_verifiable(&base));
        for bad_sha in ["", "abc", &"a".repeat(63), &"z".repeat(64)] {
            let mut a = base.clone();
            a.sha256 = bad_sha.to_string();
            assert!(!asset_is_verifiable(&a), "sha={bad_sha}");
        }
        let mut no_size = base.clone();
        no_size.size = 0;
        assert!(!asset_is_verifiable(&no_size));
        let mut http = base.clone();
        http.url = "http://example.invalid/a.exe".into();
        assert!(!asset_is_verifiable(&http));
    }

    #[test]
    fn download_refuses_asset_without_digest_before_any_request() {
        let asset = UpdateAsset {
            name: "Danmuku.Video.Player_2.1.0_x64-setup.exe".into(),
            size: 0,
            sha256: String::new(),
            url: "http://127.0.0.1:9/never-requested.exe".into(),
        };
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-nodigest-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let err = download(&asset, &dir, |_, _| {}).expect_err("must refuse");
        assert!(err.contains("SHA-256"), "{err}");
        assert!(err.contains("拒绝"), "{err}");
        assert!(!dir.exists(), "nothing may be created");
    }

    #[test]
    fn installer_command_waits_for_exit_then_silent_restart() {
        let line = install_command_line(Path::new(r"C:\Temp\a b\setup.exe"));
        assert!(line.contains("timeout /t 2"));
        assert!(line.contains(r#""C:\Temp\a b\setup.exe" /S /R"#));
        assert!(install_and_restart(Path::new(r"C:\does\not\exist.exe")).is_err());
    }

    #[test]
    fn download_verifies_size_and_sha256_over_http() {
        let body = b"bplayer-installer-test-payload".to_vec();
        let body_for_server = body.clone();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = std::io::Read::read(&mut stream, &mut request);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_for_server.len()
            );
            let _ = std::io::Write::write_all(&mut stream, header.as_bytes());
            let _ = std::io::Write::write_all(&mut stream, &body_for_server);
        });
        let sha = hex::encode(Sha256::digest(&body));
        let asset = UpdateAsset {
            name: "Danmuku.Video.Player_2.1.0_x64-setup.exe".into(),
            size: body.len() as u64,
            sha256: sha,
            url: format!("http://{addr}/installer.exe"),
        };
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-download-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let mut saw_done = 0u64;
        let path = download_with_agent(&agent, &asset, &dir, |d, _| saw_done = d).unwrap();
        assert_eq!(fs::read(&path).unwrap(), body);
        assert_eq!(saw_done, body.len() as u64);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_rejects_sha256_mismatch_and_removes_file() {
        let body = b"tampered-payload".to_vec();
        let body_for_server = body.clone();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = std::io::Read::read(&mut stream, &mut request);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_for_server.len()
            );
            let _ = std::io::Write::write_all(&mut stream, header.as_bytes());
            let _ = std::io::Write::write_all(&mut stream, &body_for_server);
        });
        let asset = UpdateAsset {
            name: "Danmuku.Video.Player_2.1.0_x64-setup.exe".into(),
            size: body.len() as u64,
            sha256: "0".repeat(64),
            url: format!("http://{addr}/installer.exe"),
        };
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-mismatch-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let err = download_with_agent(&agent, &asset, &dir, |_, _| {}).expect_err("must reject");
        assert!(err.contains("SHA-256"), "{err}");
        assert!(!dir.join(&asset.name).exists(), "bad file must be deleted");
        server.join().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_reads_static_manifest_over_http() {
        let body = sample_manifest("2.1.0");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 2048];
                let _ = std::io::Read::read(&mut stream, &mut request);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
            }
        });
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let url = format!("http://{addr}/latest.json");
        let found = check_with_agent(&agent, &url, "2.0.0").unwrap().unwrap();
        assert_eq!(found.version, "2.1.0");
        assert_eq!(check_with_agent(&agent, &url, "2.1.0").unwrap(), None);
        server.join().unwrap();
    }
}
