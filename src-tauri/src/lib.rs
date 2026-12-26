// Bplayer 桌面版后端：脱离浏览器沙箱，直接以真实路径读盘。
// - pair_danmaku：视频同目录同名 .xml/.json 配对（xml 优先，忽略大小写）
// - scan_folder：剧集列表（视频 + 同名弹幕标记）
// - 视频解码 / 渲染 / 字幕全部交给 mpv.exe 子进程（proc.rs + ipc.rs + hostwnd.rs），
//   Rust 侧只做进程与 IPC 管理 + Win32 宿主子窗口，不碰任何媒体数据
use serde::Serialize;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

mod autostart;
mod blocking;
mod hostwnd;
mod installer_exit;
mod ipc;
mod native_danmaku;
mod open_file;
mod proc;
mod testctl;
mod testmode;
mod updater;

const VIDEO_EXTS: &[&str] = &[
    "mp4", "m4v", "webm", "mov", "mkv", "avi", "ts", "flv", "wmv", "mpg", "mpeg",
];

fn is_video(name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    VIDEO_EXTS.contains(&ext.as_str())
}

fn base_name(name: &str) -> String {
    match name.rfind('.') {
        Some(i) => name[..i].to_string(),
        None => name.to_string(),
    }
}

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

// ---- 阻塞命令的异步外壳 ----
//
// Tauri 2 的同步命令并不会冻住窗口消息循环（实测：SMB 断连时一次 3.8 秒的 fs_stat
// 期间窗口 Responding 一直是 True），但它和之后所有 invoke 共用同一条串行通道 ——
// 实测同时发起一组命令，慢的那条用了 2997ms，快的那条也被拖到 2997ms 才回来。
// 所以异步化的收益是「命令之间不再互相排队」，不是「窗口不卡」。
//
// 统一形态：async 薄壳只负责把重活丢进 spawn_blocking 线程池（见 blocking.rs），
// 逻辑本体是同步的 *_impl。*_impl 里不碰任何 Tauri 类型，纯逻辑可以直接单测；
// 返回值与兜底语义保持原样，前端调用点零改动。

#[derive(Serialize)]
pub struct FsStat {
    kind: String, // "file" | "dir" | "missing"
    size: u64,
}

/// 池子异常（几乎不可能）时按"文件不存在"兜底，保持命令永不 reject 的语义。
#[tauri::command]
async fn fs_stat(path: String) -> FsStat {
    crate::blocking::blocking(move || fs_stat_impl(&path))
        .await
        .unwrap_or_else(|_| FsStat { kind: "missing".into(), size: 0 })
}

/// 探测类型与大小。SMB 掉线时一次 metadata 能卡 30 秒，是这里必须离线程的首要原因。
fn fs_stat_impl(path: &str) -> FsStat {
    match fs::metadata(path) {
        Ok(m) => FsStat {
            kind: if m.is_dir() { "dir" } else { "file" }.into(),
            size: m.len(),
        },
        Err(_) => FsStat { kind: "missing".into(), size: 0 },
    }
}

#[derive(Serialize)]
pub struct DanmakuPayload {
    name: String,
    text: String,
}

const SUB_EXTS: &[&str] = &["srt", "ass", "ssa", "vtt"];

#[derive(Serialize)]
pub struct SubFile {
    name: String,
    path: String,
}

/// 扫描视频同目录的外挂字幕：基名相同或带语言/标题后缀变体（Movie.srt / Movie.chs.srt）。
/// 跳过本应用自己的缓存产物与 .tmp 半成品，同名文件排最前。
#[tauri::command]
async fn scan_subtitles(video_path: String) -> Vec<SubFile> {
    crate::blocking::blocking(move || scan_subtitles_impl(&video_path))
        .await
        .unwrap_or_default()
}

