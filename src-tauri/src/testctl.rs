// 仅回环的测试控制面：std::net 手写精简 HTTP/1.1 + Bearer 认证 + discovery 原子写。
//
// 为什么不用 axum/hyper 一类框架：测试口子只服务于本机自动化，不希望为了它给生产二进制
// 引入新的网络运行时依赖；限制只接受单请求短连接、头部 ≤ 8 KB、正文 ≤ 64 KB、超时 15 s、
// 并发 ≤ 16，把攻击面压到最小。日志只记方法、路由模板、状态码，绝不记 token/请求体/路径。

use crate::testmode::{self, TestConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{
    AtomicBool, AtomicU16, AtomicU32, AtomicU64, AtomicUsize, Ordering,
};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const MAX_HEADER_BYTES: usize = 8192;
const MAX_BODY_BYTES: usize = 65536;
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONNS: usize = 16;

#[derive(Clone, Debug)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
    pub http_status: u16,
}

pub trait ControlBackend: Send + Sync {
    fn health(&self) -> Value;
    fn state(&self) -> Value;
    fn rpc(&self, cmd: &str, args: Value) -> Result<Value, RpcError>;
    fn request_shutdown(&self);
}

pub struct TestServer {
    port: u16,
    shutdown: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    discovery: Option<PathBuf>,
}

impl TestServer {
    pub fn port(&self) -> u16 {
        self.port
    }

    /// 幂等关停：置位、join 接受线程、删 discovery。重复调用/被 Drop 调用都安全。
    pub fn shutdown(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        if let Some(path) = self.discovery.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

/// 恒定时间比较：长度不同直接失败（长度本身不是秘密），同长逐字节异或累计。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn bearer_ok(headers: &HashMap<String, String>, token: &str) -> bool {
    let Some(value) = headers.get("authorization") else {
        return false;
    };
    // 只接受 "Bearer <token>"，大小写不敏感前缀。
    let Some((scheme, given)) = value.trim().split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    constant_time_eq(given.trim().as_bytes(), token.as_bytes())
}

fn host_ok(headers: &HashMap<String, String>, port: u16) -> bool {
    let Some(host) = headers.get("host") else {
        return false;
    };
    let h = host.trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}")
}

fn write_discovery(path: &PathBuf, port: u16) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = json!({
        "protocol": testmode::PROTOCOL_VERSION,
        "pid": std::process::id(),
        "port": port,
        "http": true,
    })
    .to_string();
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("discovery"),
        std::process::id()
    ));
    std::fs::write(&tmp, body.as_bytes()).map_err(|e| format!("写 discovery 临时文件失败：{e}"))?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写入 discovery 失败：{e}")
    })
}

pub fn start_server(
    token: String,
    cfg: &TestConfig,
    backend: Arc<dyn ControlBackend>,
) -> Result<TestServer, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("绑定回环端口失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取监听端口失败：{e}"))?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置监听非阻塞失败：{e}"))?;

    let discovery = cfg.discovery.clone();
    if let Some(path) = &discovery {
        write_discovery(path, port)?;
    }

    let shutdown = Arc::new(AtomicBool::new(false));
    let active = Arc::new(AtomicUsize::new(0));
    let flag = shutdown.clone();
    let token_arc = Arc::new(token);
    let join = std::thread::Builder::new()
        .name("testctl-accept".into())
        .spawn(move || {
            loop {
                if flag.load(Ordering::SeqCst) {
                    break;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        if active.load(Ordering::SeqCst) >= MAX_CONNS {
                            let mut s = stream;
                            let _ = s.set_write_timeout(Some(Duration::from_secs(1)));
                            let _ = respond(&mut s, 503, &err_body("E_BUSY", "控制面并发已满"));
                            eprintln!("[testctl] - busy -> 503");
                            continue;
                        }
                        active.fetch_add(1, Ordering::SeqCst);
                        let counter = active.clone();
                        let token_c = token_arc.clone();
                        let backend_c = backend.clone();
                        let spawned = std::thread::Builder::new()
                            .name("testctl-conn".into())
                            .spawn(move || {
                                let mut stream = stream;
                                handle_connection(&mut stream, &token_c, port, backend_c);
                                counter.fetch_sub(1, Ordering::SeqCst);
                            });
                        if spawned.is_err() {
                            active.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        })
        .map_err(|e| format!("启动控制面接受线程失败：{e}"))?;

    Ok(TestServer {
        port,
        shutdown,
        join: Some(join),
        discovery,
    })
}

fn err_body(code: &str, message: &str) -> Value {
    json!({"ok": false, "error": {"code": code, "message": message}})
}

fn ok_body(data: Value) -> Value {
    json!({"ok": true, "data": data})
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

fn respond(stream: &mut TcpStream, status: u16, body: &Value) -> bool {
    let text = body.to_string();
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
        status,
        reason_phrase(status),
        text.len()
    );
    let ok = stream.write_all(head.as_bytes()).is_ok() && stream.write_all(text.as_bytes()).is_ok();
    let _ = stream.flush();
    ok
}

/// 读请求头（到 \r\n\r\n 为止），返回 (head 字符串, 已读出的正文前缀)。
fn read_head(stream: &mut TcpStream) -> Result<Option<(String, Vec<u8>)>, ()> {
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
            let rest = buf[pos + 4..].to_vec();
            return Ok(Some((head, rest)));
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(());
        }
        match stream.read(&mut tmp) {
            Ok(0) => return Ok(None),
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => return Ok(None),
        }
    }
}

