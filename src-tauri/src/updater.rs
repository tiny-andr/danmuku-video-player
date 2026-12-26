//! 软件更新：读取静态版本清单、下载安装包并校验大小与 SHA-256、启动 Inno 安装程序。
//!
//! 清单固定放在 GitHub Release 的 `latest.json` 资产里（普通文件下载，不走 GitHub
//! REST API，因此不受匿名 API 每小时 60 次限流）。清单是完整性信任锚：安装包下载地址
//! 以后即使换成 CDN/镜像，只要清单里的 sha256 与大小对得上才可安装。摘要不是发布者
//! 身份；Authenticode 签名由外部证书/发布流水线负责，客户端不伪造这一保证。
//!
//! 暂存放应用自己的用户数据目录 `updates\`：先流式写 `<name>.part`，实际字节数与
//! SHA-256 都匹配后才原子改名为最终安装器。校验通过到执行前还会再核对一次文件指纹。

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, Once};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

pub const MANIFEST_URL: &str =
    "https://github.com/tiny-andr/danmuku-video-player/releases/latest/download/latest.json";
pub const RELEASES_PAGE: &str = "https://github.com/tiny-andr/danmuku-video-player/releases";
const UA: &str = "Danmuku-Video-Player-Updater";
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const READ_BUF: usize = 64 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const MAX_NOTES_CHARS: usize = 8192;
const MAX_URL_BYTES: usize = 2048;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
// 固定安装包命名：<产品名称>-v<版本号>-<平台>-<架构>.exe（Windows x64 为 win-x64）。
// 文件名里的 v 是固定前缀，清单 version 字段仍是不带 v 的数字点分版本。
const ASSET_PREFIX: &str = "Danmuku.Video.Player-v";
const ASSET_TARGET_SUFFIX: &str = "-win-x64.exe";
const WINDOWS_PLATFORM: &str = "windows-x64";
const UPDATE_STAGE_DIR: &str = "updates";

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

#[derive(Debug, Clone)]
struct VerifiedInstaller {
    path: PathBuf,
    size: u64,
    sha256: String,
}

/// 最近一次下载并通过大小 + SHA-256 校验的安装包。`updater_install` 只认这份状态，
/// 不接受前端随手传任意 exe；执行前重新核对文件仍是那份普通的、大小和摘要一致的字节。
#[derive(Default)]
pub struct VerifiedDownload {
    inner: Mutex<Option<VerifiedInstaller>>,
}

pub fn installer_name_for(version: &str) -> String {
    format!("{ASSET_PREFIX}{version}{ASSET_TARGET_SUFFIX}")
}

/// 清单版本必须是严格的点分数字（允许一个前导 v/V），至少两段，每段是十进制数字。
fn is_strict_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() >= 2
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u64>().is_ok())
}

/// 按点分隔的数字比较，缺的段当 0；与前端 `compareVersions` 口径一致。
/// 传入清单的版本会先经过 `is_strict_version`，这里不对非法字符串做宽松解释。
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

fn version_parts(v: &str) -> Vec<u64> {
    v.split('.')
        .map(|p| if is_strict_version(v) { p.parse::<u64>().unwrap_or(0) } else { 0 })
        .collect()
}

/// 安装包名必须是本应用的新 Inno 安装器命名，且是纯 ASCII 文件名。
/// 防止缺字段或恶意清单把任意文件名/路径带进暂存目录。
fn is_installer_asset(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 160
        || !name.is_ascii()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b':' || b == b'*' || b == b'?' || b == b'"' || b == b'<' || b == b'>' || b == b'|')
    {
        return false;
    }
    match name.strip_prefix(ASSET_PREFIX) {
        Some(rest) => match rest.strip_suffix(ASSET_TARGET_SUFFIX) {
            Some(ver) => is_strict_version(ver),
            None => false,
        },
        None => false,
    }
}

