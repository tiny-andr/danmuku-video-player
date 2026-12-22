// 测试口子策略层：开关解析、副作用拦截、路径脱敏、媒体 id。
//
// 设计约束（为什么全部收在一个模块）：
// - 默认关闭：只有 BPLAYER_TEST_MODE 精确等于 "1" 且令牌合法才启用；半配置宁可整体禁用，
//   不允许出现「策略门开了、HTTP 没开」或反向的半启用状态。
// - fail-closed：令牌缺失/非法、HTTP=1 却没有绝对路径 discovery 文件，都直接整体禁用。
// - 生产默认路径必须不受影响：未启用时 guard 放行、单实例插件照常注册、恢复 show()+focus。
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const PROTOCOL_VERSION: u32 = 1;

/// 测试模式配置快照。`invalid_reason` 只用于 stderr 诊断，绝不返回给前端。
#[derive(Clone, Debug, Default)]
pub struct TestConfig {
    pub enabled: bool,
    pub token: Option<String>,
    pub http: bool,
    pub discovery: Option<PathBuf>,
    pub hidden: bool,
    /// (node 可执行文件, mock 脚本路径)；仅测试模式显式给出且文件存在时才有值。
    pub mock: Option<(PathBuf, PathBuf)>,
    /// 只要给了 BPLAYER_TEST_NODE / BPLAYER_TEST_MPV_MOCK 之一就算「请求了 mock」，
    /// 缺文件时由 mock_error 拒绝启动 mpv，绝不回退真实 mpv。
    pub mock_requested: bool,
    pub mock_error: Option<&'static str>,
    pub invalid_reason: Option<&'static str>,
}

impl TestConfig {
    fn disabled(reason: Option<&'static str>) -> Self {
        Self {
            invalid_reason: reason,
            ..Self::default()
        }
    }
}

fn valid_token(s: &str) -> bool {
    let len = s.len();
    (32..=128).contains(&len)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// 纯函数入口：单测注入自己的环境变量表，进程里由 `config()` 包一层 std::env。
pub fn parse<F: Fn(&str) -> Option<String>>(get: F) -> TestConfig {
    if get("BPLAYER_TEST_MODE").as_deref() != Some("1") {
        return TestConfig::disabled(None);
    }
    let token = match get("BPLAYER_TEST_TOKEN") {
        Some(t) if valid_token(&t) => t,
        _ => return TestConfig::disabled(Some("E_TEST_TOKEN")),
    };
    let http = get("BPLAYER_TEST_HTTP").as_deref() == Some("1");
    let discovery = get("BPLAYER_TEST_DISCOVERY")
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    if http {
        // HTTP 控制面必须能写出 discovery，否则外部脚本拿不到端口/认证入口；
        // 相对路径取决于工作目录，跨进程不可预测，同样按配置错误整体禁用。
        match &discovery {
            Some(p) if p.is_absolute() => {}
            _ => return TestConfig::disabled(Some("E_TEST_DISCOVERY")),
        }
    }
    let hidden = get("BPLAYER_TEST_HIDDEN").as_deref() == Some("1");

    let node = get("BPLAYER_TEST_NODE").filter(|s| !s.trim().is_empty());
    let script = get("BPLAYER_TEST_MPV_MOCK").filter(|s| !s.trim().is_empty());
    let mock_requested = node.is_some() || script.is_some();
    let mut mock = None;
    let mut mock_error = None;
    if mock_requested {
        match (node, script) {
            (Some(n), Some(s)) if Path::new(&n).is_file() && Path::new(&s).is_file() => {
                mock = Some((PathBuf::from(n), PathBuf::from(s)));
            }
            _ => mock_error = Some("E_TEST_MOCK_MISSING"),
        }
    }

    TestConfig {
        enabled: true,
        token: Some(token),
        http,
        discovery,
        hidden,
        mock,
        mock_requested,
        mock_error,
        invalid_reason: None,
    }
}

pub fn config() -> &'static TestConfig {
    static CFG: OnceLock<TestConfig> = OnceLock::new();
    CFG.get_or_init(|| {
        let cfg = parse(|k| std::env::var(k).ok());
        if !cfg.enabled {
            if let Some(reason) = cfg.invalid_reason {
                eprintln!("[testmode] disabled: {reason}");
            }
        }
        cfg
    })
}

/// 测试模式下受门控命令的统一拒绝文案（不带任何路径/参数）。
pub fn guard_for(cfg: &TestConfig, feature: &str) -> Result<(), String> {
    if cfg.enabled {
        Err(format!("E_TEST_BLOCKED: {feature} 在测试模式下不可用"))
    } else {
        Ok(())
    }
}

pub fn guard(feature: &str) -> Result<(), String> {
    guard_for(config(), feature)
}