fn handle_connection(
    stream: &mut TcpStream,
    token: &str,
    port: u16,
    backend: Arc<dyn ControlBackend>,
) {
    // 监听套接字是非阻塞的，Windows 上 accept 出来的连接可能继承该模式；
    // worker 里必须显式切回阻塞 + 读超时，否则会立刻 WouldBlock 被当成空连接释放。
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_nodelay(true);

    let (head, rest) = match read_head(stream) {
        Ok(Some(v)) => v,
        Ok(None) => return,
        Err(()) => {
            let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "请求头过大或格式错误"));
            eprintln!("[testctl] - unknown -> 400");
            return;
        }
    };
    let mut lines = head.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let version = parts.next().unwrap_or("");
    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let known: Option<&'static str> = match path.as_str() {
        "/v1/health" => Some("/v1/health"),
        "/v1/state" => Some("/v1/state"),
        "/v1/rpc" => Some("/v1/rpc"),
        "/v1/shutdown" => Some("/v1/shutdown"),
        _ => None,
    };
    let route_log = |status: u16| {
        let template = known.unwrap_or("unknown");
        eprintln!("[testctl] {method} {template} -> {status}");
    };

    if version != "HTTP/1.1" || method.is_empty() || path.is_empty() {
        let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "只接受 HTTP/1.1 请求"));
        route_log(400);
        return;
    }
    if !host_ok(&headers, port) {
        let _ = respond(stream, 403, &err_body("E_BAD_HOST", "Host 必须是本机回环地址"));
        route_log(403);
        return;
    }
    if !bearer_ok(&headers, token) {
        // 不区分缺失/错误/格式，不返回 WWW-Authenticate 细节，避免给探测者信息。
        let _ = respond(stream, 401, &err_body("E_UNAUTHORIZED", "未授权"));
        route_log(401);
        return;
    }

    let is_post = method == "POST";
    if is_post {
        if let Some(te) = headers.get("transfer-encoding") {
            if te.to_ascii_lowercase().contains("chunked") {
                let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "不支持分块编码"));
                route_log(400);
                return;
            }
        }
        let ct_ok = headers
            .get("content-type")
            .map(|v| {
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
            .unwrap_or(false);
        if !ct_ok {
            let _ = respond(stream, 415, &err_body("E_UNSUPPORTED_MEDIA_TYPE", "需要 application/json"));
            route_log(415);
            return;
        }
    }
    let mut content_len = 0usize;
    if let Some(cl) = headers.get("content-length") {
        match cl.trim().parse::<usize>() {
            Ok(n) => content_len = n,
            Err(_) => {
                let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "Content-Length 无效"));
                route_log(400);
                return;
            }
        }
    } else if is_post {
        let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "缺少 Content-Length"));
        route_log(400);
        return;
    }
    if content_len > MAX_BODY_BYTES {
        let _ = respond(stream, 413, &err_body("E_PAYLOAD_TOO_LARGE", "请求体超过上限"));
        route_log(413);
        return;
    }
    let mut body = rest;
    if body.len() > content_len {
        body.truncate(content_len);
    }
    while body.len() < content_len {
        let mut tmp = [0u8; 4096];
        let want = (content_len - body.len()).min(tmp.len());
        match stream.read(&mut tmp[..want]) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    if body.len() != content_len {
        let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "请求体不完整"));
        route_log(400);
        return;
    }

    let Some(template) = known else {
        let _ = respond(stream, 404, &err_body("E_NOT_FOUND", "未知路由"));
        route_log(404);
        return;
    };
    let allowed = match template {
        "/v1/health" | "/v1/state" => method == "GET",
        "/v1/rpc" | "/v1/shutdown" => method == "POST",
        _ => false,
    };
    if !allowed {
        let _ = respond(stream, 405, &err_body("E_METHOD_NOT_ALLOWED", "方法不允许"));
        route_log(405);
        return;
    }

    match template {
        "/v1/health" => {
            let _ = respond(stream, 200, &ok_body(backend.health()));
            route_log(200);
        }
        "/v1/state" => {
            let _ = respond(stream, 200, &ok_body(backend.state()));
            route_log(200);
        }
        "/v1/rpc" => {
            let parsed: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "请求体不是合法 JSON"));
                    route_log(400);
                    return;
                }
            };
            let Some(cmd) = parsed.get("cmd").and_then(|c| c.as_str()).filter(|c| !c.is_empty()) else {
                let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "缺少 cmd"));
                route_log(400);
                return;
            };
            let args = parsed.get("args").cloned().unwrap_or_else(|| json!({}));
            if !args.is_object() {
                let _ = respond(stream, 400, &err_body("E_BAD_REQUEST", "args 必须是对象"));
                route_log(400);
                return;
            }
            match backend.rpc(cmd, args) {
                Ok(data) => {
                    let _ = respond(stream, 200, &ok_body(data));
                    route_log(200);
                }
                Err(e) => {
                    let status = if e.http_status == 0 { 200 } else { e.http_status };
                    let _ = respond(
                        stream,
                        status,
                        &err_body(e.code, &testmode::redact_text(&e.message)),
                    );
                    route_log(status);
                }
            }
        }
        "/v1/shutdown" => {
            let _ = respond(stream, 202, &ok_body(json!({"closing": true})));
            route_log(202);
            backend.request_shutdown();
        }
        _ => {}
    }
}