fn scan_subtitles_impl(video_path: &str) -> Vec<SubFile> {
    let vp = Path::new(video_path);
    let dir = match vp.parent() {
        Some(d) => d,
        None => return vec![],
    };
    let base = base_name(&vp.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()).to_lowercase();
    let mut out: Vec<SubFile> = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let ext = Path::new(&name)
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !SUB_EXTS.contains(&ext.as_str()) || name.contains(".tmp") {
                continue;
            }
            let stem_lc = base_name(&name).to_lowercase();
            if !(stem_lc == base || stem_lc.starts_with(&format!("{base}."))) {
                continue;
            }
            if name.contains(" (字幕") || name.contains(" (音轨") || name.contains(CACHE_TAG) {
                continue; // 旧版缓存产物（老用户磁盘上可能还有），不该出现在字幕菜单里
            }
            out.push(SubFile { name, path: p.to_string_lossy().into_owned() });
        }
    }
    out.sort_by(|a, b| {
        let a_exact = base_name(&a.name).to_lowercase() == base;
        let b_exact = base_name(&b.name).to_lowercase() == base;
        b_exact.cmp(&a_exact).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

/// 单个文件整读进内存的上限（64 MB）。
///
/// 弹幕 XML 正常只有几 MB、字幕文件更小；设上限是因为同目录里一个 2 GB 的损坏
/// .xml 会让 pair_danmaku/read_text 直接读 2 GB —— 那时的表现不是报错，是进程
/// 被 OOM 掉直接消失（用户只会看到播放器自己关了）。
pub(crate) const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;

/// 超限判定单独抽成一行，单测才能按边界喂长度而不必真造 64 MB 文件。
fn too_large(len: u64, limit: u64) -> bool {
    len > limit
}

fn cap_err(len: u64, limit: u64) -> String {
    // 给前端 toast 直接显示，所以用 MB，不甩字节数。
    format!(
        "文件过大：{:.1} MB，超过 {:.0} MB 读取上限",
        len as f64 / (1024.0 * 1024.0),
        limit as f64 / (1024.0 * 1024.0)
    )
}

/// 从已打开的流里限量读取。
///
/// 最终以**实际读出的字节数**判定：metadata 的长度会说谎（文件正在被追加、稀疏文件、
/// 远端盘报的大小不可信），只信读出来的东西。take(limit+1) 保证最坏情况下内存也只到
/// limit+1，不会先把整个文件搬进内存再发现超限。
fn read_stream_capped<R: Read>(mut r: R, limit: u64) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    r.by_ref()
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if too_large(buf.len() as u64, limit) {
        return Err(cap_err(buf.len() as u64, limit));
    }
    Ok(buf)
}

/// 整读文件但不超过 limit 字节。
///
/// 先看 metadata：明显超限的文件连 open/读都不做，省掉一次白分配。
pub(crate) fn read_capped(path: &str, limit: u64) -> Result<Vec<u8>, String> {
    if let Ok(meta) = fs::metadata(path) {
        if too_large(meta.len(), limit) {
            return Err(cap_err(meta.len(), limit));
        }
    }
    let f = fs::File::open(path).map_err(|e| e.to_string())?;
    read_stream_capped(f, limit)
}

/// 在视频同目录找同名弹幕：xml 优先于 json，基名忽略大小写。
#[tauri::command]
async fn pair_danmaku(video_path: String) -> Option<DanmakuPayload> {
    crate::blocking::blocking(move || pair_danmaku_impl(&video_path))
        .await
        .unwrap_or(None)
}

fn pair_danmaku_impl(video_path: &str) -> Option<DanmakuPayload> {
    let vp = Path::new(video_path);
    let dir = vp.parent()?;
    let base = base_name(&vp.file_name()?.to_string_lossy()).to_lowercase();
    let mut best: Option<(u8, PathBuf)> = None; // (prio, path)，0=xml 1=json
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        // 这里不能用 `?`：循环体里的 `?` 会把「任一文件没有扩展名」变成整个函数
        // 返回 None —— 同目录放个 Makefile / README / LICENSE 就让整部片静默丢弹幕，
        // 而且没有任何报错可查。无扩展名的文件不是弹幕候选，跳过即可。
        let Some(file_name) = p.file_name() else { continue };
        let name = file_name.to_string_lossy().to_string();
        let Some(ext_os) = p.extension() else { continue };
        let ext = ext_os.to_string_lossy().to_ascii_lowercase();
        let prio = match ext.as_str() {
            "xml" => 0u8,
            "json" => 1u8,
            _ => continue,
        };
        if base_name(&name).to_lowercase() != base {
            continue;
        }
        if best.as_ref().map(|(b, _)| prio < *b).unwrap_or(true) {
            best = Some((prio, p));
        }
    }
    let (_, p) = best?;
    // 超限/读不出来的弹幕文件一律当成"这部片没有弹幕"返回 None，而不是抛 Err：
    // 少挂一份坏弹幕用户还能照常看片，开片流程不该被同目录一个损坏文件打断。
    let bytes = read_capped(&p.to_string_lossy(), MAX_READ_BYTES).ok()?;
    Some(DanmakuPayload {
        name: p.file_name()?.to_string_lossy().to_string(),
        text: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

#[derive(Serialize)]
pub struct Episode {
    name: String,
    path: String,
    size: u64,
    danmaku: Option<String>,
}

#[derive(Serialize)]
pub struct FolderScan {
    label: String,
    episodes: Vec<Episode>,
}

/// 扫描目录：全部视频按名排序，附带同名弹幕文件名（供播放列表徽标）。
#[tauri::command]
async fn scan_folder(dir: String) -> FolderScan {
    // 池子异常时给一个"空目录"而不是空标题：前端拿 label 直接显示，空串会像丢了数据。
    let fallback = dir.clone();
    crate::blocking::blocking(move || scan_folder_impl(&dir))
        .await
        .unwrap_or_else(|_| FolderScan { label: folder_label(Path::new(&fallback)), episodes: Vec::new() })
}

/// 列表标题用目录名；盘根这类没有 file_name 的路径退回整条路径。
fn folder_label(dir: &Path) -> String {
    dir.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| dir.to_string_lossy().into_owned())
}

/// 自然排序里的一段：连续 ASCII 数字，或连续非数字。
enum NaturalSeg<'a> {
    Num(&'a str),
    Text(&'a str),
}

/// 把（已小写的）文件名切成数字段/非数字段。只在 ASCII 数字边界上切，
/// 多字节 UTF-8 字符内部不会被切开（数字字节 0x30-0x39 不会出现在续字节里）。
fn natural_segments(s: &str) -> Vec<NaturalSeg<'_>> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        let start = i;
        let digit = b[i].is_ascii_digit();
        while i < b.len() && b[i].is_ascii_digit() == digit {
            i += 1;
        }
        out.push(if digit { NaturalSeg::Num(&s[start..i]) } else { NaturalSeg::Text(&s[start..i]) });
    }
    out
}

/// 两段数字按数值比较（不解析成整数，任意长都安全）：先剥前导零，长度长的数大；
/// 等值时前导零少的排前面（"1.mp4" < "01.mp4" < "001.mp4"），保证排序确定。
fn cmp_digit_run(a: &str, b: &str) -> Ordering {
    let sa = a.trim_start_matches('0');
    let sb = b.trim_start_matches('0');
    let (va, vb) = (if sa.is_empty() { "0" } else { sa }, if sb.is_empty() { "0" } else { sb });
    va.len()
        .cmp(&vb.len())
        .then_with(|| va.cmp(vb))
        .then_with(|| a.len().cmp(&b.len()))
}

/// 自然排序比较（人类排序）：连续数字段按数值比，其余段按小写字符串比。
///
/// 为什么需要：`videos.sort_by(|a, b| a.0.to_lowercase().cmp(...))` 是纯字典序，
/// 「第10集」会排到「第2集」前面，用户打开文件夹看到集数顺序是乱的。手机版用
/// `Intl.Collator(numeric: true)`；桌面 Rust 侧没有这个（不想为一个比较函数引
/// unicode 库），所以自己按段拆开比。
///
/// 规则（与手机版分段规则对齐）：
/// - 数字段按数值比较，前导零不参与数值；数值相同再比前导零个数，`1 < 01 < 001`。
/// - 非数字段按小写字符串比较 —— 大小写不敏感，`a.mp4` 排在 `B.mp4` 前。
/// - 同一位置"数字段 vs 非数字段"时数字在前（与 ASCII 码位顺序一致）。
/// - 所有段都相等时按小写全串兜底，`sort_by` 又是稳定排序，结果确定。
pub(crate) fn natural_cmp(a: &str, b: &str) -> Ordering {
    let la = a.to_lowercase();
    let lb = b.to_lowercase();
    let sa = natural_segments(&la);
    let sb = natural_segments(&lb);
    for (x, y) in sa.iter().zip(sb.iter()) {
        let ord = match (x, y) {
            (NaturalSeg::Num(p), NaturalSeg::Num(q)) => cmp_digit_run(p, q),
            (NaturalSeg::Text(p), NaturalSeg::Text(q)) => p.cmp(q),
            (NaturalSeg::Num(_), NaturalSeg::Text(_)) => Ordering::Less,
            (NaturalSeg::Text(_), NaturalSeg::Num(_)) => Ordering::Greater,
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    sa.len().cmp(&sb.len()).then_with(|| la.cmp(&lb))
}

fn scan_folder_impl(dir: &str) -> FolderScan {
    let dp = Path::new(dir);
    let mut videos: Vec<(String, PathBuf, u64)> = Vec::new();
    let mut dan_map: std::collections::HashMap<String, (u8, String)> = std::collections::HashMap::new();
    if let Ok(rd) = fs::read_dir(dp) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let ext = p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            if is_video(&name) {
                // 跳过旧版的转码缓存产物（原基名 (AAC).mkv），避免播放列表出现重复条目
                if is_cache_name(&name) {
                    continue;
                }
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                videos.push((name, p, size));
            } else if ext == "xml" || ext == "json" {
                let prio = if ext == "xml" { 0u8 } else { 1u8 };
                let key = base_name(&name).to_lowercase();
                let replace = dan_map.get(&key).map(|(p, _)| prio < *p).unwrap_or(true);
                if replace {
                    dan_map.insert(key, (prio, name));
                }
            }
        }
    }
    // 自然排序：数字段按数值比，否则「第10集」会排在「第2集」前面。
    videos.sort_by(|a, b| natural_cmp(&a.0, &b.0));
    let episodes = videos
        .into_iter()
        .map(|(name, p, size)| {
            let base = base_name(&name).to_lowercase();
            let danmaku = dan_map.get(&base).map(|(_, n)| n.clone());
            Episode { name, path: p.to_string_lossy().to_string(), size, danmaku }
        })
        .collect();
    FolderScan { label: folder_label(dp), episodes }
}

#[tauri::command]
async fn read_text(path: String) -> Result<String, String> {
    crate::blocking::blocking(move || read_text_impl(&path)).await?
}

fn read_text_impl(path: &str) -> Result<String, String> {
    let bytes = read_capped(path, MAX_READ_BYTES)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
fn pick_video() -> Result<Option<String>, String> {
    crate::testmode::guard("pick_video")?;
    Ok(rfd::FileDialog::new()
        .set_title("选择视频文件")
        .add_filter("视频", VIDEO_EXTS)
        .pick_file()
        .map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
fn pick_folder() -> Result<Option<String>, String> {
    crate::testmode::guard("pick_folder")?;
    Ok(rfd::FileDialog::new()
        .set_title("选择剧集文件夹")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string()))
}

/// 在资源管理器里打开路径所在目录。
/// 不用 `/select,` 选中文件：含中文/空格的路径上 explorer 会静默失败，
/// 而这里的目的就是让用户能找到目录，打开目录足够。
///
/// 和上面那批命令一样要 async：`is_dir()` 落在 SMB/断连盘上会卡住，
/// 而同步命令占的是所有 invoke 共用的那条串行通道，会把后面的请求一起堵住。
#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    // 测试模式禁止拉起资源管理器：会抢焦点并留下外部进程。
    crate::testmode::guard("reveal_path")?;
    crate::blocking::blocking(move || reveal_path_impl(&path)).await?
}

fn reveal_path_impl(path: &str) -> Result<(), String> {
    // 前端路径可能带正斜杠，统一成 Windows 分隔符
    let path = path.replace('/', "\\");
    let p = Path::new(&path);
    if path.trim().is_empty() {
        return Err("还没有可定位的产物".into());
    }
    let dir: PathBuf = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent().map(|d| d.to_path_buf()).ok_or("路径无效")?
    };
    if !dir.is_dir() {
        return Err(format!("目录不存在：{}", dir.to_string_lossy()));
    }
    std::process::Command::new("explorer.exe")
        .arg(dir.as_os_str())
        .spawn()
        .map_err(|e| format!("打开资源管理器失败: {e}"))?;
    Ok(())
}

// ===========================================================================
// mpv 内核（P1 骨架）：mpv.exe 子进程 + 命名管道 JSON IPC + Win32 宿主子窗口
// ===========================================================================
//
// 数据流（P0 探针实测通过，见 research/mpv-spike-embed.md）：
//
//   主窗口 HWND
//   ├─ 宿主子窗口（hostwnd.rs，SetWindowPos(HWND_BOTTOM) 压到 z-order 最底）
//   │    └─ mpv 自己的渲染子窗口（--wid=<宿主 HWND>，mpv 自动铺满宿主客户区）
//   └─ 透明 WebView2（弹幕 / 控制条 / 菜单，P1 前端侧另行接线）
//
// 本进程只做四件事：拉进程、连命名管道、把前端命令翻成 mpv 命令、每 250 ms 把状态
// 推给前端。解码/渲染/字幕全在 mpv 里，Rust 侧不碰任何媒体数据。
//
// 为什么状态是「轮询 + observe 事件」两条路：前端要 4 Hz 的确定性进度（轮询，
// `mpv://state`），轨道/暂停/音量这类低频但要求及时的变化靠 `property-change` 事件
// （`mpv://property`）。time-pos 刻意不从事件转发 —— 按帧刷 WebView 事件队列没有意义。

const MPV_EVENT_STATE: &str = "mpv://state";
const MPV_EVENT_PROPERTY: &str = "mpv://property";
const MPV_EVENT_INIT_ERROR: &str = "mpv://init-error";

/// 调试开关：设成 1 时 `setup` 不自动拉 mpv（前端显式调 `mpv_init` 仍可用）。
const MPV_DISABLE_ENV: &str = "BPLAYER_DISABLE_MPV";

/// 状态推送间隔：4 Hz。IPC 轮询本身亚毫秒级，主要成本是 WebView 事件序列化。
const MPV_PUSH_INTERVAL: Duration = Duration::from_millis(250);

/// 初始化的属性订阅表：(observe id, 属性名)。
///
/// id 只在本连接内有效，从 1 开始（0 是 mpv 给「没带 request_id 的命令」留的）。
/// 这些属性覆盖 `mpv_status()` 的所有字段 + 轨道切换 + 硬解状态，P2 的轨道菜单直接
/// 靠 `track-list` / `aid` / `sid` 事件刷新，不用再轮询。
const OBSERVED_PROPS: &[(i64, &str)] = &[
    (1, "time-pos"),
    (2, "duration"),
    (3, "pause"),
    (4, "eof-reached"),
    (5, "speed"),
    (6, "volume"),
    (7, "mute"),
    (8, "track-list"),
    (9, "aid"),
    (10, "sid"),
    (11, "vid"),
    (12, "width"),
    (13, "height"),
    (14, "hwdec-current"),
];

/// mpv 内核状态。进程 / IPC / 宿主窗口三者同生共死，放在同一把锁里。
pub struct MpvState {
    inner: Arc<Mutex<MpvInner>>,
    /// 初始化串行闸。`setup` 的后台初始化与前端 `mpv_init` 会同时进来；没有它就会各拉
    /// 一个 mpv.exe（两个进程抢同一个宿主窗口和音频设备，且只有后者能连上管道）。
    init_lock: Arc<Mutex<()>>,
}

impl Default for MpvState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(MpvInner::default())),
            init_lock: Arc::new(Mutex::new(())),
        }
    }
}

#[derive(Default)]
struct MpvInner {
    /// 每次成功初始化 +1。看门狗 / 状态推流线程靠它判断自己是不是上一代的（必须停）。
    generation: u64,
    proc: Option<proc::MpvProc>,
    ipc: Option<Arc<ipc::MpvIpc>>,
    host_hwnd: isize,
    /// 前端最后一次要求的视频矩形（物理像素）。用来跳过重复 `MoveWindow`。
    rect: (i32, i32, i32, i32),
    /// mpv 画面是否被前端藏起来了（离开播放页时藏，否则最后一帧会挂在首页下面）。
    video_hidden: bool,
    alive: bool,
    /// 当前这一代 mpv 是否由测试专用 Node mock 驱动（仅测试模式可能为 true）。
    mock: bool,
    /// 原生 DComp 弹幕层；与宿主窗口绑定，重建/退出时必须先于宿主销毁。
    overlay: Option<native_danmaku::Overlay>,
    /// 原生层不可用的原因（环境变量禁用 / DComp 初始化失败）；前端据此回退 Web 层。
    overlay_error: Option<String>,
    /// 最近一次初始化失败原因：命令层拿它解释「为什么不能用」，别只报「未初始化」。
    last_error: Option<String>,
}