/// 媒体 id：不透明、稳定，供快照/响应使用，避免暴露真实路径与文件名。
/// 归一化规则：小写 + 反斜杠转正斜杠；哈希域分隔串把「媒体路径」与其它用途隔开。
pub fn media_id(path: &str) -> String {
    let norm = path.to_lowercase().replace('\\', "/");
    let mut h = Sha256::new();
    h.update(b"bplayer-media\0");
    h.update(norm.as_bytes());
    let hex = hex::encode(h.finalize());
    format!("m_{}", &hex[..12])
}

fn is_path_stop(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '|' | ')' | ']' | '}' | ',' | ';')
}

/// 把文本中的 Windows 盘符路径 / UNC / Unix 家目录路径替换成 `<path>`。
/// 只看结构不看内容，不依赖任何外部正则库。
pub fn redact_text(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        // Windows 盘符：C:\ 或 C:/
        let drive = c.is_ascii_alphabetic()
            && i + 2 < chars.len()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '\\' || chars[i + 2] == '/');
        // UNC：\\server\share 或 //server/share
        let unc = (c == '\\' && i + 1 < chars.len() && chars[i + 1] == '\\')
            || (c == '/' && i + 1 < chars.len() && chars[i + 1] == '/');
        // Unix 家目录：在词边界上的 /home/ 或 /Users/
        let rest: String = chars[i..].iter().take(8).collect();
        let home_boundary = i == 0 || !chars[i - 1].is_ascii_alphanumeric();
        let home = home_boundary && (rest.starts_with("/home/") || rest.starts_with("/Users/"));
        if drive || unc || home {
            i += 1;
            while i < chars.len() && !is_path_stop(chars[i]) {
                i += 1;
            }
            out.push_str("<path>");
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// 测试模式跳过单实例互斥：并行 E2E 需要同时跑多个隔离实例；
/// 生产保持官方插件行为不变。
pub fn single_instance_enabled(cfg: &TestConfig) -> bool {
    !cfg.enabled
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadyWindowAction {
    Focus,
    ShowInactive,
    KeepHidden,
}

/// 前端 ui_ready 时的窗口动作：生产维持 show()+set_focus()（启动白屏修复的既有行为），
/// 测试模式默认显示但不激活，显式 hidden 时始终不显示。
pub fn ready_action(cfg: &TestConfig) -> ReadyWindowAction {
    if !cfg.enabled {
        ReadyWindowAction::Focus
    } else if cfg.hidden {
        ReadyWindowAction::KeepHidden
    } else {
        ReadyWindowAction::ShowInactive
    }
}

/// 给页面的测试模式握手信息：永不包含 token。
pub fn info_for(cfg: &TestConfig) -> serde_json::Value {
    let features: Vec<&str> = if cfg.enabled {
        vec!["http-rpc", "no-focus", "mock-mpv"]
    } else {
        Vec::new()
    };
    serde_json::json!({
        "enabled": cfg.enabled,
        "protocol": PROTOCOL_VERSION,
        "features": features,
        "http": cfg.enabled && cfg.http,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn default_env_is_disabled() {
        let cfg = parse(|_| None);
        assert!(!cfg.enabled);
        assert!(cfg.invalid_reason.is_none());
        assert!(!cfg.http);
        assert!(cfg.mock.is_none());
        assert!(!cfg.mock_requested);
    }

    #[test]
    fn mode_without_token_is_disabled() {
        let cfg = parse(env(&[("BPLAYER_TEST_MODE", "1")]));
        assert!(!cfg.enabled);
        assert_eq!(cfg.invalid_reason, Some("E_TEST_TOKEN"));
    }

    #[test]
    fn bad_token_is_disabled() {
        let t31 = "a".repeat(31);
        for bad in ["short", t31.as_str(), "abc def abc def abc def abc def "] {
            let cfg = parse(env(&[
                ("BPLAYER_TEST_MODE", "1"),
                ("BPLAYER_TEST_TOKEN", bad),
            ]));
            assert!(!cfg.enabled, "token {bad:?} 不该启用");
            assert_eq!(cfg.invalid_reason, Some("E_TEST_TOKEN"));
        }
    }

    #[test]
    fn http_requires_absolute_discovery() {
        let cfg = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_HTTP", "1"),
        ]));
        assert!(!cfg.enabled);
        assert_eq!(cfg.invalid_reason, Some("E_TEST_DISCOVERY"));

        let cfg = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_HTTP", "1"),
            ("BPLAYER_TEST_DISCOVERY", "rel/discovery.json"),
        ]));
        assert!(!cfg.enabled);
        assert_eq!(cfg.invalid_reason, Some("E_TEST_DISCOVERY"));
    }

    #[test]
    fn valid_config_enables_all() {
        let dir = std::env::temp_dir().join(format!("bplayer-tm-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let node = dir.join("node.exe");
        let script = dir.join("mock-mpv.mjs");
        std::fs::write(&node, b"x").unwrap();
        std::fs::write(&script, b"x").unwrap();
        let discovery = dir.join("discovery.json");
        let cfg = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_HTTP", "1"),
            ("BPLAYER_TEST_DISCOVERY", discovery.to_str().unwrap()),
            ("BPLAYER_TEST_NODE", node.to_str().unwrap()),
            ("BPLAYER_TEST_MPV_MOCK", script.to_str().unwrap()),
        ]));
        assert!(cfg.enabled);
        assert!(cfg.http);
        assert_eq!(cfg.discovery.as_deref(), Some(discovery.as_path()));
        assert!(cfg.mock.is_some());
        assert!(cfg.mock_requested);
        assert!(cfg.mock_error.is_none());
        assert_eq!(cfg.token.as_deref(), Some(TOKEN));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_mock_keeps_mode_but_blocks_mpv() {
        let dir = std::env::temp_dir().join(format!("bplayer-tm-missing-{}", std::process::id()));
        let node = dir.join("no-node.exe");
        let script = dir.join("no-script.mjs");
        let cfg = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_NODE", node.to_str().unwrap()),
            ("BPLAYER_TEST_MPV_MOCK", script.to_str().unwrap()),
        ]));
        assert!(cfg.enabled);
        assert!(cfg.mock_requested);
        assert!(cfg.mock.is_none());
        assert_eq!(cfg.mock_error, Some("E_TEST_MOCK_MISSING"));
    }

    #[test]
    fn guard_only_blocks_when_enabled() {
        let off = parse(|_| None);
        assert!(guard_for(&off, "updater_check").is_ok());
        let on = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
        ]));
        let err = guard_for(&on, "updater_check").unwrap_err();
        assert!(err.starts_with("E_TEST_BLOCKED: updater_check"), "err={err}");
    }

    #[test]
    fn media_id_stable_opaque() {
        let a = media_id(r"C:\Users\Alice\秘密 视频.mkv");
        let b = media_id("c:/users/alice/秘密 视频.mkv");
        assert_eq!(a, b);
        assert_eq!(a.len(), 14, "m_ + 12 hex: {a}");
        assert!(a.starts_with("m_"));
        assert!(a[2..].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(!a.contains("Alice") && !a.contains("C:"));
        assert!(!a.contains("秘密"));
    }

    #[test]
    fn redact_hides_paths() {
        let out = redact_text("失败 C:\\Users\\Alice\\秘密 视频.mkv /home/alice/a.mkv");
        assert!(!out.contains("Alice"), "{out}");
        assert!(!out.contains("秘密"), "{out}");
        assert!(!out.contains("alice"), "{out}");
        assert!(out.contains("<path>"), "{out}");
    }

    #[test]
    fn ready_action_production_matches_legacy_show_and_focus() {
        let off = parse(|_| None);
        assert_eq!(ready_action(&off), ReadyWindowAction::Focus);
        assert!(single_instance_enabled(&off));
    }

    #[test]
    fn ready_action_test_mode_never_activates() {
        let on = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
        ]));
        assert_eq!(ready_action(&on), ReadyWindowAction::ShowInactive);
        let hidden = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_HIDDEN", "1"),
        ]));
        assert_eq!(ready_action(&hidden), ReadyWindowAction::KeepHidden);
    }

    #[test]
    fn single_instance_disabled_only_in_test_mode() {
        let off = parse(|_| None);
        assert!(single_instance_enabled(&off));
        let on = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
        ]));
        assert!(!single_instance_enabled(&on));
    }

    #[test]
    fn info_for_never_contains_token() {
        let on = parse(env(&[
            ("BPLAYER_TEST_MODE", "1"),
            ("BPLAYER_TEST_TOKEN", TOKEN),
            ("BPLAYER_TEST_HTTP", "1"),
            ("BPLAYER_TEST_DISCOVERY", "C:\\tmp\\bplayer-discovery.json"),
        ]));
        let v = info_for(&on);
        assert!(v.get("enabled").and_then(|x| x.as_bool()).unwrap() == true);
        assert_eq!(v.get("protocol").and_then(|x| x.as_u64()), Some(1));
        assert!(v.to_string().find(TOKEN).is_none(), "token 绝不能出现在 info");
        let feats = v.get("features").unwrap().as_array().unwrap();
        assert!(feats.iter().any(|f| f == "http-rpc"));

        let off = parse(|_| None);
        let v = info_for(&off);
        assert_eq!(
            v,
            serde_json::json!({"enabled":false,"protocol":1,"features":[],"http":false})
        );
    }
}