// ===========================================================================
// RPC bridge：HTTP worker -> Tauri event -> 页面 window.Bplayer.test -> test_rpc_result
// ===========================================================================

/// 页面回来的错误载荷（test_rpc_result 的参数）。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RpcErrorPayload {
    pub code: String,
    pub message: String,
}

const RPC_TIMEOUT: Duration = Duration::from_secs(12);

/// pending RPC 表：id 单调递增，waiters 只做 map 操作；shutdown 时持锁排空并统一回
/// E_SHUTDOWN，保证等待中的 HTTP worker 不会挂到 12 秒超时。
pub struct PendingRpc {
    next_id: AtomicU64,
    waiters: Mutex<HashMap<u64, SyncSender<Result<Value, RpcError>>>>,
    shutting_down: AtomicBool,
}

impl PendingRpc {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            waiters: Mutex::new(HashMap::new()),
            shutting_down: AtomicBool::new(false),
        }
    }

    fn lock_waiters(&self) -> std::sync::MutexGuard<'_, HashMap<u64, SyncSender<Result<Value, RpcError>>>> {
        self.waiters.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn register(&self) -> Result<(u64, Receiver<Result<Value, RpcError>>), RpcError> {
        let mut waiters = self.lock_waiters();
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(RpcError {
                code: "E_SHUTDOWN",
                message: "测试控制面正在关闭".into(),
                http_status: 503,
            });
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        waiters.insert(id, tx);
        Ok((id, rx))
    }

    pub fn complete(&self, id: u64, result: Result<Value, RpcError>) {
        let tx = self.lock_waiters().remove(&id);
        if let Some(tx) = tx {
            let _ = tx.try_send(result);
        }
    }

    pub fn cancel(&self, id: u64) {
        self.lock_waiters().remove(&id);
    }

    pub fn shutdown(&self) {
        let mut waiters = self.lock_waiters();
        self.shutting_down.store(true, Ordering::SeqCst);
        for (_, tx) in waiters.drain() {
            let _ = tx.try_send(Err(RpcError {
                code: "E_SHUTDOWN",
                message: "测试控制面正在关闭".into(),
                http_status: 503,
            }));
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub fn pending_count(&self) -> usize {
        self.lock_waiters().len()
    }
}

impl Default for PendingRpc {
    fn default() -> Self {
        Self::new()
    }
}

/// 不依赖 AppHandle 的 RPC 核心状态：单测直接构造，emit 用闭包注入。
pub struct RpcCore {
    pending: Arc<PendingRpc>,
    ui_ready: AtomicBool,
    ui_protocol: AtomicU32,
}

impl RpcCore {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(PendingRpc::new()),
            ui_ready: AtomicBool::new(false),
            ui_protocol: AtomicU32::new(0),
        }
    }

    pub fn pending(&self) -> Arc<PendingRpc> {
        self.pending.clone()
    }

    pub fn ui_ready(&self) -> bool {
        self.ui_ready.load(Ordering::SeqCst)
    }

    pub fn ui_protocol(&self) -> u32 {
        self.ui_protocol.load(Ordering::SeqCst)
    }

    /// 页面握手：协议号必须等于 1，否则拒绝（E_PROTOCOL），避免旧协议页面被当成就绪。
    pub fn set_ui_ready(&self, protocol: u32) -> Result<(), String> {
        if protocol != testmode::PROTOCOL_VERSION {
            return Err(format!("E_PROTOCOL: 不支持的测试协议版本 {protocol}"));
        }
        self.ui_protocol.store(protocol, Ordering::SeqCst);
        self.ui_ready.store(true, Ordering::SeqCst);
        Ok(())
    }

    pub fn call_with_emit(
        &self,
        cmd: &str,
        args: Value,
        emit: impl Fn(Value) -> Result<(), String>,
    ) -> Result<Value, RpcError> {
        self.call_with_emit_timeout(cmd, args, RPC_TIMEOUT, emit)
    }

    pub fn call_with_emit_timeout(
        &self,
        cmd: &str,
        args: Value,
        timeout: Duration,
        emit: impl Fn(Value) -> Result<(), String>,
    ) -> Result<Value, RpcError> {
        if self.pending.is_shutting_down() {
            return Err(RpcError {
                code: "E_SHUTDOWN",
                message: "测试控制面正在关闭".into(),
                http_status: 503,
            });
        }
        if !self.ui_ready() {
            return Err(RpcError {
                code: "E_UI_NOT_READY",
                message: "页面尚未就绪".into(),
                http_status: 409,
            });
        }
        let (id, rx) = self.pending.register()?;
        let payload = json!({"id": id, "cmd": cmd, "args": args});
        if emit(payload).is_err() {
            self.pending.cancel(id);
            return Err(RpcError {
                code: "E_UI_NOT_READY",
                message: "页面事件派发失败".into(),
                http_status: 409,
            });
        }
        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.cancel(id);
                Err(RpcError {
                    code: "E_RPC_TIMEOUT",
                    message: "页面响应超时".into(),
                    http_status: 504,
                })
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.pending.cancel(id);
                if self.pending.is_shutting_down() {
                    Err(RpcError {
                        code: "E_SHUTDOWN",
                        message: "测试控制面正在关闭".into(),
                        http_status: 503,
                    })
                } else {
                    Err(RpcError {
                        code: "E_UI_GONE",
                        message: "页面已不可用".into(),
                        http_status: 503,
                    })
                }
            }
        }
    }
}