impl MpvState {
    /// 关窗时调用：先 `quit` 再兜底 kill，并销毁宿主窗口。
    ///
    /// 把子进程/IPC 从锁里 take 出来再 kill —— 等 mpv 退出要几百毫秒，拿着锁等会把
    /// 同时收尾的其它命令一起卡住。
    fn shutdown(&self) {
        let (proc, ipc, host, overlay) = {
            let mut st = lock_inner(&self.inner);
            st.alive = false;
            st.overlay_error = None;
            (
                st.proc.take(),
                st.ipc.take(),
                std::mem::take(&mut st.host_hwnd),
                st.overlay.take(),
            )
        };
        if let Some(mut proc) = proc {
            proc.kill(ipc.as_deref());
        }
        drop(ipc);
        // 先停掉原生渲染线程并解除 DComp 对该 HWND 的绑定，再销毁宿主窗口。
        drop(overlay);
        if host != 0 {
            let _ = hostwnd::destroy(host);
        }
    }

    /// 测试控制面健康信息：只暴露代数/存活/mock 标记，不暴露任何路径。
    pub(crate) fn test_health(&self) -> (u64, bool, bool) {
        let st = lock_inner(&self.inner);
        (st.generation, st.alive, st.mock)
    }

    /// 供控制面映射稳定错误码用的最近一次初始化错误原文（调用方负责脱敏/映射）。
    pub(crate) fn test_last_error(&self) -> Option<String> {
        lock_inner(&self.inner).last_error.clone()
    }
}

fn lock_inner(inner: &Arc<Mutex<MpvInner>>) -> std::sync::MutexGuard<'_, MpvInner> {
    // 持锁方只做整体替换 Option / 简单字段写，不存在「半个状态」，中毒直接取回内部值。
    inner.lock().unwrap_or_else(|e| e.into_inner())
}

fn mpv_inner(app: &AppHandle) -> Arc<Mutex<MpvInner>> {
    app.state::<MpvState>().inner.clone()
}

/// 读一帧状态。所有属性都按「读不到就 null」处理：mpv 在 idle / 换片途中会对
/// `time-pos` / `duration` 回 `property unavailable`，那不是故障，是还没有值。
///
/// 13 个属性攒成一批发（`command_batch`）：逐条往返时每条都要等一个 2 ms 的读轮询周期，
/// 13 条最坏能攒出几十毫秒，而这段代码跑在 250 ms 一次的推送线程上。
fn read_mpv_status(ipc: &ipc::MpvIpc) -> Value {
    /// 属性顺序与下面 `json!` 的字段一一对应，改这里必须同步改那里。
    const PROPS: [&str; 13] = [
        "time-pos",
        "duration",
        "pause",
        "eof-reached",
        "speed",
        "volume",
        "mute",
        "width",
        "height",
        "aid",
        "sid",
        "vid",
        "hwdec-current",
    ];
    let commands: Vec<Vec<Value>> = PROPS
        .iter()
        .map(|name| vec![json!("get_property"), json!(name)])
        .collect();
    let replies = ipc.command_batch(&commands);
    let value = |index: usize| -> Value {
        replies
            .get(index)
            .and_then(|reply| reply.clone().ok())
            .unwrap_or(Value::Null)
    };
    json!({
        "time_pos": value(0),
        "duration": value(1),
        "paused": value(2),
        "eof": value(3),
        "rate": value(4),
        "volume": value(5),
        "muted": value(6),
        "video_width": value(7),
        "video_height": value(8),
        "aid": value(9),
        "sid": value(10),
        "vid": value(11),
        "hwdec": value(12),
    })
}

fn null_mpv_status() -> Value {
    json!({
        "time_pos": null,
        "duration": null,
        "paused": null,
        "eof": null,
        "rate": null,
        "volume": null,
        "muted": null,
        "video_width": null,
        "video_height": null,
        "aid": null,
        "sid": null,
        "vid": null,
        "hwdec": null,
        "alive": false,
    })
}

/// `mpv_status()` 与 `mpv://state` 共用的同一份 payload。
fn mpv_status_payload(inner: &Arc<Mutex<MpvInner>>) -> Value {
    let (ipc, alive) = {
        let st = lock_inner(inner);
        (if st.alive { st.ipc.clone() } else { None }, st.alive)
    };
    let mut value = match ipc {
        Some(ipc) => read_mpv_status(&ipc),
        None => {
            let mut v = null_mpv_status();
            // alive 统一在下面写，这里只抹掉占位避免重复插入
            if let Some(obj) = v.as_object_mut() {
                obj.remove("alive");
            }
            v
        }
    };
    if let Some(obj) = value.as_object_mut() {
        obj.insert("alive".to_string(), json!(alive));
    }
    value
}

fn mpv_ipc_handle(inner: &Arc<Mutex<MpvInner>>) -> Result<Arc<ipc::MpvIpc>, String> {
    let st = lock_inner(inner);
    if !st.alive {
        return Err(st
            .last_error
            .clone()
            .unwrap_or_else(|| "mpv 还没初始化（先调用 mpv_init）".to_string()));
    }
    st.ipc
        .clone()
        .ok_or_else(|| "mpv IPC 未连接（初始化可能只完成了一半）".to_string())
}

fn mpv_set_prop(inner: &Arc<Mutex<MpvInner>>, name: &str, value: Value) -> Result<(), String> {
    let ipc = mpv_ipc_handle(inner)?;
    ipc.set_property(name, value)
}

/// 切轨（aid/sid/vid）：`None` = 关闭轨，要写成 mpv 的字符串 `"no"`。
/// 注意**不能写 0**：0 不是「关闭」，mpv 会当成无效轨号返回错误。
fn mpv_set_track_prop(
    inner: &Arc<Mutex<MpvInner>>,
    name: &str,
    id: Option<i32>,
) -> Result<(), String> {
    let value = match id {
        Some(v) => json!(v),
        None => json!("no"),
    };
    mpv_set_prop(inner, name, value)
}

fn mpv_command(inner: &Arc<Mutex<MpvInner>>, args: &[Value]) -> Result<Value, String> {
    let ipc = mpv_ipc_handle(inner)?;
    ipc.command_args(args)
}

/// mpv.exe 定位顺序（**不允许硬编码盘符**）：
/// 1. `BaseDirectory::Resource` 下的 `mpv/mpv.exe`（安装包由 `bundle.resources` 映射进来；
///    同目录还会带 `vulkan-1.dll` 等依赖，加载器会自己按 exe 目录找，这里不用管）；
/// 2. `PATH` 里的 `mpv.exe`（开发机常已安装）；
/// 3. P1 阶段本机跑通用的探针目录 `tmp/spike-embed/mpv/mpv.exe`（从 cwd / 仓库根推导）。
///
/// 每一级都先试 `mpv.exe`、再试 `mpv.com`：mpv.exe 是 GUI 子系统程序（`& mpv.exe --version`
/// 拿不到 stdout 输出），mpv.com 是同一份构建的控制台外壳。GUI 场景用 exe 更干净，
/// 但个别分发只留了 com，所以按「exe 优先、com 兜底」。
fn resolve_mpv(app: &AppHandle) -> Result<PathBuf, String> {
    const NAMES: [&str; 2] = ["mpv.exe", "mpv.com"];
    let mut tried: Vec<String> = Vec::new();

    // 1) 随包分发
    let mut resource_candidates = Vec::new();
    for name in NAMES {
        if let Ok(p) = app
            .path()
            .resolve(&format!("mpv/{name}"), tauri::path::BaseDirectory::Resource)
        {
            resource_candidates.push(p);
        }
    }
    if let Some(p) = first_existing(&resource_candidates, &mut tried) {
        return Ok(p);
    }

    // 2) PATH
    for name in NAMES {
        if let Some(p) = find_in_path(name) {
            return Ok(p);
        }
        tried.push(format!("PATH 里的 {name}"));
    }

    // 3) 开发期兜底：P0 探针把 mpv 解压在 tmp/spike-embed/mpv/ 下，P1 还没打进安装包。
    let mut dev_candidates: Vec<PathBuf> = Vec::new();
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    if let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        roots.push(repo_root.to_path_buf());
    }
    for root in roots {
        for name in NAMES {
            dev_candidates.push(root.join("tmp/spike-embed/mpv").join(name));
        }
    }
    if let Some(p) = first_existing(&dev_candidates, &mut tried) {
        return Ok(p);
    }

    Err(format!("找不到 mpv.exe，已尝试：{}", tried.join("；")))
}

/// 按顺序返回第一个存在的文件；`tried` 收全部候选路径，失败时能直接拼出排查清单。
fn first_existing(candidates: &[PathBuf], tried: &mut Vec<String>) -> Option<PathBuf> {
    for p in candidates {
        let s = p.display().to_string();
        if !tried.contains(&s) {
            tried.push(s);
        }
        if p.is_file() {
            return Some(p.clone());
        }
    }
    None
}

fn find_in_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 主线程上建宿主子窗口。
///
/// `CreateWindowExW` 的父窗口属于 Tauri 事件循环线程，跨线程建子窗口在 Win32 里是
/// 踩雷区（消息队列归属、父窗口 hook 都按线程走），所以统一丢回主线程建，再等结果。
fn create_host_on_main(app: &AppHandle) -> Result<isize, String> {
    let app2 = app.clone();
    let (tx, rx) = std::sync::mpsc::channel::<Result<isize, String>>();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<isize, String> {
            let win = app2
                .get_webview_window("main")
                .ok_or_else(|| "主窗口还没创建".to_string())?;
            // windows crate 的 HWND 是 newtype，不能直接当 isize 用；`.0` 取裸指针再转，
            // 规避 tauri 依赖的 windows 与 windows-sys 版本不一致带来的类型冲突。
            let parent = win
                .hwnd()
                .map_err(|e| format!("取主窗口 HWND 失败：{e}"))?
                .0 as isize;
            if parent == 0 {
                return Err("主窗口 HWND 为空".to_string());
            }
            let host = hostwnd::create_host(parent)?;
            let (w, h) = hostwnd::client_size(parent);
            hostwnd::set_rect(host, 0, 0, w, h)?;
            Ok(host)
        })();
        let _ = tx.send(result);
    })
    .map_err(|e| format!("调度主线程创建宿主窗口失败：{e}"))?;
    rx.recv_timeout(Duration::from_secs(3))
        .map_err(|_| "创建宿主窗口超时（主线程 3 秒没有响应）".to_string())?
}

/// 把 mpv 的 `property-change` 事件转发给前端。
///
/// 只在**有事件订阅**时才走这条路（`mpv_init` 里 observe 了 `OBSERVED_PROPS`）；
/// `time-pos` 不转发：250 ms 的 `mpv://state` 已经覆盖，按帧刷事件只会打爆 WebView。
fn attach_property_event_bridge(app: &AppHandle, mpv_ipc: &ipc::MpvIpc) {
    let app = app.clone();
    mpv_ipc.set_event_handler(Arc::new(move |event: Value| {
        if event.get("event").and_then(Value::as_str) != Some("property-change") {
            return;
        }
        let name = event.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() || name == "time-pos" {
            return;
        }
        let payload = json!({
            "name": name,
            "data": event.get("data").cloned().unwrap_or(Value::Null),
        });
        let _ = app.emit(MPV_EVENT_PROPERTY, payload);
    }));
}