fn asset_digest_ok(asset: &UpdateAsset) -> bool {
    is_installer_asset(&asset.name)
        && asset.size > 0
        && asset.size <= MAX_INSTALLER_BYTES
        && asset.sha256.len() == 64
        && asset.sha256.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 仅接受结构明确的 HTTPS URL：无用户名密码、空白/控制字符、反斜杠，长度有界。
/// 固定清单源与清单内资产地址都必须通过这里；本机回环 HTTP 只在单元测试的私有下载函数里模拟。
fn is_safe_https_url(url: &str) -> bool {
    if url.is_empty() || url.len() > MAX_URL_BYTES || !url.starts_with("https://") {
        return false;
    }
    if !url.bytes().all(|b| b > 0x20 && b != 0x7f) || url.contains('\\') {
        return false;
    }
    let rest = &url["https://".len()..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    true
}

/// True when the asset has both a usable digest/size, the expected Inno installer name,
/// and an HTTPS download URL without credentials/control characters.
pub fn asset_is_verifiable(asset: &UpdateAsset) -> bool {
    asset_digest_ok(asset) && is_safe_https_url(&asset.url)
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
        .timeout_read(READ_TIMEOUT)
        .build()
}

fn http_error(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, _) => format!("更新服务器返回 HTTP {code}"),
        ureq::Error::Transport(t) => format!("网络请求失败：{t}"),
    }
}

fn read_manifest_body(response: ureq::Response) -> Result<String, String> {
    let mut reader = response.into_reader().take((MAX_MANIFEST_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取更新清单失败：{e}"))?;
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("更新清单超过大小上限，已拒绝".to_string());
    }
    String::from_utf8(bytes).map_err(|_| "更新清单不是有效的 UTF-8 文本".to_string())
}

/// 解析静态清单；只有清单版本严格高于 `current_version` 才返回 `Some`。
/// 格式为 `platforms.windows-x64`（另兼容旧的单平台 `asset` 简写，但命名仍必须是新 Inno 包）。
fn parse_manifest(text: &str, current_version: &str) -> Result<Option<FoundUpdate>, String> {
    if text.len() > MAX_MANIFEST_BYTES {
        return Err("更新清单超过大小上限，已拒绝".to_string());
    }
    let manifest: Value =
        serde_json::from_str(text).map_err(|e| format!("更新清单不是有效 JSON：{e}"))?;
    let tag = manifest
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "更新清单缺少 version".to_string())?;
    let version = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(tag)
        .to_string();
    if version.is_empty() {
        return Err("更新清单缺少 version".to_string());
    }
    if !is_strict_version(&version) {
        return Err(format!("更新清单版本号不是严格的数字点分格式：{tag}"));
    }
    let notes = match manifest.get("notes") {
        None => String::new(),
        Some(Value::String(s)) if s.chars().count() <= MAX_NOTES_CHARS => s.clone(),
        Some(Value::String(_)) => return Err("更新说明超过长度上限".to_string()),
        Some(_) => return Err("更新说明 notes 必须是字符串".to_string()),
    };
    if compare_versions(&version, current_version) <= 0 {
        return Ok(None);
    }
    let platform = manifest
        .get("platforms")
        .and_then(|p| p.get(WINDOWS_PLATFORM))
        .or_else(|| manifest.get("asset"))
        .ok_or_else(|| "更新清单缺少 Windows 安装包信息".to_string())?;
    if !platform.is_object() {
        return Err("更新清单里的 Windows 安装包信息格式不正确".to_string());
    }
    let name = platform
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "更新清单缺少安装包名称".to_string())?
        .to_string();
    if !is_installer_asset(&name) || name != installer_name_for(&version) {
        return Err(format!("更新清单里的安装包名称不合法：{name}"));
    }
    let url = platform
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| "更新清单缺少安装包下载地址".to_string())?
        .to_string();
    if url.is_empty() {
        return Err("更新清单缺少安装包下载地址".to_string());
    }
    if !is_safe_https_url(&url) {
        return Err("更新清单里的安装包下载地址不是安全合法的 HTTPS URL".to_string());
    }
    Ok(Some(FoundUpdate {
        version,
        notes,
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
    if !is_safe_https_url(url) && !url.starts_with("http://127.0.0.1:") {
        return Err("更新清单地址必须是 HTTPS".to_string());
    }
    let response = agent
        .get(url)
        .set("User-Agent", UA)
        .set("Accept", "application/json")
        .call()
        .map_err(http_error)?;
    let body = read_manifest_body(response)?;
    parse_manifest(&body, current_version)
}

pub fn check(current_version: &str) -> Result<Option<FoundUpdate>, String> {
    ensure_crypto_provider();
    let agent = check_agent();
    check_with_agent(&agent, MANIFEST_URL, current_version)
}

/// 生产暂存目录：应用自己的用户数据目录下 `updates\`，绝不写安装目录或系统临时目录。
fn staging_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{e}"))?;
    Ok(base.join(UPDATE_STAGE_DIR))
}

/// 正常启动时清理上次下载/安装遗留的暂存和半成品。只清本应用 `updates\` 目录里的普通文件；
/// 安装器刚结束时可能仍被映射片刻，删不掉就静默留到下一次启动。
pub fn cleanup_stale_updates(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            let _ = fs::remove_file(&path);
        }
    }
    let _ = fs::remove_dir(dir);
}