impl Default for RpcCore {
    fn default() -> Self {
        Self::new()
    }
}

/// 只把 mpv 的 last_error 映射成稳定错误码，绝不把原文（可能含 exe 路径）带到 HTTP。
pub fn sanitize_mpv_error(last_error: Option<&str>) -> Option<&'static str> {
    match last_error {
        Some(s) if !s.trim().is_empty() => {
            if s.starts_with("E_TEST_MOCK_MISSING") {
                Some("E_TEST_MOCK_MISSING")
            } else {
                Some("E_MPV_INIT")
            }
        }
        _ => None,
    }
}

/// 页面返回的 E_* 错误码白名单到静态串；不认识的畸形码统一落 E_INTERNAL。
fn static_code(code: &str) -> Option<&'static str> {
    Some(match code {
        "E_TEST_TIMEOUT" => "E_TEST_TIMEOUT",
        "E_TEST_BLOCKED" => "E_TEST_BLOCKED",
        "E_TEST_ID_NOT_UNIQUE" => "E_TEST_ID_NOT_UNIQUE",
        "E_NO_ELEMENT" => "E_NO_ELEMENT",
        "E_MEDIA_NOT_FOUND" => "E_MEDIA_NOT_FOUND",
        "E_OPEN_FAILED" => "E_OPEN_FAILED",
        "E_NOT_A_DIRECTORY" => "E_NOT_A_DIRECTORY",
        "E_BAD_ARGS" => "E_BAD_ARGS",
        "E_MPV_UNAVAILABLE" => "E_MPV_UNAVAILABLE",
        "E_COMMAND_NOT_ALLOWED" => "E_COMMAND_NOT_ALLOWED",
        "E_UNKNOWN_COMMAND" => "E_UNKNOWN_COMMAND",
        "E_PROTOCOL" => "E_PROTOCOL",
        "E_UI_GONE" => "E_UI_GONE",
        "E_UI_NOT_READY" => "E_UI_NOT_READY",
        "E_SHUTDOWN" => "E_SHUTDOWN",
        "E_RPC_TIMEOUT" => "E_RPC_TIMEOUT",
        "E_TEST_MOCK_MISSING" => "E_TEST_MOCK_MISSING",
        "E_INTERNAL" => "E_INTERNAL",
        _ => return None,
    })
}

fn valid_error_code_shape(code: &str) -> bool {
    let b = code.as_bytes();
    b.len() >= 3
        && b[0] == b'E'
        && b[1] == b'_'
        && b[2..]
            .iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_')
}