/// 每 250 ms 读一次状态推给前端。mpv 换代/退出时线程自己停。
fn spawn_state_push(app: AppHandle, inner: Arc<Mutex<MpvInner>>, generation: u64) {
    let spawned = std::thread::Builder::new()
        .name("mpv-state-push".into())
        .spawn(move || loop {
            std::thread::sleep(MPV_PUSH_INTERVAL);
            let mpv_ipc = {
                let st = lock_inner(&inner);
                if st.generation != generation || !st.alive {
                    break; // 换代或已关闭：这是上一代的线程
                }
                match st.ipc.clone() {
                    Some(ipc) => ipc,
                    None => break,
                }
            };
            if !mpv_ipc.is_alive() {
                // 连接断了：交给看门狗统一判死并发 `mpv://died`，这里不重复报。
                break;
            }
            let payload = mpv_status_payload(&inner);
            let _ = app.emit(MPV_EVENT_STATE, payload);
        });
    if let Err(e) = spawned {
        eprintln!("[mpv] 启动状态推送线程失败：{e}");
    }
}

/// 真正拉起 mpv 的那一段（调用方必须持有 `MpvState::init_lock`）。
fn mpv_init_impl(app: &AppHandle, inner: &Arc<Mutex<MpvInner>>) -> Result<(), String> {
    let test_cfg = testmode::config();
    if test_cfg.enabled && test_cfg.mock_requested && test_cfg.mock.is_none() {
        // 请求了 mock 但可执行文件/脚本缺失：明确失败，绝不回退真实 mpv。
        return Err("E_TEST_MOCK_MISSING: mock mpv 不可用".to_string());
    }
    // 1) 旧实例清场：看门狗判死之后用户重开，state 里可能还留着半死的 proc/ipc。
    let (old_proc, old_ipc, old_overlay) = {
        let mut st = lock_inner(inner);
        st.alive = false;
        st.overlay_error = None;
        (st.proc.take(), st.ipc.take(), st.overlay.take())
    };
    if let Some(mut proc) = old_proc {
        proc.kill(old_ipc.as_deref());
    }
    drop(old_ipc);
    drop(old_overlay);

    // 2) 宿主子窗口：还在就复用，不在就主线程重建。
    let host = {
        let existing = lock_inner(inner).host_hwnd;
        if existing != 0 && hostwnd::is_window(existing) {
            existing
        } else {
            create_host_on_main(app)?
        }
    };
    let (generation, video_hidden) = {
        let mut st = lock_inner(inner);
        st.host_hwnd = host;
        st.generation += 1;
        (st.generation, st.video_hidden)
    };
    // 原生弹幕层失败不能拖垮视频：失败原因落库给前端，让弹幕回退 WebView2。
    let overlay_init = if native_danmaku::enabled() {
        Some(native_danmaku::Overlay::create(host))
    } else {
        None
    };
    // 沿用上一代的可见性：初始化失败后重试时，不要把用户已经藏起来的画面又弹出来。
    if video_hidden {
        let _ = hostwnd::set_visible(host, false);
    }

    // 3) 可执行文件：测试模式显式配置 mock 时走 Node mock，不进入 resolve_mpv 生产顺序。
    let (mpv_exe, mock_mode, leading): (PathBuf, bool, Vec<std::ffi::OsString>) =
        if test_cfg.enabled {
            match &test_cfg.mock {
                Some((node, script)) => (
                    node.clone(),
                    true,
                    vec![script.clone().into_os_string()],
                ),
                None => (resolve_mpv(app)?, false, Vec::new()),
            }
        } else {
            (resolve_mpv(app)?, false, Vec::new())
        };

    // 4) 进程 + IPC。管道名带 process id + 代际号：重复初始化不会撞上上一代的管道名。
    let pipe_name = format!("bplayer-mpv-{}-{}", std::process::id(), generation);
    let mut proc = proc::MpvProc::spawn_with_args(host, &pipe_name, &mpv_exe, &leading)?;
    let connected = ipc::MpvIpc::connect(&pipe_name);
    let mpv_ipc = match connected {
        Ok(c) => Arc::new(c),
        Err(e) => {
            // 连不上就把进程收掉，别留一个没有控制通道的 mpv 在后台占音频设备。
            proc.kill(None);
            return Err(format!("连接 mpv IPC 失败（{pipe_name}）：{e}"));
        }
    };
    eprintln!(
        "[mpv] 已启动 pid={} exe={} pipe={} host=0x{:X} mock={}",
        proc.pid(),
        mpv_exe.display(),
        pipe_name,
        host as usize,
        mock_mode
    );

    // 5) 订阅属性：失败就算初始化失败 —— 上层状态全靠这些属性，缺一条后面全是空值。
    attach_property_event_bridge(app, &mpv_ipc);
    for (id, name) in OBSERVED_PROPS {
        if let Err(e) = mpv_ipc.observe(*id, name) {
            let err = format!("订阅 mpv 属性 {name} 失败：{e}");
            proc.kill(Some(mpv_ipc.as_ref()));
            return Err(err);
        }
    }

    // 6) 状态落库 + 起看门狗与状态推流。
    let (overlay, overlay_error) = match overlay_init {
        Some(Ok(overlay)) => {
            let (cw, ch) = hostwnd::client_size(host);
            overlay.resize(cw, ch);
            (Some(overlay), None)
        }
        Some(Err(e)) => (None, Some(format!("原生弹幕层初始化失败：{e}"))),
        None => (
            None,
            Some("原生弹幕层已禁用（BPLAYER_NATIVE_DANMAKU）".to_string()),
        ),
    };
    {
        let mut st = lock_inner(inner);
        st.proc = Some(proc);
        st.ipc = Some(mpv_ipc);
        st.overlay = overlay;
        st.overlay_error = overlay_error;
        st.alive = true;
        st.mock = mock_mode;
        st.last_error = None;
    }
    {
        // 看门狗：进程死了发 mpv://died 并清空 state，避免后续命令打到一个死连接上。
        let watchdog_inner = inner.clone();
        let watchdog_app = app.clone();
        proc::spawn_watchdog(
            move || {
                let mut st = lock_inner(&watchdog_inner);
                if st.generation != generation {
                    return proc::Probe::Stop; // 换代了：旧看门狗退场
                }
                if !st.alive {
                    return proc::Probe::Stop;
                }
                let alive = st.proc.as_mut().map(|p| p.is_alive()).unwrap_or(false);
                if alive {
                    proc::Probe::Alive
                } else {
                    st.alive = false;
                    st.ipc = None; // 断开 IPC：还在等回复的命令立刻拿到 Err
                    proc::Probe::Dead("mpv 进程已退出（崩溃或被外部结束）".to_string())
                }
            },
            move |reason: String| {
                let _ = watchdog_app.emit("mpv://died", json!({ "reason": reason }));
            },
        );
    }
    spawn_state_push(app.clone(), inner.clone(), generation);
    Ok(())
}

/// 幂等初始化：已经活着直接 Ok；并发调用由 `init_lock` 串行，后到者看到 alive 也 Ok。
fn ensure_mpv_init(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<MpvState>();
    if lock_inner(&state.inner).alive {
        return Ok(());
    }
    let _gate = state
        .init_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if lock_inner(&state.inner).alive {
        return Ok(());
    }
    let inner = state.inner.clone();
    let result = mpv_init_impl(app, &inner);
    if let Err(e) = &result {
        // 失败原文存起来：后续命令用同一句话解释"为什么不能用"，不吞成"未初始化"。
        lock_inner(&inner).last_error = Some(e.clone());
    }
    result
}

// ---- 命令：初始化 / 开播 / 状态 ----

/// 初始化 mpv 内核（幂等）。失败时返回原始原因，前端 toast 直接显示。
#[tauri::command]
async fn mpv_init(app: AppHandle) -> Result<(), String> {
    crate::blocking::blocking(move || ensure_mpv_init(&app)).await?
}

/// 打开一个文件（绝对路径）。`start_at > 0` 时从该秒数起播（断点续播）。
fn mpv_open_impl(inner: &Arc<Mutex<MpvInner>>, path: &str, start_at: f64) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("播放路径为空".to_string());
    }
    let mpv_ipc = mpv_ipc_handle(inner)?;
    // 顺序固定：**先解暂停，再 loadfile**。手机仓踩过的坑：pause 处于 yes 时 loadfile，
    // 加载完会停在第 0 秒不动（用户以为卡住了）。
    mpv_ipc.set_property("pause", json!(false))?;
    mpv_ipc.command_args(&[json!("loadfile"), json!(path), json!("replace")])?;
    if start_at > 0.0 {
        // loadfile 返回 success 只代表命令被接受，不代表文件已经进了解码器；紧跟的
        // `seek` 会回 "no file loaded"。3 秒内每 50 ms 重试，超时把原始错误抛给前端
        // —— 断点续播静默失效比报错更难查。
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match mpv_ipc.command_args(&[json!("seek"), json!(start_at), json!("absolute")]) {
                Ok(_) => break,
                Err(e) => {
                    if Instant::now() >= deadline {
                        return Err(format!("mpv 跳转到 {start_at:.3} 秒失败：{e}"));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn mpv_open(app: AppHandle, path: String, start_at: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_open_impl(&inner, &path, start_at)).await?
}

/// 当前状态快照；mpv 没起来时字段全 null 且 `alive: false`（不 reject，前端轮询不怕）。
#[tauri::command]
async fn mpv_status(app: AppHandle) -> Value {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_status_payload(&inner))
        .await
        .unwrap_or_else(|_| null_mpv_status())
}

/// `track-list` 原样 JSON 字符串（前端 `JSON.parse` 直接用，与手机仓桥面一致）。
#[tauri::command]
async fn mpv_tracks(app: AppHandle) -> Result<String, String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        // 用 ipc 的 get_property 直接拿（与 command_batch 是同一套 request 机制），
        // 属性不可用时 Err 原文交给前端。
        let value = mpv_ipc_handle(&inner)?.get_property("track-list")?;
        serde_json::to_string(&value).map_err(|e| format!("序列化 track-list 失败：{e}"))
    })
    .await?
}

// ---- 命令：播放控制 ----

#[tauri::command]
async fn mpv_play(app: AppHandle) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_prop(&inner, "pause", json!(false))).await?
}

#[tauri::command]
async fn mpv_pause(app: AppHandle) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_prop(&inner, "pause", json!(true))).await?
}