/// 下载安装包到 `dir`，边下边回报进度；大小与 SHA-256 都对上才返回最终安装器路径。
/// 下载期间只写 `<name>.part`；失败/取消/超限/写盘/校验错误清理半成品和暂存目录，
/// 校验通过后才原子改名，绝不把未校验的字节留给安装步骤。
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
    fs::create_dir_all(dir).map_err(|e| format!("创建更新暂存目录失败：{e}"))?;
    let target = dir.join(&asset.name);
    let part = dir.join(format!("{}.part", asset.name));
    // 清掉上一次失败或同名的残留，只允许本次校验通过的字节留在最终路径。
    let _ = fs::remove_file(&target);
    let _ = fs::remove_file(&part);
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
        let mut file = File::create(&part).map_err(|e| format!("创建安装包临时文件失败：{e}"))?;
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
                .map_err(|e| format!("写入安装包临时文件失败：{e}"))?;
            if done >= next_report {
                on_progress(done, total);
                next_report = done + 128 * 1024;
            }
        }
        file.flush().map_err(|e| format!("写入安装包临时文件失败：{e}"))?;
        file.sync_all().map_err(|e| format!("落盘安装包临时文件失败：{e}"))?;
        drop(file);
        on_progress(done, total);
        if done != asset.size {
            return Err(format!(
                "安装包大小不符：清单 {} 字节，实际 {done} 字节",
                asset.size
            ));
        }
        let got = sha256_file(&part)?;
        if !got.eq_ignore_ascii_case(&asset.sha256) {
            return Err("安装包 SHA-256 校验失败，文件可能被篡改或下载不完整。".to_string());
        }
        fs::rename(&part, &target).map_err(|e| format!("保存已校验安装包失败：{e}"))?;
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&part);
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

/// Inno 的静默自升级参数：/SILENT 给进度但不要求交互；/WAITPID 让安装器等本进程完全退出；
/// /RELAUNCH=1 只在本次显式请求时由安装器装完拉起新版；/NORESTART 只抑制系统重启。
fn installer_args(pid: u32) -> Vec<String> {
    vec![
        "/SILENT".to_string(),
        "/NORESTART".to_string(),
        format!("/WAITPID={pid}"),
        "/RELAUNCH=1".to_string(),
    ]
}