fn error_http_status(code: &str) -> u16 {
    match code {
        "E_TEST_TIMEOUT" => 504,
        "E_SHUTDOWN" | "E_UI_GONE" => 503,
        "E_UNKNOWN_COMMAND" => 404,
        _ => 200,
    }
}

/// 测试运行时：被 Tauri manage 成 `Arc<TestRuntime>`，HTTP 开关关闭时也要存在，
/// 因为它承载页面握手状态与 pending 表（test_ui_ready / test_rpc_result 永远可调）。
#[derive(Default)]
pub struct TestRuntime {
    core: RpcCore,
    server: Mutex<Option<TestServer>>,
    port: AtomicU16,
}

impl TestRuntime {
    pub fn core(&self) -> &RpcCore {
        &self.core
    }

    pub fn set_server(&self, server: TestServer) {
        self.port.store(server.port(), Ordering::SeqCst);
        *self.server.lock().unwrap_or_else(|e| e.into_inner()) = Some(server);
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    /// 先排空 pending（E_SHUTDOWN）再停 server（删 discovery / join 接受线程）；幂等。
    pub fn stop(&self) {
        self.core.pending().shutdown();
        let server = self
            .server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(server) = server {
            server.shutdown();
        }
    }

    pub fn complete(&self, id: u64, ok: bool, data: Option<Value>, error: Option<RpcErrorPayload>) {
        let result = if ok {
            Ok(data.unwrap_or(Value::Null))
        } else {
            let (code, message) = match error {
                Some(p) if valid_error_code_shape(&p.code) => {
                    let code = static_code(&p.code).unwrap_or("E_INTERNAL");
                    let msg = testmode::redact_text(&p.message);
                    (code, if msg.trim().is_empty() { "页面返回错误".to_string() } else { msg })
                }
                Some(_) => ("E_INTERNAL", "页面返回了非法错误码".to_string()),
                None => ("E_INTERNAL", "页面返回错误但缺少错误信息".to_string()),
            };
            Err(RpcError {
                code,
                http_status: error_http_status(code),
                message,
            })
        };
        self.core.pending().complete(id, result);
    }
}

/// Tauri 侧的 ControlBackend：健康/状态从真实 MpvState + 窗口 API 取，RPC 走页面事件。
pub struct TauriControl {
    app: AppHandle,
    runtime: Arc<TestRuntime>,
}

impl TauriControl {
    pub fn new(app: AppHandle, runtime: Arc<TestRuntime>) -> Self {
        Self { app, runtime }
    }

    fn mpv_info(&self) -> (u64, bool, bool, Option<&'static str>) {
        let state = self.app.state::<crate::MpvState>();
        let (generation, alive, mock) = state.test_health();
        let raw = state.test_last_error();
        let last = crate::testctl::sanitize_mpv_error(raw.as_deref());
        (generation, alive, mock, last)
    }

    fn window_info(&self) -> Value {
        let cfg = testmode::config();
        match self.app.get_webview_window("main") {
            Some(win) => {
                let visible = win.is_visible().unwrap_or(false);
                let focused = win.is_focused().unwrap_or(false);
                let fullscreen = win.is_fullscreen().unwrap_or(false);
                let hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
                json!({
                    "visible": visible,
                    "focused": focused,
                    "foreground": foreground_matches(hwnd),
                    "fullscreen": fullscreen,
                    "hidden": cfg.hidden || !visible,
                })
            }
            None => json!({
                "visible": false,
                "focused": false,
                "foreground": foreground_matches(0),
                "fullscreen": false,
                "hidden": cfg.hidden || true,
            }),
        }
    }
}

#[cfg(windows)]
fn foreground_matches(hwnd: isize) -> Value {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    if hwnd == 0 {
        return json!(false);
    }
    let fg = unsafe { GetForegroundWindow() as isize };
    json!(fg == hwnd)
}

#[cfg(not(windows))]
fn foreground_matches(_hwnd: isize) -> Value {
    Value::Null
}

impl ControlBackend for TauriControl {
    fn health(&self) -> Value {
        let (generation, alive, mock, _last) = self.mpv_info();
        let core = self.runtime.core();
        json!({
            "protocol": testmode::PROTOCOL_VERSION,
            "appVersion": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "testMode": true,
            "http": { "port": self.runtime.port() },
            "uiReady": core.ui_ready(),
            "uiProtocol": core.ui_protocol(),
            "mpv": {
                "generation": generation,
                "alive": alive,
                "mock": mock,
            },
        })
    }