#[tauri::command]
async fn mpv_seek_to(app: AppHandle, seconds: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err(format!("seek 目标无效：{seconds}"));
        }
        mpv_command(
            &inner,
            &[json!("seek"), json!(seconds), json!("absolute")],
        )
        .map(|_| ())
    })
    .await?
}

#[tauri::command]
async fn mpv_set_rate(app: AppHandle, v: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !v.is_finite() {
            return Err(format!("倍速无效：{v}"));
        }
        // mpv 的 speed 下限是 0.01，这里按播放器语义收到 0.05..16，避免 0 或负数把播放卡死。
        mpv_set_prop(&inner, "speed", json!(v.clamp(0.05, 16.0)))
    })
    .await?
}

#[tauri::command]
async fn mpv_set_volume(app: AppHandle, v: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !v.is_finite() {
            return Err(format!("音量无效：{v}"));
        }
        mpv_set_prop(&inner, "volume", json!(v.clamp(0.0, 100.0)))
    })
    .await?
}

#[tauri::command]
async fn mpv_set_mute(app: AppHandle, muted: bool) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_prop(&inner, "mute", json!(muted))).await?
}

#[tauri::command]
async fn mpv_set_aid(app: AppHandle, aid: Option<i32>) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_track_prop(&inner, "aid", aid)).await?
}

#[tauri::command]
async fn mpv_set_sid(app: AppHandle, sid: Option<i32>) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_track_prop(&inner, "sid", sid)).await?
}

#[tauri::command]
async fn mpv_set_vid(app: AppHandle, vid: Option<i32>) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_track_prop(&inner, "vid", vid)).await?
}

/// 换片复位：`sid` 是**黏性属性**，上一部手动选的轨号（甚至 `sid=no`）会带到下一部，
/// 表现为「连播这集没有字幕」。手机仓 AGENTS §7 专门记过这条，换片前必须复位成 auto。
#[tauri::command]
async fn mpv_set_sid_auto(app: AppHandle) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_prop(&inner, "sid", json!("auto"))).await?
}

/// 挂外挂音轨（mpv 的 `audio-add`）。桌面侧没有转码链，外挂音轨直接交给 mpv 解码，
/// `select` 让它立刻切过去（与手机仓桥面 addAudio 的行为一致）。
#[tauri::command]
async fn mpv_add_audio(app: AppHandle, path: String) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if path.trim().is_empty() {
            return Err("外挂音轨路径为空".to_string());
        }
        mpv_command(&inner, &[json!("audio-add"), json!(path), json!("select")]).map(|_| ())
    })
    .await?
}

/// 停止播放（卸载文件、回到 idle）。mpv 进程保持活着，IPC 继续可用。
fn mpv_stop_impl(inner: &Arc<Mutex<MpvInner>>) -> Result<(), String> {
    mpv_command(inner, &[json!("stop")]).map(|_| ())
}

#[tauri::command]
async fn mpv_stop(app: AppHandle) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_stop_impl(&inner)).await?
}

// ---- 命令：字幕 ----

/// 挂外挂字幕。`select = true` 立即切到这条，否则只登记（`auto`）。
#[tauri::command]
async fn mpv_add_sub(app: AppHandle, path: String, select: bool) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        let flag = if select { "select" } else { "auto" };
        mpv_command(&inner, &[json!("sub-add"), json!(path), json!(flag)]).map(|_| ())
    })
    .await?
}

#[tauri::command]
async fn mpv_set_sub_delay(app: AppHandle, sec: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !sec.is_finite() {
            return Err(format!("字幕延时无效：{sec}"));
        }
        mpv_set_prop(&inner, "sub-delay", json!(sec))
    })
    .await?
}

#[tauri::command]
async fn mpv_set_sub_scale(app: AppHandle, x: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !x.is_finite() || x <= 0.0 {
            return Err(format!("字幕缩放无效：{x}"));
        }
        mpv_set_prop(&inner, "sub-scale", json!(x))
    })
    .await?
}

#[tauri::command]
async fn mpv_set_sub_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_prop(&inner, "sub-visibility", json!(visible))).await?
}

/// 字幕纵向位置（百分比，0 = 顶部，100 = 底部）。
#[tauri::command]
async fn mpv_set_sub_pos(app: AppHandle, pct: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !pct.is_finite() {
            return Err(format!("字幕位置无效：{pct}"));
        }
        mpv_set_prop(&inner, "sub-pos", json!(pct.clamp(0.0, 100.0)))
    })
    .await?
}

/// 字幕颜色：`#RRGGBB` 或 `#RRGGBBAA`。空串表示恢复默认（mpv 默认白色不透明），
/// 因为前端「默认」是存空串的；直接把空串写给 mpv 会报「颜色格式无效」。
#[tauri::command]
async fn mpv_set_sub_color(app: AppHandle, color: String) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        let value = normalize_sub_color(&color)?;
        mpv_set_prop(&inner, "sub-color", json!(value))
    })
    .await?
}

fn normalize_sub_color(color: &str) -> Result<String, String> {
    let c = color.trim();
    if c.is_empty() {
        return Ok("#FFFFFFFF".to_string());
    }
    let hex = c
        .strip_prefix('#')
        .ok_or_else(|| format!("字幕颜色格式无效（要 #RRGGBB）：{c}"))?;
    if !(hex.len() == 6 || hex.len() == 8) || !hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err(format!("字幕颜色格式无效（要 #RRGGBB 或 #RRGGBBAA）：{c}"));
    }
    Ok(format!("#{}", hex.to_ascii_uppercase()))
}

/// 字幕描边宽度（`sub-border-size`，像素，mpv 默认 3）。
#[tauri::command]
async fn mpv_set_sub_border(app: AppHandle, size: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        if !size.is_finite() {
            return Err(format!("字幕描边宽度无效：{size}"));
        }
        mpv_set_prop(&inner, "sub-border-size", json!(size.clamp(0.0, 100.0)))
    })
    .await?
}

// ---- 命令：视频矩形 ----

fn mpv_set_video_rect_impl(
    inner: &Arc<Mutex<MpvInner>>,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<(), String> {
    let (host, old_rect) = {
        let st = lock_inner(inner);
        (st.host_hwnd, st.rect)
    };
    if host == 0 {
        return Err("mpv 宿主窗口还没创建（先调用 mpv_init）".to_string());
    }
    let rect = (x, y, w.max(0), h.max(0));
    if rect != old_rect {
        hostwnd::set_rect(host, rect.0, rect.1, rect.2, rect.3)?;
        let mut st = lock_inner(inner);
        st.rect = rect;
        if let Some(overlay) = &st.overlay {
            let (cw, ch) = hostwnd::client_size(host);
            overlay.resize(cw, ch);
        }
    }
    // 每次布局都重新压一次 z-order：WebView2 重建容器窗口时新窗口会插到兄弟窗口
    // 下面（P0 实测），不重新压会给视频盖住 UI。已经是底层时这一步无副作用。
    hostwnd::keep_bottom(host);
    Ok(())
}

/// 摆放视频矩形（物理像素，主窗口客户区坐标）。前端按 `videoPictureBox()` 算好再传。
#[tauri::command]
async fn mpv_set_video_rect(app: AppHandle, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_set_video_rect_impl(&inner, x, y, w, h)).await?
}

/// 显示 / 隐藏 mpv 画面（离开播放页必须藏起来，否则最后一帧挂在首页下面）。
fn mpv_video_visible_impl(inner: &Arc<Mutex<MpvInner>>, visible: bool) -> Result<(), String> {
    let host = lock_inner(inner).host_hwnd;
    if host == 0 {
        return Err("mpv 宿主窗口还没创建（先调用 mpv_init）".to_string());
    }
    hostwnd::set_visible(host, visible)?;
    lock_inner(inner).video_hidden = !visible;
    Ok(())
}

#[tauri::command]
async fn mpv_video_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || mpv_video_visible_impl(&inner, visible)).await?
}

// ---- 命令：画面几何（cover / fill / 旋转 / 截图） ----

/// `panscan` 归一化：夹到 mpv 的合法区间 0..1；非有限值返回 `None`，调用方直接忽略。
///
/// 必须自己夹：实测 mpv 0.42 对越界值（1.5 / -0.5）回 `unsupported format for accessing
/// property`、属性保持原值 —— 前端滑块算出 1.0000001 就会变成一次失败调用，夹一下就不会。
fn normalize_panscan(v: f64) -> Option<f64> {
    if !v.is_finite() {
        return None;
    }
    Some(v.clamp(0.0, 1.0))
}

/// `video-aspect-override` 归一化：非有限值返回 `None`（忽略）；`<= 0` 表示「恢复自动」，
/// 必须写字符串 `"no"`。
///
/// **不能写 0**：mpv 0.42 手册里 0 是「关闭宽高比处理、按方形像素显示」（deprecated），
/// `-1` 是「强制用容器比例」（也是 deprecated），两者都不是「自动」。本机实测写 0 读回
/// `0.0`、写 `"no"` 读回 `-2.0`（= 初始默认值），只有 `"no"` 才是恢复自动。
/// 证据与渲染对照见 `research/mpv-p2-rust.md` §3。
fn aspect_override_value(aspect: f64) -> Option<Value> {
    if !aspect.is_finite() {
        return None;
    }
    if aspect <= 0.0 {
        return Some(json!("no"));
    }
    Some(json!(aspect))
}

/// `video-rotate` 归一化到 0/90/180/270。
///
/// 两个理由：① mpv 这个属性的区间是 0..359，负数 / 360 本机实测直接回
/// `unsupported format for accessing property`；② 本应用用 `--hwdec=auto-safe`，Windows
/// 上大概率落到 d3d11va（无 copy-back），那条解码路径**只支持 90° 步进**（手册原文），
/// 45° 虽然会被接受并存储，但渲染不出来。所以统一吸附到最近的四分之一圈，
/// 正好在中点的（±45°、±135°…）向上取整。
fn normalize_rotate(deg: i32) -> i32 {
    let d = deg.rem_euclid(360);
    ((d + 45) / 90) % 4 * 90
}

/// 「裁剪填满」（cover）：`panscan=1.0` 把画面放大到铺满宿主窗口并裁掉溢出部分；
/// 0 恢复留黑边（contain）。只在画面比例与窗口比例不一致时才有可见效果。
#[tauri::command]
async fn mpv_set_panscan(app: AppHandle, v: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || match normalize_panscan(v) {
        // 非有限值按「忽略」处理：不碰 mpv，也不给前端报错（滑块拖动途中可能出现 NaN）
        None => Ok(()),
        Some(clamped) => mpv_set_prop(&inner, "panscan", json!(clamped)),
    })
    .await?
}