fn verify_before_launch(verified: &VerifiedInstaller) -> Result<(), String> {
    let meta = fs::metadata(&verified.path)
        .map_err(|e| format!("校验通过的安装包已不可用：{e}"))?;
    if !meta.is_file() {
        return Err("校验通过的安装包路径不再是普通文件".to_string());
    }
    if meta.len() != verified.size {
        return Err("安装包在下载校验后大小发生变化，已拒绝启动".to_string());
    }
    let got = sha256_file(&verified.path)?;
    if !got.eq_ignore_ascii_case(&verified.sha256) {
        return Err("安装包在下载校验后摘要发生变化，已拒绝启动".to_string());
    }
    Ok(())
}

/// 启动已校验安装器并在成功后由调用方发起本应用正常退出；失败时保持运行并返回可读错误。
pub fn install_and_restart(installer: &Path) -> Result<(), String> {
    if !installer.is_file() {
        return Err(format!("安装包不存在：{}", installer.display()));
    }
    let args = installer_args(std::process::id());
    std::process::Command::new(installer)
        .args(&args)
        .spawn()
        .map(|_child| ())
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
    let dir = staging_dir(&app)?;
    let asset_for_state = asset.clone();
    let verified = crate::blocking::blocking(move || -> Result<PathBuf, String> {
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
    let meta = fs::metadata(&verified).map_err(|e| format!("校验后的安装包不可用：{e}"))?;
    if !meta.is_file() || meta.len() != asset_for_state.size {
        return Err("校验后的安装包状态异常，已拒绝安装".to_string());
    }
    *state.inner.lock().unwrap_or_else(|e| e.into_inner()) = Some(VerifiedInstaller {
        path: verified.clone(),
        size: asset_for_state.size,
        sha256: asset_for_state.sha256.to_ascii_lowercase(),
    });
    Ok(verified.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    state: State<'_, VerifiedDownload>,
) -> Result<(), String> {
    crate::testmode::guard("updater_install")?;
    let verified = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .clone()
            .ok_or_else(|| "还没有校验通过的更新安装包".to_string())?
    };
    crate::blocking::blocking(move || {
        verify_before_launch(&verified)?;
        install_and_restart(&verified.path)
    })
    .await??;
    // 安装器进程已成功创建；现在才让本应用走真正正常退出（前端落盘 → Tauri Exit → mpv quit）。
    // 若上面的 spawn 失败会提前返回 Err，应用保持运行，绝不先退出。
    crate::installer_exit::request_graceful_exit(app);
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
        // 清单的 version 可带一个前导 v；规范化后的数值版本才用于派生安装包文件名和 tag URL。
        let numeric = version
            .strip_prefix('v')
            .or_else(|| version.strip_prefix('V'))
            .unwrap_or(version);
        json!({
            "version": version,
            "notes": "修复若干问题\n优化播放",
            "platforms": {
                "windows-x64": {
                    "name": installer_name_for(numeric),
                    "size": 123u64,
                    "sha256": "a".repeat(64),
                    "url": format!("https://github.com/tiny-andr/danmuku-video-player/releases/download/v{numeric}/{}", installer_name_for(numeric))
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
        assert!(!is_strict_version("2.x.0"));
    }

    #[test]
    fn manifest_offers_only_newer_versions() {
        let text = sample_manifest("2.1.0");
        let found = parse_manifest(&text, "2.0.0").unwrap().unwrap();
        assert_eq!(found.version, "2.1.0");
        assert!(found.notes.contains("修复"));
        assert_eq!(found.asset.name, "Danmuku.Video.Player-v2.1.0-win-x64.exe");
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
                "name": installer_name_for("2.1.0"),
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
        assert!(parse_manifest(&sample_manifest("2.1.0-beta"), "2.0.0").is_err());
        assert!(parse_manifest(&sample_manifest("v1.2.3"), "2.0.0").is_ok());
        assert!(parse_manifest(&sample_manifest("3"), "2.0.0").is_err());

        let mut bad_name: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        bad_name["platforms"]["windows-x64"]["name"] = "evil.exe".into();
        assert!(parse_manifest(&bad_name.to_string(), "2.0.0").is_err());

        // 旧 NSIS 名、旧 Inno 的 -Setup-版本号 命名以及缺 v/平台/架构的变体都不接受
        let mut legacy_nsis_name: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        legacy_nsis_name["platforms"]["windows-x64"]["name"] = "Danmuku.Video.Player_2.1.0_x64-setup.exe".into();
        assert!(parse_manifest(&legacy_nsis_name.to_string(), "2.0.0").is_err());

        let mut old_inno_name: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        old_inno_name["platforms"]["windows-x64"]["name"] = "DanmukuVideoPlayer-Setup-2.1.0.exe".into();
        assert!(parse_manifest(&old_inno_name.to_string(), "2.0.0").is_err());

        for bad_variant in [
            "Danmuku.Video.Player-2.1.0-win-x64.exe",
            "Danmuku.Video.Player-vv2.1.0-win-x64.exe",
            "Danmuku.Video.Player-v2.1.0-win-arm64.exe",
            "Danmuku.Video.Player-v2.1.0-windows-x64.exe",
            "Danmuku.Video.Player-Setup-v2.1.0-win-x64.exe",
        ] {
            let mut variant: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
            variant["platforms"]["windows-x64"]["name"] = bad_variant.into();
            assert!(parse_manifest(&variant.to_string(), "2.0.0").is_err(), "accepted variant: {bad_variant}");
        }

        let mut traversal: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        traversal["platforms"]["windows-x64"]["name"] =
            "Danmuku.Video.Player-v..\\evil.exe".into();
        assert!(parse_manifest(&traversal.to_string(), "2.0.0").is_err());

        let mut mismatch_version: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        mismatch_version["platforms"]["windows-x64"]["name"] =
            "Danmuku.Video.Player-v9.9.9-win-x64.exe".into();
        assert!(parse_manifest(&mismatch_version.to_string(), "2.0.0").is_err());

        let mut no_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        no_url["platforms"]["windows-x64"]["url"] = "".into();
        assert!(parse_manifest(&no_url.to_string(), "2.0.0").is_err());

        let mut http_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        http_url["platforms"]["windows-x64"]["url"] = "http://example.invalid/a.exe".into();
        assert!(parse_manifest(&http_url.to_string(), "2.0.0").is_err());

        let mut userinfo_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        userinfo_url["platforms"]["windows-x64"]["url"] =
            "https://user:pass@example.invalid/a.exe".into();
        assert!(parse_manifest(&userinfo_url.to_string(), "2.0.0").is_err());

        let mut ctl_url: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        ctl_url["platforms"]["windows-x64"]["url"] =
            "https://example.invalid/a.exe\n".into();
        assert!(parse_manifest(&ctl_url.to_string(), "2.0.0").is_err());

        let mut bad_notes: Value = serde_json::from_str(&sample_manifest("2.1.0")).unwrap();
        bad_notes["notes"] = 123.into();
        assert!(parse_manifest(&bad_notes.to_string(), "2.0.0").is_err());
    }

    #[test]
    fn missing_digest_or_size_is_not_verifiable() {
        let base = UpdateAsset {
            name: installer_name_for("2.1.0"),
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
        let mut huge = base.clone();
        huge.size = MAX_INSTALLER_BYTES + 1;
        assert!(!asset_is_verifiable(&huge));
        let mut http = base.clone();
        http.url = "http://example.invalid/a.exe".into();
        assert!(!asset_is_verifiable(&http));
        for bad_url in [
            "https://user:pass@example.invalid/a.exe",
            "https://example.invalid/a b.exe",
            "https://example.invalid/a.exe\n",
            "https://example.invalid/a\\b.exe",
            "https:///nohost.exe",
        ] {
            let mut u = base.clone();
            u.url = bad_url.into();
            assert!(!asset_is_verifiable(&u), "url={bad_url}");
        }
        for bad_name in [
            "Danmuku.Video.Player-v2.1.0-win-x64.exe.part",
            "../Danmuku.Video.Player-v2.1.0-win-x64.exe",
            "Danmuku.Video.Player-v2.1.0-win-x64.exe:evil",
            "Danmuku.Video.Player-v2.1.0-beta-win-x64.exe",
            "Danmuku.Video.Player-v2.1.0-win-arm64.exe",
            "Danmuku.Video.Player_2.1.0_x64-setup.exe",
            "DanmukuVideoPlayer-Setup-2.1.0.exe",
            "Danmuku.Video.Player-2.1.0-win-x64.exe",
            "Danmuku.Video.Player-vv2.1.0-win-x64.exe",
        ] {
            let mut n = base.clone();
            n.name = bad_name.to_string();
            assert!(!asset_is_verifiable(&n), "name={bad_name}");
        }
    }

    #[test]
    fn download_refuses_asset_without_digest_before_any_request() {
        let asset = UpdateAsset {
            name: installer_name_for("2.1.0"),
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
    fn installer_command_uses_inno_silent_handoff_arguments() {
        let args = installer_args(4242);
        assert_eq!(
            args,
            vec![
                "/SILENT".to_string(),
                "/NORESTART".to_string(),
                "/WAITPID=4242".to_string(),
                "/RELAUNCH=1".to_string()
            ]
        );
        let source = include_str!("updater.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        assert!(!production.contains("timeout /t"));
        assert!(!production.contains("/S /R\""));
        assert!(install_and_restart(Path::new(r"C:\does\not\exist.exe")).is_err());
    }

    #[test]
    fn verify_before_launch_detects_post_download_tamper() {
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-reverify-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(installer_name_for("2.1.0"));
        fs::write(&path, b"verified-bytes").unwrap();
        let good = VerifiedInstaller {
            path: path.clone(),
            size: 14,
            sha256: hex::encode(Sha256::digest(b"verified-bytes")),
        };
        assert!(verify_before_launch(&good).is_ok());
        fs::write(&path, b"tampered-byte!").unwrap(); // 同样 14 字节，只改内容
        assert!(verify_before_launch(&good).is_err());
        fs::write(&path, b"different-length").unwrap();
        assert!(verify_before_launch(&good).is_err());
        fs::remove_file(&path).unwrap();
        assert!(verify_before_launch(&good).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_stale_updates_removes_only_staging_files() {
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-cleanup-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("old.exe"), b"old").unwrap();
        fs::write(dir.join("new.exe.part"), b"part").unwrap();
        cleanup_stale_updates(&dir);
        assert!(!dir.join("old.exe").exists());
        assert!(!dir.join("new.exe.part").exists());
        assert!(!dir.exists());
        let _ = fs::remove_dir_all(&dir);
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
            name: installer_name_for("2.1.0"),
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
        assert!(!dir.join(format!("{}.part", asset.name)).exists());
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
            name: installer_name_for("2.1.0"),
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
        assert!(!dir.join(&asset.name).exists(), "bad final file must not exist");
        assert!(!dir.join(format!("{}.part", asset.name)).exists(), "part must be cleaned");
        server.join().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_oversize_failure_cleans_part() {
        let body = vec![b'x'; 64];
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
        // 声明大小比服务器返回的小 → 边写边超限，必须删 .part
        let asset = UpdateAsset {
            name: installer_name_for("2.1.0"),
            size: 16,
            sha256: hex::encode(Sha256::digest(&body)),
            url: format!("http://{addr}/installer.exe"),
        };
        let dir = std::env::temp_dir().join(format!(
            "bplayer-updater-oversize-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let err = download_with_agent(&agent, &asset, &dir, |_, _| {}).expect_err("must reject oversize");
        assert!(err.contains("大小"), "{err}");
        assert!(!dir.join(&asset.name).exists());
        assert!(!dir.join(format!("{}.part", asset.name)).exists());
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