    fn state(&self) -> Value {
        let (generation, alive, _mock, last) = self.mpv_info();
        let core = self.runtime.core();
        json!({
            "protocol": testmode::PROTOCOL_VERSION,
            "pid": std::process::id(),
            "uiReady": core.ui_ready(),
            "uiProtocol": core.ui_protocol(),
            "pendingRpc": core.pending().pending_count(),
            "mpv": {
                "generation": generation,
                "alive": alive,
                "lastErrorCode": last,
            },
            "window": self.window_info(),
            "policy": {
                "blocked": [
                    "updater_check",
                    "updater_download",
                    "updater_install",
                    "updater_open_releases",
                    "set_autostart",
                    "reveal_path",
                    "pick_video",
                    "pick_folder",
                ],
            },
        })
    }

    fn rpc(&self, cmd: &str, args: Value) -> Result<Value, RpcError> {
        let app = &self.app;
        self.runtime
            .core()
            .call_with_emit(cmd, args, |payload| {
                app.emit("bplayer://test-rpc", payload)
                    .map_err(|e| e.to_string())
            })
    }

    fn request_shutdown(&self) {
        let rt = self.runtime.clone();
        let app = self.app.clone();
        // HTTP worker 还要把 202 写回客户端再返回；放到独立线程里先停控制面（删 discovery、排空 pending），
        // 给响应留一点写出时间再退出进程。
        let spawned = std::thread::Builder::new()
            .name("testctl-exit".into())
            .spawn(move || {
                rt.stop();
                std::thread::sleep(Duration::from_millis(100));
                app.exit(0);
            });
        if spawned.is_err() {
            self.runtime.stop();
            self.app.exit(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::sync::Arc;
    use std::time::Duration;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    struct FakeBackend;
    impl ControlBackend for FakeBackend {
        fn health(&self) -> serde_json::Value {
            json!({"protocol":1,"testMode":true})
        }
        fn state(&self) -> serde_json::Value {
            json!({"protocol":1,"pendingRpc":0})
        }
        fn rpc(&self, cmd: &str, args: serde_json::Value) -> Result<serde_json::Value, RpcError> {
            match cmd {
                "echo" => Ok(json!({"cmd":cmd,"args":args})),
                "timeout" => Err(RpcError {
                    code: "E_TEST_TIMEOUT",
                    message: "超时".into(),
                    http_status: 504,
                }),
                _ => Err(RpcError {
                    code: "E_UNKNOWN_COMMAND",
                    message: "未知命令".into(),
                    http_status: 404,
                }),
            }
        }
        fn request_shutdown(&self) {}
    }

    fn cfg_with(discovery: Option<std::path::PathBuf>) -> TestConfig {
        TestConfig {
            enabled: true,
            token: Some(TOKEN.into()),
            http: true,
            discovery,
            hidden: false,
            mock: None,
            mock_requested: false,
            mock_error: None,
            invalid_reason: None,
        }
    }

    fn start(discovery: Option<std::path::PathBuf>) -> TestServer {
        start_server(
            TOKEN.into(),
            &cfg_with(discovery),
            Arc::new(FakeBackend) as Arc<dyn ControlBackend>,
        )
        .expect("server should start")
    }

    fn raw_request(port: u16, raw: &str) -> (u16, String, serde_json::Value) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        s.flush().unwrap();
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        let (head, body) = buf.split_once("\r\n\r\n").unwrap_or((&buf, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let json = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
        (status, body.to_string(), json)
    }

    fn req(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> String {
        let mut h = format!("{method} {path} HTTP/1.1\r\n");
        h.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
        h.push_str(&format!("Authorization: Bearer {TOKEN}\r\n"));
        h.push_str("Connection: close\r\n");
        for (k, v) in headers {
            h.push_str(&format!("{k}: {v}\r\n"));
        }
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) && !body.is_empty() {
            h.push_str("Content-Type: application/json\r\n");
        }
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-length")) {
            h.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        h.push_str("\r\n");
        h.push_str(body);
        h
    }

    #[test]
    fn health_requires_token() {
        let srv = start(None);
        let port = srv.port();
        let (status, _, j) = raw_request(
            port,
            &format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
        );
        assert_eq!(status, 401);
        assert_eq!(j["error"]["code"], "E_UNAUTHORIZED");

        let wrong = req(port, "GET", "/v1/health", &[("Authorization", "Bearer wrongwrongwrongwrongwrongwrongwrong")], "");
        let (status, _, j) = raw_request(port, &wrong);
        assert_eq!(status, 401);
        assert_eq!(j["error"]["code"], "E_UNAUTHORIZED");

        let (status, body, j) = raw_request(port, &req(port, "GET", "/v1/health", &[], ""));
        assert_eq!(status, 200);
        assert_eq!(j["ok"], true);
        assert_eq!(j["data"]["protocol"], 1);
        assert!(!body.contains(TOKEN), "响应不能回显 token");
        srv.shutdown();
    }

    #[test]
    fn rejects_bad_host() {
        let srv = start(None);
        let port = srv.port();
        let raw = format!(
            "GET /v1/health HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer {TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, j) = raw_request(port, &raw);
        assert_eq!(status, 403);
        assert_eq!(j["error"]["code"], "E_BAD_HOST");

        let raw = req(port, "GET", "/v1/health", &[("Host", "127.0.0.1:1")], "");
        let (status, _, j) = raw_request(port, &raw);
        assert_eq!(status, 403, "端口不匹配也不能当回环放行");
        assert_eq!(j["error"]["code"], "E_BAD_HOST");

        let raw = req(port, "GET", "/v1/health", &[("Host", &format!("localhost:{port}"))], "");
        let (status, _, _) = raw_request(port, &raw);
        assert_eq!(status, 200, "localhost:<port> 也属于回环");
        srv.shutdown();
    }

    #[test]
    fn rejects_oversized_and_chunked() {
        let srv = start(None);
        let port = srv.port();
        let raw = format!(
            "POST /v1/rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 65537\r\nConnection: close\r\n\r\n"
        );
        let (status, _, j) = raw_request(port, &raw);
        assert_eq!(status, 413);
        assert_eq!(j["ok"], false);

        let raw = format!(
            "POST /v1/rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        );
        let (status, _, j) = raw_request(port, &raw);
        assert_eq!(status, 400);
        assert_eq!(j["ok"], false);
        srv.shutdown();
    }

    #[test]
    fn route_method_errors() {
        let srv = start(None);
        let port = srv.port();

        let (status, _, j) = raw_request(port, &req(port, "GET", "/v1/nope", &[], ""));
        assert_eq!(status, 404);
        assert_eq!(j["error"]["code"], "E_NOT_FOUND");

        let (status, _, j) = raw_request(port, &req(port, "GET", "/v1/rpc", &[], ""));
        assert_eq!(status, 405);
        assert_eq!(j["error"]["code"], "E_METHOD_NOT_ALLOWED");

        let (status, _, j) = raw_request(
            port,
            &req(port, "POST", "/v1/rpc", &[("Content-Type", "text/plain")], "{\"cmd\":\"echo\"}"),
        );
        assert_eq!(status, 415);
        assert_eq!(j["error"]["code"], "E_UNSUPPORTED_MEDIA_TYPE");

        let (status, _, j) = raw_request(port, &req(port, "POST", "/v1/rpc", &[], "{bad"));
        assert_eq!(status, 400);
        assert_eq!(j["error"]["code"], "E_BAD_REQUEST");

        let (status, _, j) = raw_request(port, &req(port, "POST", "/v1/rpc", &[], "{}"));
        assert_eq!(status, 400, "缺 cmd 也是坏请求");
        assert_eq!(j["error"]["code"], "E_BAD_REQUEST");

        let (status, _, _) = raw_request(port, &req(port, "GET", "/v1/shutdown", &[], ""));
        assert_eq!(status, 405);
        srv.shutdown();
    }

    #[test]
    fn rpc_result_and_error_mapping() {
        let srv = start(None);
        let port = srv.port();
        let (status, _, j) = raw_request(
            port,
            &req(port, "POST", "/v1/rpc", &[], "{\"cmd\":\"echo\",\"args\":{\"x\":1}}"),
        );
        assert_eq!(status, 200);
        assert_eq!(j, json!({"ok":true,"data":{"cmd":"echo","args":{"x":1}}}));

        let (status, _, j) = raw_request(
            port,
            &req(port, "POST", "/v1/rpc", &[], "{\"cmd\":\"timeout\",\"args\":{}}"),
        );
        assert_eq!(status, 504);
        assert_eq!(j["ok"], false);
        assert_eq!(j["error"]["code"], "E_TEST_TIMEOUT");

        let (status, _, j) = raw_request(
            port,
            &req(port, "POST", "/v1/rpc", &[], "{\"cmd\":\"nope\"}"),
        );
        assert_eq!(status, 404);
        assert_eq!(j["error"]["code"], "E_UNKNOWN_COMMAND");
        srv.shutdown();
    }

    #[test]
    fn discovery_written_and_removed() {
        let dir = std::env::temp_dir().join(format!("bplayer-ctl-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("discovery.json");
        let _ = std::fs::remove_file(&path);
        let srv = start(Some(path.clone()));
        let port = srv.port();
        assert!(port > 0);
        let text = std::fs::read_to_string(&path).expect("discovery 应已写出");
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        let obj = v.as_object().unwrap();
        let keys: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
        assert_eq!(keys.len(), 4, "只允许 protocol/pid/port/http: {keys:?}");
        assert_eq!(v["protocol"], 1);
        assert_eq!(v["pid"], std::process::id());
        assert_eq!(v["port"], port);
        assert_eq!(v["http"], true);
        assert!(!text.contains(TOKEN), "discovery 绝不能含 token");

        srv.shutdown();
        assert!(!path.exists(), "shutdown 后 discovery 必须删除");
        assert!(TcpStream::connect_timeout(
            &format!("127.0.0.1:{port}").parse().unwrap(),
            Duration::from_millis(300)
        )
        .is_err(), "shutdown 后端口不能再连上");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_connection_cap() {
        let srv = start(None);
        let port = srv.port();
        let mut held = Vec::new();
        for _ in 0..16 {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            // 只发半截请求头，让 16 个 worker 挂在读上占满并发额度。
            s.write_all(format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n").as_bytes())
                .unwrap();
            s.flush().unwrap();
            held.push(s);
        }
        std::thread::sleep(Duration::from_millis(200));
        let (status, _, j) = raw_request(port, &req(port, "GET", "/v1/health", &[], ""));
        assert_eq!(status, 503, "第 17 个连接应被拒: {j}");
        assert_eq!(j["error"]["code"], "E_BUSY");
        drop(held);
        std::thread::sleep(Duration::from_millis(150));
        let (status, _, _) = raw_request(port, &req(port, "GET", "/v1/health", &[], ""));
        assert_eq!(status, 200, "释放连接后应恢复服务");
        srv.shutdown();
    }

    // ---- PendingRpc / RpcCore（T3）----

    #[test]
    fn complete_delivers_to_waiter() {
        let p = PendingRpc::new();
        let (id, rx) = p.register().unwrap();
        assert_eq!(p.pending_count(), 1);
        p.complete(id, Ok(json!({"a":1})));
        let got = rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        assert_eq!(got, json!({"a":1}));
        assert_eq!(p.pending_count(), 0);
    }

    #[test]
    fn late_or_unknown_id_is_ignored() {
        let p = PendingRpc::new();
        p.complete(999, Ok(json!(1)));
        let (id, _rx) = p.register().unwrap();
        p.cancel(id);
        p.complete(id, Err(RpcError { code: "E_INTERNAL", message: "迟到".into(), http_status: 200 }));
        assert_eq!(p.pending_count(), 0);
    }

    #[test]
    fn cancel_removes_pending() {
        let p = PendingRpc::new();
        let (id, _rx) = p.register().unwrap();
        assert_eq!(p.pending_count(), 1);
        p.cancel(id);
        assert_eq!(p.pending_count(), 0);
    }

    #[test]
    fn shutdown_drains_with_E_SHUTDOWN() {
        let p = PendingRpc::new();
        let (_id1, rx1) = p.register().unwrap();
        let (_id2, rx2) = p.register().unwrap();
        p.shutdown();
        let e1 = rx1.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err();
        let e2 = rx2.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err();
        assert_eq!((e1.code, e1.http_status), ("E_SHUTDOWN", 503));
        assert_eq!((e2.code, e2.http_status), ("E_SHUTDOWN", 503));
        assert_eq!(p.pending_count(), 0);
        let e = p.register().unwrap_err();
        assert_eq!((e.code, e.http_status), ("E_SHUTDOWN", 503));
    }

    #[test]
    fn rpc_before_ui_ready_returns_409() {
        let core = RpcCore::new();
        let emitted = std::cell::Cell::new(0);
        let e = core
            .call_with_emit_timeout("snapshot", json!({}), Duration::from_millis(200), |_| {
                emitted.set(emitted.get() + 1);
                Ok(())
            })
            .unwrap_err();
        assert_eq!((e.code, e.http_status), ("E_UI_NOT_READY", 409));
        assert_eq!(emitted.get(), 0, "未就绪时不应向页面派发事件");

        core.set_ui_ready(1).unwrap();
        let bridge = core.pending();
        let out = core
            .call_with_emit_timeout("snapshot", json!({"k":1}), Duration::from_secs(1), move |payload| {
                let id = payload["id"].as_u64().unwrap();
                assert_eq!(payload["cmd"], "snapshot");
                bridge.complete(id, Ok(json!({"ready": true})));
                Ok(())
            })
            .unwrap();
        assert_eq!(out, json!({"ready": true}));
    }

    #[test]
    fn mpv_error_code_is_sanitized() {
        let code = sanitize_mpv_error(Some("无法启动 C:\\secret\\mpv.exe")).unwrap();
        assert_eq!(code, "E_MPV_INIT");
        assert!(!code.contains("secret"));
        assert_eq!(
            sanitize_mpv_error(Some("E_TEST_MOCK_MISSING: mock mpv 不可用")),
            Some("E_TEST_MOCK_MISSING")
        );
        assert_eq!(sanitize_mpv_error(None), None);
    }
}