/// 「拉伸填满」（fill）：把画面强行拉成给定宽高比。
/// `aspect > 0` 写 mpv 的 `video-aspect-override`（浮点比率），`aspect <= 0` 恢复自动。
/// 前端在 fill 模式下传**宿主窗口的宽高比** `w / h`，contain / cover 时传 0。
#[tauri::command]
async fn mpv_set_aspect_override(app: AppHandle, aspect: f64) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || match aspect_override_value(aspect) {
        None => Ok(()),
        Some(value) => mpv_set_prop(&inner, "video-aspect-override", value),
    })
    .await?
}

/// 画面旋转（先加命令，前端暂未接线）。度数先归一化到 0/90/180/270。
/// 注意 `0` 不是「绝对不转」，而是「跟随文件自带的 rotation 元数据」—— 这正是默认行为。
#[tauri::command]
async fn mpv_set_video_rotate(app: AppHandle, deg: i32) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        mpv_set_prop(&inner, "video-rotate", json!(normalize_rotate(deg)))
    })
    .await?
}

/// `screenshot-to-file` 的参数：路径 + `video` 模式（只要画面，不含字幕 / OSD）。
///
/// 路径会被 mpv 做属性展开（手册：Like all input command parameters, the filename is
/// subject to property expansion），含 `%` / `${...}` 的路径会被改写 —— 缩略图路径由前端
/// 从视频路径派生，正常不会命中；真命中时 mpv 的报错会原样交给前端。
fn screenshot_args(path: &str) -> Result<Vec<Value>, String> {
    let p = path.trim();
    if p.is_empty() {
        return Err("截图路径为空".to_string());
    }
    Ok(vec![json!("screenshot-to-file"), json!(p), json!("video")])
}

/// 截图到文件（给以后做缩略图用）。失败原样返回 mpv 的错误：没加载视频时实测是
/// `mpv 执行 screenshot-to-file 失败：error running command`。
#[tauri::command]
async fn mpv_screenshot(app: AppHandle, path: String) -> Result<(), String> {
    let inner = mpv_inner(&app);
    crate::blocking::blocking(move || {
        let args = screenshot_args(&path)?;
        mpv_command(&inner, &args).map(|_| ())
    })
    .await?
}

/// 当前版本号，直接取 `Cargo.toml` 的 `package.version` —— 和安装包同源，
/// 发版时把三处版本号改完这里自动跟上，不用再手抄第四处。
/// 前端首帧画完报到：这时才把窗口显示出来。窗口配置成 visible=false 启动，
/// 否则 WebView2 还没画出页面时窗口先露出白底（用户实测「启动白屏一下」）。
/// 后端另有 800ms 兜底 show —— 前端脚本异常时窗口不能一直藏着。
/// 测试模式「显示但不激活」：SW_SHOWNOACTIVATE 不抢前台焦点，不移动系统光标。
#[cfg(windows)]
fn show_inactive(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
    if let Ok(hwnd) = win.hwnd() {
        let raw = hwnd.0 as isize;
        if raw != 0 {
            unsafe {
                ShowWindow(raw as *mut core::ffi::c_void, SW_SHOWNOACTIVATE);
            }
        }
    }
}

#[cfg(not(windows))]
fn show_inactive(win: &tauri::WebviewWindow) {
    let _ = win.show();
}

#[tauri::command]
fn ui_ready(app: tauri::AppHandle) {
    let action = testmode::ready_action(testmode::config());
    if let Some(win) = app.get_webview_window("main") {
        match action {
            // 生产保持既有行为：首帧画完后 show + set_focus（启动白屏修复的配套）。
            testmode::ReadyWindowAction::Focus => {
                let _ = win.show();
                let _ = win.set_focus();
            }
            testmode::ReadyWindowAction::ShowInactive => show_inactive(&win),
            testmode::ReadyWindowAction::KeepHidden => {}
        }
    }
}
/// mpv 通路的全屏：只切 Tauri 主窗口的原生全屏，不让 WebView2 进入 HTML 全屏。
/// WebView2 的 HTML 全屏会变成不透明黑层，直接盖死底下的 mpv 宿主子窗口；
/// 原生窗口全屏时透明 webview 仍然透得出独立子窗口的画面。
#[tauri::command]
async fn window_set_fullscreen(app: AppHandle, fullscreen: bool) -> Result<(), String> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    win.set_fullscreen(fullscreen)
        .map_err(|e| format!("切换全屏失败: {e}"))
}
#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
/// 测试模式握手信息：永远可调；禁用时返回固定关闭态，不含 token。
#[tauri::command]
fn test_mode_info() -> Value {
    crate::testmode::info_for(crate::testmode::config())
}

/// 页面测试 API 就绪握手：协议号不匹配返回 E_PROTOCOL；禁用时页面不会调用。
#[tauri::command]
fn test_ui_ready(
    runtime: tauri::State<'_, Arc<testctl::TestRuntime>>,
    protocol: u32,
) -> Result<(), String> {
    if !crate::testmode::config().enabled {
        return Err("E_TEST_DISABLED".to_string());
    }
    runtime.core().set_ui_ready(protocol)
}

/// 页面 RPC 执行结果回传：未知/迟到 id 忽略并返回 Ok(())，避免页面在关停后报错。
#[tauri::command]
fn test_rpc_result(
    runtime: tauri::State<'_, Arc<testctl::TestRuntime>>,
    id: u64,
    ok: bool,
    data: Option<Value>,
    error: Option<testctl::RpcErrorPayload>,
) -> Result<(), String> {
    if !crate::testmode::config().enabled {
        return Err("E_TEST_DISABLED".to_string());
    }
    runtime.complete(id, ok, data, error);
    Ok(())
}

/// 前端把断点位置等易失状态写完后回执，安装器退出握手线程随即放行 Tauri 正常退出。
#[tauri::command]
fn installer_shutdown_ack() {
    installer_exit::acknowledge_exit();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 单实例 + 命令行参数转发交给官方插件（2.5.x）：
    //   - 它内部同样用命名互斥量（`{identifier}-sim`）在 webview 创建前拦下第二个实例，
    //     拦它的理由没变：两个实例会各自 spawn 一个 mpv.exe（抢同一个音频设备、各自的
    //     宿主子窗口叠在同一个主窗口上），而且两个进程的关窗清理互不覆盖，先关的那个
    //     不会替对方收尸。
    //   - 关键差别是**它会用 WM_COPYDATA 把第二个进程的 argv 转发给第一个实例**。
    //     以前手写的闸门只会静默 exit(0)，于是「程序已经开着时双击另一个视频」等于
    //     什么都没发生 —— 那比不开还糟。插件失败时只 warn（互斥量建不出来也照样放行），
    //     行为和原来手写版的 fail-open 一致。
    //   - 必须注册成**第一个 plugin**：它要在其它插件初始化与 webview 创建之前跑完，
    //     第二个实例才不会先闪一个窗口、也不会去抢 WebView2 的用户数据目录。
    let boot_cfg = testmode::config();
    let builder = tauri::Builder::default();
    // 测试模式跳过单实例互斥（并行 E2E 需要多个隔离实例）；生产保持官方插件行为。
    let builder = if testmode::single_instance_enabled(boot_cfg) {
        builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // 第二实例带文件参数过来：存 state + 发事件，前端立刻换片。
            if let Some(path) = open_file::video_from_args(argv) {
                open_file::stash(app, path);
            }
            // 用户双击文件后必须有反应：把已有窗口捞到前台，别只是换个片却停在托盘后面。
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
    } else {
        builder
    };
    let app = builder
        .manage(open_file::PendingOpen::default())
        .manage(updater::VerifiedDownload::default())
        .invoke_handler(tauri::generate_handler![
            app_version,
            updater::updater_check,
            updater::updater_download,
            updater::updater_install,
            updater::updater_open_releases,
            open_file::take_open_file,
            fs_stat,
            pair_danmaku,
            scan_folder,
            read_text,
            scan_subtitles,
            autostart::get_autostart,
            autostart::set_autostart,
            pick_video,
            pick_folder,
            reveal_path,
            // mpv 内核（P1）：名字是前端垫片的调用契约，不要改
            mpv_init,
            mpv_open,
            mpv_status,
            mpv_tracks,
            mpv_play,
            mpv_pause,
            mpv_seek_to,
            mpv_set_rate,
            mpv_set_volume,
            mpv_set_mute,
            mpv_set_aid,
            mpv_set_sid,
            mpv_set_vid,
            mpv_set_sid_auto,
            mpv_add_audio,
            mpv_add_sub,
            mpv_set_sub_delay,
            mpv_set_sub_scale,
            mpv_set_sub_visible,
            mpv_set_sub_pos,
            mpv_set_sub_color,
            mpv_set_sub_border,
            mpv_stop,
            mpv_set_video_rect,
            mpv_video_visible,
            // mpv 画面几何（P2）：cover / fill / 旋转 / 截图，命令名即前端契约
            mpv_set_panscan,
            mpv_set_aspect_override,
            mpv_set_video_rotate,
            mpv_screenshot,
            native_danmaku::mpv_native_status,
            native_danmaku::mpv_native_queue,
            native_danmaku::mpv_native_style,
            native_danmaku::mpv_native_sync,
            native_danmaku::mpv_native_frame_limit,
            ui_ready,
            window_set_fullscreen,
            test_mode_info,
            test_ui_ready,
            test_rpc_result,
            installer_shutdown_ack
        ])
        .manage(MpvState::default())
        .manage(Arc::new(testctl::TestRuntime::default()))
        .setup(|app| {
            // 正常启动时顺手清掉上次更新留下的暂存/半成品；安装器可能仍被系统映射片刻，
            // 删不掉的文件留到下次启动再试，不能因此影响启动。
            if let Ok(data_dir) = app.path().app_data_dir() {
                updater::cleanup_stale_updates(&data_dir.join("updates"));
            }
            // 窗口标题带上版本号。不写进 tauri.conf.json 是因为那里发版时要手改，
            // 而版本号的唯一真相是 Cargo.toml —— 从这里取永远不会对不上。
            // 前端改 document.title 不会同步到窗口标题，所以只能在后端设。
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title(&format!(
                    "Danmuku Video Player v{} · 本地视频 + 弹幕播放器",
                    env!("CARGO_PKG_VERSION")
                ));
            }
            // 测试控制面：仅当 BPLAYER_TEST_MODE=1 + 合法 token + HTTP=1 + 绝对 discovery 才监听。
            // 启动失败只记 stderr 不 panic：不能因为测试口子起不来影响正常窗口启动。
            let test_cfg = testmode::config();
            if test_cfg.http {
                if let Some(token) = test_cfg.token.clone() {
                    let runtime = app
                        .state::<Arc<testctl::TestRuntime>>()
                        .inner()
                        .clone();
                    let control = Arc::new(testctl::TauriControl::new(
                        app.handle().clone(),
                        runtime.clone(),
                    ));
                    match testctl::start_server(
                        token,
                        test_cfg,
                        control as Arc<dyn testctl::ControlBackend>,
                    ) {
                        Ok(server) => runtime.set_server(server),
                        Err(e) => eprintln!(
                            "[testctl] start failed: {}",
                            testmode::redact_text(&e)
                        ),
                    }
                }
            }
            // 兜底显示：正常路径是前端首帧画完后调 ui_ready 再 show（避免白屏）。
            // 前端脚本异常 / 加载失败时这里 800ms 强制显示，否则用户看到的是「程序没启动」。
            {
                let handle = app.handle().clone();
                // 启动前捕获窗口策略：测试模式不要被兜底线程强制 show 出来
                // （hidden 模式必须始终不显示，默认模式由前端 ui_ready 走 ShowInactive）。
                let boot_action = testmode::ready_action(testmode::config());
                let spawned = std::thread::Builder::new()
                    .name("boot-show".into())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_millis(800));
                        if boot_action != testmode::ReadyWindowAction::Focus {
                            return;
                        }
                        if let Some(win) = handle.get_webview_window("main") {
                            if !win.is_visible().unwrap_or(true) {
                                let _ = win.show();
                            }
                        }
                    });
                if let Err(e) = spawned {
                    eprintln!("[boot] 兜底显示线程启动失败：{e}");
                }
            }            // 首次启动：如果是从「打开方式」/文件关联拉起来的，文件路径就在自己的 argv 里。
            // 这时 webview 还没加载完，emit 必然丢，所以只落 state，等前端初始化完
            // 主动 invoke('take_open_file') 取走（第二实例走的是 stash + 事件那条路）。
            if let Some(path) = open_file::video_from_args(std::env::args()) {
                let state = app.state::<open_file::PendingOpen>();
                *state.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
            }
            // mpv 内核延迟初始化：主窗口 HWND 在 setup 时已经存在，但 WebView2 的容器窗口
            // 是异步建的 —— 立刻拉 mpv 会让宿主子窗口的 z-order 被后建的 WebView 容器
            // 重新排到底下（P0 实测「后建的子窗口排在已有兄弟窗口下面」）。等 300 ms 落位。
            // 失败不 panic：原因存进 state 并发 `mpv://init-error`，前端调 `mpv_init`
            // 会拿到同一段错误原文（"不要静默"）。
            if std::env::var_os(MPV_DISABLE_ENV).is_none() {
                let handle = app.handle().clone();
                let spawned = std::thread::Builder::new()
                    .name("mpv-boot".into())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_millis(300));
                        if let Err(e) = ensure_mpv_init(&handle) {
                            let _ = handle.emit(MPV_EVENT_INIT_ERROR, json!({ "message": e }));
                        }
                    });
                if let Err(e) = spawned {
                    eprintln!("[mpv] 启动后台初始化线程失败：{e}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 关窗即收掉 mpv 子进程与宿主子窗口，不要让它们变孤儿（占音频设备 / 文件句柄）
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                app.state::<Arc<testctl::TestRuntime>>().stop();
                app.state::<MpvState>().shutdown();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    // 主线程事件循环即将开跑：安装器的隐藏锚窗建在当前线程，Tauri 的消息泵会分发它的
    // WM_APP+64；生命周期互斥体从此刻一直持有到进程退出。
    if let Err(e) = installer_exit::install(app.handle().clone()) {
        eprintln!("[installer-lifecycle] 退出握手初始化失败：{e}");
    }
    app.run(|app, event| {
        // 退出事件兜底清理：正常关窗 / /v1/shutdown / 安装器温和退出的 exit(0) 都走这里，
        // 保证 discovery 删除、pending RPC 收敛、mpv/mock 进程回收。
        if let tauri::RunEvent::Exit = event {
            app.state::<Arc<testctl::TestRuntime>>().stop();
            app.state::<MpvState>().shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个测试一个独立目录：cargo test 默认多线程并行，共用目录会互相踩。
    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bplayer-lib-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(dir: &Path, name: &str) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, b"x").unwrap();
        p
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn fs_stat_impl_labels_file_dir_and_missing() {
        let dir = scratch("stat");
        let file = touch(&dir, "a.mkv");
        let st = fs_stat_impl(&s(&file));
        assert_eq!((st.kind.as_str(), st.size), ("file", 1));
        let st = fs_stat_impl(&s(&dir));
        assert_eq!((st.kind.as_str(), st.size), ("dir", 0));
        let st = fs_stat_impl(&s(&dir.join("nope.mkv")));
        assert_eq!((st.kind.as_str(), st.size), ("missing", 0));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 回归：外挂字幕只认同基名（含 .语言后缀 变体），跳过 .tmp 与本应用的缓存产物。
    #[test]
    fn scan_subtitles_impl_matches_base_and_skips_our_products() {
        let dir = scratch("subs");
        let video = touch(&dir, "Movie.2009.mkv");
        for n in [
            "Movie.2009.srt",         // 同名，排最前
            "Movie.2009.chs.ass",     // 语言后缀变体
            "movie.2009.CHS.vtt",     // 大小写不同也是同一部片
            "Movie.2009.tmp.srt",     // 半成品
            "Movie.2009 (字幕1).srt",  // 本应用缓存产物
            "Movie.2009 (AAC).srt",   // 转码缓存标记
            "Movie.2010.srt",         // 另一部片
            "Movie.2009.nfo",         // 不是字幕
        ] {
            touch(&dir, n);
        }
        let got: Vec<String> = scan_subtitles_impl(&s(&video)).into_iter().map(|f| f.name).collect();
        assert_eq!(got, vec!["Movie.2009.srt", "Movie.2009.chs.ass", "movie.2009.CHS.vtt"]);

        // 路径必须指向真实文件，前端拿它去读内容
        for f in scan_subtitles_impl(&s(&video)) {
            assert!(Path::new(&f.path).is_file(), "路径不可读：{}", f.path);
        }

        let alone = scratch("subs-none");
        touch(&alone, "Other.mkv");
        assert!(scan_subtitles_impl(&s(&alone.join("Other.mkv"))).is_empty());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&alone);
    }

    /// 回归：播放列表只列视频、跳过 (AAC) 缓存、按名排序、配同名弹幕（xml 优先）。
    #[test]
    fn scan_folder_impl_skips_cache_sorts_and_pairs_danmaku() {
        let dir = scratch("folder");
        for n in [
            "B.MKV",           // 扩展名大写也算视频
            "A.mp4",
            "A (AAC).mkv",     // 本应用转码产物，不能重复出现在列表里
            "A (AAC).tmp.mkv", // 转码半成品
            "A (音轨1).mka",    // 音频产物，不是视频
            "notes.txt",       // 无关文件
            "a.xml",           // A 的弹幕：xml 优先于 a.json
            "a.json",
            "B.JSON",          // 基名忽略大小写
            "C.mkv",           // 没有弹幕
        ] {
            touch(&dir, n);
        }
        let scan = scan_folder_impl(&s(&dir));
        let names: Vec<&str> = scan.episodes.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["A.mp4", "B.MKV", "C.mkv"], "应按名排序且不含缓存产物");

        assert_eq!(scan.episodes[0].danmaku.as_deref(), Some("a.xml"));
        assert_eq!(scan.episodes[1].danmaku.as_deref(), Some("B.JSON"));
        assert_eq!(scan.episodes[2].danmaku, None);
        assert_eq!(scan.episodes[0].size, 1, "size 来自 entry.metadata()");
        assert_eq!(scan.label, dir.file_name().unwrap().to_string_lossy());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 缺陷 A5 回归：播放列表必须按自然排序（人类排序）。
    /// 修复前 `scan_folder_impl` 是纯小写字典序，于是「第10集」排在「第1集」前面，
    /// 用户点开文件夹看到的集数顺序是乱的。
    #[test]
    fn scan_folder_impl_sorts_episodes_naturally() {
        let dir = scratch("folder-natural");
        for n in ["第10集.mp4", "第2集.mp4", "第1集.mp4", "第11集.mp4"] {
            touch(&dir, n);
        }
        fs::write(dir.join("第2集.xml"), b"<i/>").unwrap();
        let scan = scan_folder_impl(&s(&dir));
        let names: Vec<&str> = scan.episodes.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["第1集.mp4", "第2集.mp4", "第10集.mp4", "第11集.mp4"],
            "集数应按数值排序"
        );
        // 排序后弹幕配对不能跟着错位
        assert_eq!(scan.episodes[1].danmaku.as_deref(), Some("第2集.xml"));
        assert_eq!(scan.episodes[0].danmaku, None);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A5 单测辅助：按 natural_cmp 排序后取回名字。
    fn natural_sorted(items: &[&str]) -> Vec<String> {
        let mut v: Vec<String> = items.iter().map(|s| s.to_string()).collect();
        v.sort_by(|a, b| natural_cmp(a, b));
        v
    }

    /// A5 单测：集数按数值排，不能被纯字典序带偏。
    #[test]
    fn natural_cmp_orders_episode_numbers() {
        assert_eq!(
            natural_sorted(&["第10集.mp4", "第2集.mp4", "第1集.mp4"]),
            vec!["第1集.mp4", "第2集.mp4", "第10集.mp4"]
        );
        // 纯字典序的反例：第10 会压在第1 前面，这里顺带确认期望值不是旧行为
        let mut lex: Vec<&str> = vec!["第10集.mp4", "第2集.mp4", "第1集.mp4"];
        lex.sort_by_key(|s| s.to_lowercase());
        assert_eq!(lex[0], "第10集.mp4", "旧字典序反例变了，说明算例失效");
    }

    /// A5 单测：大小写不敏感，a 排在 B 前（旧实现 to_lowercase 后正好也这样，
    /// 但这条防的是将来谁把 non-digit 段改成大小写敏感比较）。
    #[test]
    fn natural_cmp_is_case_insensitive() {
        assert_eq!(natural_sorted(&["B.mp4", "a.mp4"]), vec!["a.mp4", "B.mp4"]);
        assert_eq!(natural_cmp("A.mp4", "a.MP4"), Ordering::Equal);
    }

    /// A5 单测：数字段与非数字段交替时，逐段比较。
    /// 期望：ep2b < ep02a（数值同为 2，前导零少的在前，再比 a/b）< ep10。
    #[test]
    fn natural_cmp_handles_mixed_digit_and_text_runs() {
        assert_eq!(
            natural_sorted(&["ep02a.mp4", "ep2b.mp4", "ep10.mp4"]),
            vec!["ep2b.mp4", "ep02a.mp4", "ep10.mp4"]
        );
    }

    /// A5 单测：前导零数值相同，排序必须确定、可重复且不 panic。
    #[test]
    fn natural_cmp_handles_leading_zeros_deterministically() {
        let once = natural_sorted(&["01.mp4", "1.mp4", "001.mp4"]);
        assert_eq!(once, vec!["1.mp4", "01.mp4", "001.mp4"]);
        // 任意输入顺序都应得到同一结果（等值部分有显式 tie-break）
        for order in [
            ["001.mp4", "01.mp4", "1.mp4"],
            ["01.mp4", "001.mp4", "1.mp4"],
            ["1.mp4", "001.mp4", "01.mp4"],
        ] {
            assert_eq!(natural_sorted(&order), once, "输入顺序 {order:?} 结果不稳定");
        }
        // 超长数字段不能靠整数解析（这里 30 位，u64 会溢出）
        assert_eq!(natural_cmp("a1.mp4", "a0000000000000000000000000001.mp4"), Ordering::Less);
    }

    /// A5 单测：纯中文无数字文件名仍然稳定有序，不能乱。
    #[test]
    fn natural_cmp_keeps_plain_chinese_names_stable() {
        assert_eq!(
            natural_sorted(&["附录.mp4", "反派 (下).mp4", "反派 (上).mp4"]),
            vec!["反派 (上).mp4", "反派 (下).mp4", "附录.mp4"]
        );
        // 完全相等 → 稳定排序保持输入顺序（不 panic、不产生随机序）
        assert_eq!(natural_sorted(&["同名.mp4", "同名.mp4"]), vec!["同名.mp4", "同名.mp4"]);
    }

    /// 回归：xml 优先于 json，基名忽略大小写，配不上返回 None（前端据此不显示弹幕）。
    #[test]
    fn pair_danmaku_impl_prefers_xml_and_is_case_insensitive() {
        let dir = scratch("danmaku");
        let video = touch(&dir, "A.mkv");
        fs::write(dir.join("a.json"), br#"{"n":1}"#).unwrap();
        fs::write(dir.join("A.xml"), b"<i/>").unwrap();
        let got = pair_danmaku_impl(&s(&video)).expect("应该配上 A.xml");
        assert_eq!((got.name.as_str(), got.text.as_str()), ("A.xml", "<i/>"));
        assert!(pair_danmaku_impl(&s(&dir.join("B.mkv"))).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 回归：循环体里用 `?` 时，目录里任一**无扩展名**文件（Makefile / README /
    /// LICENSE）都会让整个配对提前返回 None —— 整部片静默丢弹幕且无从排查。
    /// 这里钉住「无扩展名 = 不是候选，跳过继续找」的语义。
    #[test]
    fn pair_danmaku_impl_ignores_files_without_extension() {
        let dir = scratch("danmaku-noext");
        let video = touch(&dir, "A.mkv");
        touch(&dir, "Makefile");
        touch(&dir, "LICENSE");
        fs::write(dir.join("A.xml"), b"<i/>").unwrap();
        let got = pair_danmaku_impl(&s(&video)).expect("无扩展名文件不该让弹幕配对失明");
        assert_eq!((got.name.as_str(), got.text.as_str()), ("A.xml", "<i/>"));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 上限边界：恰好等于上限要放行（防"正好 64 MB 的弹幕被判超大"），多一个字节才拒。
    /// 用注入的 limit 测，不真造 64 MB 文件；另外单独测"读流时按实际字节数判定"这一层，
    /// 因为 metadata 先验看的是文件声明大小，够不到这条路径。
    #[test]
    fn read_limit_boundary() {
        assert!(!too_large(MAX_READ_BYTES - 1, MAX_READ_BYTES));
        assert!(!too_large(MAX_READ_BYTES, MAX_READ_BYTES));
        assert!(too_large(MAX_READ_BYTES + 1, MAX_READ_BYTES));

        // 读流判定：limit+1 字节就必须失败，且错误文案能被前端 toast 直接显示
        let err = read_stream_capped(std::io::Cursor::new(vec![7u8; 5]), 4).unwrap_err();
        assert!(err.contains("上限"), "错误文案应说明超限：{err}");
        assert_eq!(read_stream_capped(std::io::Cursor::new(vec![7u8; 4]), 4).unwrap().len(), 4);

        // 文件层：metadata 先验与整读都给同一个界限
        let dir = scratch("cap");
        let p = dir.join("a.txt");
        fs::write(&p, b"abcd").unwrap();
        assert_eq!(read_capped(&s(&p), 4).unwrap(), b"abcd");
        assert!(read_capped(&s(&p), 3).is_err(), "4 字节文件在 3 字节上限下必须拒");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 真造一个"声明 64 MB + 1 字节"的稀疏文件（set_len 不占磁盘、不占内存），
    /// 覆盖用户实际踩到的路径：同目录一个超大损坏 .xml。
    #[test]
    fn oversized_file_is_rejected_and_does_not_break_danmaku_pairing() {
        let dir = scratch("oversize");
        let big = dir.join("A.xml");
        fs::File::create(&big).unwrap().set_len(MAX_READ_BYTES + 1).unwrap();
        let video = touch(&dir, "A.mkv");

        let text = read_text_impl(&s(&big)).unwrap_err();
        assert!(text.contains("上限"), "read_text 超限要给前端可读的 Err：{text}");

        // 弹幕超限不是错误：当作这部片没有弹幕，开片流程继续
        assert!(pair_danmaku_impl(&s(&video)).is_none(), "超大弹幕必须静默当作没有");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 薄壳也要真的能跑：每个 async 命令都是"进线程池 + 保持不变语义"，
    /// 只测 impl 会漏掉薄壳接错函数的低级错误。
    #[test]
    fn async_shells_keep_sync_semantics() {
        let dir = scratch("shell");
        let file = touch(&dir, "a.mkv");
        fs::write(&file, b"hi").unwrap();

        let st = tauri::async_runtime::block_on(fs_stat(s(&file)));
        assert_eq!((st.kind.as_str(), st.size), ("file", 2));

        let st = tauri::async_runtime::block_on(fs_stat(s(&dir.join("nope.mkv"))));
        assert_eq!(st.kind, "missing");

        let text = tauri::async_runtime::block_on(read_text(s(&file))).unwrap();
        assert_eq!(text, "hi");
        assert!(tauri::async_runtime::block_on(read_text(s(&dir.join("nope.txt")))).is_err());

        let subs = tauri::async_runtime::block_on(scan_subtitles(s(&file)));
        assert!(subs.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// `panscan`：夹 0..1；非有限值给 `None`（命令直接 Ok、不碰 mpv）。
    /// 钉住理由：mpv 0.42 对越界值回 `unsupported format for accessing property`
    /// 且属性保持原值（见 `research/mpv-p2-rust.md` §4.1）。
    #[test]
    fn normalize_panscan_clamps_and_ignores_non_finite() {
        assert_eq!(normalize_panscan(-0.5), Some(0.0));
        assert_eq!(normalize_panscan(0.0), Some(0.0));
        assert_eq!(normalize_panscan(0.42), Some(0.42));
        assert_eq!(normalize_panscan(1.0), Some(1.0));
        // 前端算出来的「略超 1」必须被夹住，否则 mpv 整个 set 会失败
        assert_eq!(normalize_panscan(1.0 + f64::EPSILON), Some(1.0));
        assert_eq!(normalize_panscan(9.9), Some(1.0));
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(normalize_panscan(bad), None, "{bad} 应被忽略");
        }
    }

    /// `video-aspect-override`：**0（与负数）必须映射成字符串 `"no"`，不能写成数值 0**。
    /// mpv 里数值 0 = 关闭宽高比处理（按方形像素）、-1 = 强制容器比例，都不是「自动」；
    /// 实测只有 `"no"` 读回 -2（初始默认值）。这条测试就是防有人「顺手改回 0」。
    #[test]
    fn aspect_override_maps_zero_and_negatives_to_no() {
        assert_eq!(aspect_override_value(0.0), Some(json!("no")));
        assert_eq!(aspect_override_value(-0.0), Some(json!("no")));
        assert_eq!(aspect_override_value(-1.0), Some(json!("no")));
        assert_eq!(aspect_override_value(-1.5), Some(json!("no")));

        // 正数必须透传成 JSON 数字（mpv 属性是浮点类型，实测数字与 "16:9" 都接受）
        let wide = aspect_override_value(16.0 / 9.0).expect("正数不能被当成忽略");
        assert!(wide.is_number(), "应写 JSON 数字而不是字符串：{wide}");
        assert!((wide.as_f64().unwrap() - 16.0 / 9.0).abs() < 1e-12);

        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(aspect_override_value(bad), None, "{bad} 应被忽略");
        }
    }

    /// `video-rotate`：归一化到 0/90/180/270。
    /// mpv 的属性区间是 0..359（负数 / 360 直接报错），且硬解无 copy-back 时只支持 90° 步进，
    /// 所以任何度数都必须先吸附再发给 mpv。
    #[test]
    fn normalize_rotate_snaps_to_quarter_turns() {
        for deg in [0, 90, 180, 270] {
            assert_eq!(normalize_rotate(deg), deg, "{deg}° 应原样保留");
        }
        assert_eq!(normalize_rotate(360), 0);
        assert_eq!(normalize_rotate(720), 0);
        assert_eq!(normalize_rotate(450), 90);
        assert_eq!(normalize_rotate(-90), 270);
        assert_eq!(normalize_rotate(-270), 90);

        // 非 90 倍数吸附到最近的四分之一圈；中点（±45°）统一向上取整，
        // 所以 -45 与 315（同一角度）必须给同一结果。
        assert_eq!(normalize_rotate(44), 0);
        assert_eq!(normalize_rotate(45), 90);
        assert_eq!(normalize_rotate(46), 90);
        assert_eq!(normalize_rotate(134), 90);
        assert_eq!(normalize_rotate(135), 180);
        assert_eq!(normalize_rotate(315), 0);
        assert_eq!(normalize_rotate(-45), 0);

        // 极端值不能 panic（用 rem_euclid 而不是 %）
        assert_eq!(normalize_rotate(i32::MIN), 270);
        assert_eq!(normalize_rotate(i32::MAX), 90);
    }

    /// `screenshot-to-file` 的参数形状：必须带 `video` 模式（不含字幕 / OSD），
    /// 空路径要在碰 mpv 之前就 Err（前端拿到的错误是给 toast 直读的中文）。
    #[test]
    fn screenshot_args_trim_path_and_use_video_mode() {
        let args = screenshot_args("  H:\\tmp\\thumb.png  ").expect("正常路径");
        assert_eq!(args.len(), 3);
        assert_eq!(args[0], json!("screenshot-to-file"));
        assert_eq!(args[1], json!("H:\\tmp\\thumb.png"), "路径要 trim 后再给 mpv");
        assert_eq!(args[2], json!("video"), "video 模式 = 不带字幕/OSD");
        for bad in ["", "   ", "\t\r\n"] {
            assert!(screenshot_args(bad).is_err(), "空路径必须 Err：{bad:?}");
        }
    }
}
