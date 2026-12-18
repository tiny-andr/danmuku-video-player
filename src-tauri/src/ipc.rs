// mpv JSON IPC 客户端（Windows 命名管道）—— 除 windows-sys（项目已有依赖）外零第三方 crate。
//
// 为什么自己写：
// - crates.io 上的 `mpvipc` 是 GPL-3.0（静态链进 MIT 主程序有许可证冲突），而且它的
//   Windows 分支用**只读** `File::open` 打开管道却还想往上写命令，实际发不出命令
//   （源码核对见 research/mpv-windows-facts.md §6.1）。`mpv-client` 的 Windows 支持未核实。
// - 需要的功能只有三样：发一行命令、等对应回复、把事件转给回调。
//
// 协议要点（mpv DOCS/man/ipc.rst）：
// - 命令一行一条、`\n` 结尾；**消息内部不能出现 `\n`**（`serde_json::to_string` 天然 minify）。
// - 回复带 `request_id`（客户端自选，mpv 原样回传）；事件带 `event` 字段。
// - **同一连接上事件与回复会交错到达**（本机实测：自己发的 `get_property pause` 回复之前
//   先插进一条别的客户端触发的 `property-change`），所以读线程必须按字段分发，
//   不能写成「一行 = 一条命令的回复」。`handle_line()` 就是这条分发规则，单测钉住。
// - 连接断开时 mpv 会注销这条连接上的订阅，所以事件订阅必须用长连接 ——
//   本模块只建一条连接，命令和事件共用。
//
// ── Windows 上必须用 PeekNamedPipe 轮询，不能开一个「阻塞读 + 另一线程写」 ──
// 本机实测（tmp/ipc-smoke 的 raw 探针，2026-11-19）：
//   1. 同一个管道句柄上「先写一行、再阻塞读一行」→ 正常收到回复；
//   2. 一个线程挂在 `BufReader::read_line` 上，另一个线程往同一管道 `write_all`
//      → **写永远阻塞**（不是慢，是死锁：32 字节的写也过不去）。
// 原因是 Windows 的同步（非 FILE_FLAG_OVERLAPPED）句柄在同一 file object 上会串行化
// I/O：挂起的阻塞 ReadFile 把 file object 占住，WriteFile 排队。`try_clone` 出来的
// 是个新句柄但**仍指向同一个 file object**，所以复制句柄也躲不开。
// 可选解法两条：a) 自己用 OVERLAPPED 事件写 overlapped I/O（代码多、易错）；
// b) 读线程只在 `PeekNamedPipe` 报「有数据」时才 ReadFile，其余时间 sleep 轮询 ——
// 没有挂起 I/O，写永远不会被挡住。这里选 b（2 ms 轮询，实测 CPU 可忽略）。
//
// 连接断开的可观测性（硬要求）：
// - 读线程发现 EOF / PeekNamedPipe 失败时把 `alive` 置 false，并清空 pending 表 ——
//   清表会让所有正在 `recv_timeout` 的调用立刻拿到 `Disconnected` 并返回 Err，
//   而不是各自傻等满 3 秒。
// - `request()` 入口先看 `alive`，断线后直接 Err，不再往已经关掉的管道里写。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// 单条命令等待回复的上限。mpv 本机 IPC 往返实测亚毫秒级，3 秒只可能是进程死了/卡死。
const REPLY_TIMEOUT: Duration = Duration::from_secs(3);

/// 等 mpv 把命名管道建出来的上限（mpv 启动到管道可连实测约 72 ms，留足冷启动余量）。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_RETRY: Duration = Duration::from_millis(50);

/// 读线程轮询间隔。PeekNamedPipe 是纯内核查询（微秒级），2 ms 对 4 Hz 状态推送和
/// 命令往返都远小于一帧；再长会让前端 setProperty 的往返开始可感。
const POLL_INTERVAL: Duration = Duration::from_millis(2);

/// 单行消息上限：防止对端（或损坏数据）一直不带换行把内存吃穿。
/// `track-list` 之类的数组也只有几 KB。
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// 事件回调：收到 mpv 的 `event` 消息时在**读线程**里调用。
/// 用 `Arc<dyn Fn>` 而不是泛型是为了让回调能在运行时替换（连接建立后才知道 AppHandle）。
pub type EventHandler = Arc<dyn Fn(Value) + Send + Sync>;

/// `\\.\pipe\<name>`。mpv 自己也会给缺前缀的路径补 `\\.\pipe\`，这里统一成绝对形式，
/// 免得命令行里出现两种写法难以排查。
pub fn pipe_path(pipe_name: &str) -> String {
    if pipe_name.starts_with(r"\\") {
        pipe_name.to_string()
    } else {
        format!(r"\\.\pipe\{pipe_name}")
    }
}

pub struct MpvIpc {
    /// 读线程与写命令共用的**同一个句柄**（Windows 上复制句柄解决不了串行化，见文件头）。
    file: Arc<File>,
    /// 整行写的串行锁：`write_all(line)` + `write_all("\n")` 中间不能被另一条命令插进来，
    /// 否则两条命令会拼成一行，mpv 直接当坏 JSON 丢掉（表现是"某条命令永远没回复"）。
    write_lock: Mutex<()>,
    /// 请求号 -> 回复投递通道。读线程收到带 `request_id` 的回复时从这里取 sender。
    pending: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>>,
    handler: Arc<Mutex<Option<EventHandler>>>,
    alive: Arc<AtomicBool>,
    next_id: AtomicI64,
    reader: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl MpvIpc {
    /// 连接 `\\.\pipe\<pipe_name>` 并起后台读线程。
    ///
    /// 会重试最多 5 秒：mpv 是先起进程、后建管道，`spawn` 紧接着 `connect` 时管道可能
    /// 还没出现（实测 72 ms 才有），一次尝试必失败。
    pub fn connect(pipe_name: &str) -> Result<Self, String> {
        let path = pipe_path(pipe_name);
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let file = loop {
            match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(f) => break f,
                Err(e) => {
                    if Instant::now() >= deadline {
                        return Err(format!("打开命名管道 {path} 失败：{e}"));
                    }
                    std::thread::sleep(CONNECT_RETRY);
                }
            }
        };
        let file = Arc::new(file);

        let alive = Arc::new(AtomicBool::new(true));
        let pending: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let handler: Arc<Mutex<Option<EventHandler>>> = Arc::new(Mutex::new(None));

        let reader_file = file.clone();
        let reader_alive = alive.clone();
        let reader_pending = pending.clone();
        let reader_handler = handler.clone();
        let join = std::thread::Builder::new()
            .name("mpv-ipc-reader".into())
            .spawn(move || {
                reader_loop(
                    reader_file,
                    reader_alive.clone(),
                    reader_pending.clone(),
                    reader_handler,
                );
                reader_alive.store(false, Ordering::Release);
                // 关键：清空 pending 让所有在等回复的 request() 立刻拿到 Disconnected
                // 并返回 Err。留着只会在 3 秒后各自超时，日志里看不出是断线。
                reader_pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
            })
            .map_err(|e| format!("启动 mpv IPC 读线程失败：{e}"))?;

        Ok(Self {
            file,
            write_lock: Mutex::new(()),
            pending,
            handler,
            alive,
            next_id: AtomicI64::new(0),
            reader: Mutex::new(Some(join)),
        })
    }

    /// 连接是否还活着（读线程还没读到 EOF）。上层用它把「断线」和「命令失败」区分开。
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    /// 装事件回调。mpv 的 `observe_property` 推来的 `property-change` 会走这里。
    pub fn set_event_handler(&self, cb: EventHandler) {
        *self.handler.lock().unwrap_or_else(|e| e.into_inner()) = Some(cb);
    }

    /// 发字符串参数的命令，返回回复里的 `data`（没有 data 时给 `null`）。
    pub fn command(&self, args: &[&str]) -> Result<Value, String> {
        let owned: Vec<Value> = args
            .iter()
            .map(|s| Value::String((*s).to_string()))
            .collect();
        self.command_args(&owned)
    }

    /// 发任意 JSON 参数的命令（数值/布尔参数用这个）。
    pub fn command_args(&self, args: &[Value]) -> Result<Value, String> {
        let reply = self.request_one(args)?;
        Ok(reply.get("data").cloned().unwrap_or(Value::Null))
    }

    /// 一次发多条命令，按相同顺序收各自结果。
    ///
    /// 状态轮询要读 13 个属性：逐条往返时每一条都要等一个读轮询周期，13 条能攒出几十
    /// 毫秒；攒成一批只等一次，250 ms 的推送节奏才不会被轮询延迟吃掉。
    pub fn command_batch(&self, commands: &[Vec<Value>]) -> Vec<Result<Value, String>> {
        if !self.is_alive() {
            return commands
                .iter()
                .map(|_| Err("mpv IPC 连接已断开".to_string()))
                .collect();
        }
        let deadline = Instant::now() + REPLY_TIMEOUT;
        let mut ids = Vec::with_capacity(commands.len());
        let mut receivers = Vec::with_capacity(commands.len());
        let mut lines = String::new();
        for args in commands {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
            let (tx, rx) = mpsc::channel::<Value>();
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id, tx);
            ids.push(id);
            receivers.push(rx);
            let line = match serde_json::to_string(&json!({ "command": args, "request_id": id })) {
                Ok(line) => line,
                Err(e) => {
                    self.pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&id);
                    return commands
                        .iter()
                        .map(|_| Err(format!("序列化 mpv 命令失败：{e}")))
                        .collect();
                }
            };
            lines.push_str(&line);
            lines.push('\n');
        }
        if let Err(e) = self.write_raw(lines.as_bytes()) {
            for id in &ids {
                self.pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
            }
            return commands
                .iter()
                .map(|_| Err(format!("写入 mpv IPC 失败（连接已断）：{e}")))
                .collect();
        }
        let mut out = Vec::with_capacity(ids.len());
        for (idx, id) in ids.iter().enumerate() {
            // 与 command_args 保持同一返回口径：成功给 data，失败给 Err。
            let result = self
                .take_reply(*id, &receivers[idx], deadline, commands[idx].as_slice())
                .and_then(|reply| {
                    if let Some(err) = reply_error(&reply) {
                        Err(format!(
                            "mpv 执行 {} 失败：{err}",
                            command_label(&commands[idx])
                        ))
                    } else {
                        Ok(reply.get("data").cloned().unwrap_or(Value::Null))
                    }
                });
            out.push(result);
        }
        out
    }

    /// `set_property <name> <value>`。
    pub fn set_property(&self, name: &str, value: Value) -> Result<(), String> {
        self.command_args(&[json!("set_property"), json!(name), value])
            .map(|_| ())
    }

    /// `get_property <name>`；属性当前不可用（mpv 回 `property unavailable`）也算 Err，
    /// 由调用方决定怎么兜底 —— 状态推送里统一兜成 null。
    pub fn get_property(&self, name: &str) -> Result<Value, String> {
        self.command_args(&[json!("get_property"), json!(name)])
    }

    /// `observe_property <id> <name>`：属性变化时读线程会把 `property-change` 事件交给回调。
    pub fn observe(&self, id: i64, name: &str) -> Result<(), String> {
        self.command_args(&[json!("observe_property"), json!(id), json!(name)])
            .map(|_| ())
    }

    /// 写原始字节（已含换行）。整段写入在一把锁里，保证不会和别的命令交错。
    fn write_raw(&self, bytes: &[u8]) -> Result<(), std::io::Error> {
        let _guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut handle: &File = &self.file;
        handle.write_all(bytes)?;
        handle.flush()
    }

    /// 发一条命令并等匹配 `request_id` 的回复；返回**完整回复对象**（含 error/data）。
    fn request_one(&self, args: &[Value]) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("mpv IPC 连接已断开".to_string());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel::<Value>();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);

        let line = serde_json::to_string(&json!({ "command": args, "request_id": id }))
            .map_err(|e| format!("序列化 mpv 命令失败：{e}"))?;
        let mut payload = line.into_bytes();
        payload.push(b'\n');
        if let Err(e) = self.write_raw(&payload) {
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            self.alive.store(false, Ordering::Release);
            return Err(format!("写入 mpv IPC 失败（连接已断）：{e}"));
        }

        let deadline = Instant::now() + REPLY_TIMEOUT;
        let reply = self.take_reply(id, &rx, deadline, args)?;
        if let Some(err) = reply_error(&reply) {
            return Err(format!("mpv 执行 {} 失败：{err}", command_label(args)));
        }
        Ok(reply)
    }

    /// 等一条回复；超时/断线时清表并返回 Err。`deadline` 由调用方给，批量时共享总预算。
    fn take_reply(
        &self,
        id: i64,
        rx: &mpsc::Receiver<Value>,
        deadline: Instant,
        args: &[Value],
    ) -> Result<Value, String> {
        let wait = deadline.saturating_duration_since(Instant::now());
        let got = rx.recv_timeout(wait);
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        match got {
            Ok(reply) => Ok(reply),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
                "mpv IPC 等待回复超时（{} 秒）：{}",
                REPLY_TIMEOUT.as_secs(),
                command_label(args)
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("mpv IPC 连接已断开（mpv 进程已退出）".to_string())
            }
        }
    }
}

impl Drop for MpvIpc {
    fn drop(&mut self) {
        // 不 join 读线程：轮询循环会在下一个 2 ms 周期看到 alive=false 自己退出，
        // 这里 join 只是把调用方（可能是 UI 线程）多卡一会儿。
        self.alive.store(false, Ordering::Release);
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(handle) = self.reader.lock().unwrap_or_else(|e| e.into_inner()).take() {
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

/// 读线程主体：循环「有数据就读、没数据睡 2 ms」。
fn reader_loop(
    file: Arc<File>,
    alive: Arc<AtomicBool>,
    pending: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>>,
    handler: Arc<Mutex<Option<EventHandler>>>,
) {
    let mut acc: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        if !alive.load(Ordering::Acquire) {
            return;
        }
        #[cfg(windows)]
        match peek_state(&file) {
            PeekState::Closed => return,
            PeekState::Empty => {
                std::thread::sleep(POLL_INTERVAL);
                continue;
            }
            PeekState::Data(available) => {
                let want = (available as usize).min(chunk.len());
                let read = read_available(&file, &mut chunk[..want]);
                match read {
                    Ok(0) | Err(_) => return,
                    Ok(n) => {
                        acc.extend_from_slice(&chunk[..n]);
                        if consume_lines(&mut acc, &pending, &handler).is_err() {
                            return;
                        }
                        // 可能还有剩，立刻再 peek 一次（不 sleep）
                        continue;
                    }
                }
            }
        }
        // 非 Windows（本项目实际只发 Windows 包，这里保留可编译的兜底）：
        // 阻塞读即可，Unix 上读/写不同方向不会互相阻塞。
        #[cfg(not(windows))]
        {
            let mut handle: &File = &file;
            match handle.read(&mut chunk) {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    acc.extend_from_slice(&chunk[..n]);
                    if consume_lines(&mut acc, &pending, &handler).is_err() {
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
enum PeekState {
    /// 有数据可读（字节数）。
    Data(u32),
    /// 连接还在但暂时没数据。
    Empty,
    /// 管道已关（mpv 退出 / 连接被断）。
    Closed,
}

/// 用 PeekNamedPipe 看「现在有没有数据」。**不能用阻塞 read 代替**：那会把同一个
/// file object 占住，主线程的 write 会永远排队（见文件头的实测记录）。
#[cfg(windows)]
fn peek_state(file: &File) -> PeekState {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;
    let handle = file.as_raw_handle() as HANDLE;
    let mut available: u32 = 0;
    let ok = unsafe {
        PeekNamedPipe(
            handle,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        PeekState::Closed
    } else if available == 0 {
        PeekState::Empty
    } else {
        PeekState::Data(available)
    }
}

/// 读「已经确认有数据」的那部分。请求的字节数不超过 peek 报的可用字节数，所以不会阻塞。
#[cfg(windows)]
fn read_available(file: &File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut handle: &File = file;
    handle.read(buf)
}

/// 从累积缓冲里按 `\n` 切出完整行并分发。
///
/// 返回 Err 表示单行超过 `MAX_LINE_BYTES`（协议损坏），调用方应断开连接。
/// 半行留在 `acc` 里等下一次读取 —— mpv 的一条消息可能被拆成多次 WriteFile。
fn consume_lines(
    acc: &mut Vec<u8>,
    pending: &Mutex<HashMap<i64, mpsc::Sender<Value>>>,
    handler: &Mutex<Option<EventHandler>>,
) -> Result<(), ()> {
    while let Some(pos) = acc.iter().position(|b| *b == b'\n') {
        let mut line: Vec<u8> = acc.drain(..=pos).collect();
        line.pop(); // 去掉 '\n'
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        handle_line(trimmed, pending, handler);
    }
    if acc.len() > MAX_LINE_BYTES {
        eprintln!(
            "[mpv-ipc] 单行消息超过 {} 字节，按协议损坏断开",
            MAX_LINE_BYTES
        );
        return Err(());
    }
    Ok(())
}

/// 一行消息的分类结果。
enum Incoming {
    /// 命令回复：`{"request_id": <i64>, "error": ..., "data": ...}`
    Reply { request_id: i64, reply: Value },
    /// 事件：`{"event": "<name>", ...}`（原样交给回调，让上层自己取 name/data）
    Event(Value),
    /// 看不懂的行（坏 JSON / 没有 event 也没有 request_id）
    Ignore,
}

/// 纯函数：按 `event` / `request_id` 判定这一行是什么。
///
/// 判定顺序是固定的：**先 event 后 request_id**。mpv 的事件不带 request_id、回复不带
/// event，按字段存在性判就够了；顺序写死是为了让「两个字段都有」这种异常行有确定行为。
fn classify_line(line: &str) -> Incoming {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return Incoming::Ignore;
    };
    if v.get("event").is_some() {
        return Incoming::Event(v);
    }
    let Some(id) = v.get("request_id").and_then(Value::as_i64) else {
        return Incoming::Ignore;
    };
    Incoming::Reply {
        request_id: id,
        reply: v,
    }
}

/// 处理一行：回复按 request_id 投递，事件交给回调。读线程与单测共用这一条路径。
///
/// 注意这里**不在投递后立刻删表**：留给 `request_one()`/`take_reply()` 在拿到（或超时）
/// 后自己删。反过来（读线程删、发送方再删）会有一个窗口：发送方超时删表时读线程刚好
/// 取走 sender 还没 send，导致回复丢失。发送用 unbounded channel，持锁 send 不会阻塞。
fn handle_line(
    line: &str,
    pending: &Mutex<HashMap<i64, mpsc::Sender<Value>>>,
    handler: &Mutex<Option<EventHandler>>,
) {
    match classify_line(line) {
        Incoming::Ignore => {}
        Incoming::Reply { request_id, reply } => {
            let guard = pending.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = guard.get(&request_id) {
                let _ = tx.send(reply);
            }
        }
        Incoming::Event(event) => {
            let cb = handler.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(cb) = cb {
                cb(event);
            }
        }
    }
}

/// 回复里的 `error` 字段：`None` 表示成功。mpv 成功时是 `"success"`，某些版本省略该字段。
fn reply_error(reply: &Value) -> Option<String> {
    match reply.get("error").and_then(Value::as_str) {
        None | Some("success") => None,
        Some(e) => Some(e.to_string()),
    }
}

fn command_label(args: &[Value]) -> String {
    args.first()
        .and_then(Value::as_str)
        .unwrap_or("?")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pending() -> Mutex<HashMap<i64, mpsc::Sender<Value>>> {
        Mutex::new(HashMap::new())
    }

    fn subscribe(p: &Mutex<HashMap<i64, mpsc::Sender<Value>>>, id: i64) -> mpsc::Receiver<Value> {
        let (tx, rx) = mpsc::channel();
        p.lock().unwrap().insert(id, tx);
        rx
    }

    /// 回复 / 事件 / 垃圾行必须分开：事件不能被当成回复投递，否则命令会永远等不到回复。
    #[test]
    fn classify_line_separates_reply_event_and_junk() {
        match classify_line(r#"{"event":"property-change","id":1,"name":"volume","data":52.0}"#) {
            Incoming::Event(v) => assert_eq!(v["name"], "volume"),
            _ => panic!("property-change 必须判成事件"),
        }
        match classify_line(r#"{"request_id":7,"error":"success","data":true}"#) {
            Incoming::Reply { request_id, reply } => {
                assert_eq!(request_id, 7);
                assert_eq!(reply["data"], json!(true));
            }
            _ => panic!("带 request_id 的必须是回复"),
        }
        assert!(matches!(classify_line("not json"), Incoming::Ignore));
        assert!(matches!(classify_line(r#"{"data":1}"#), Incoming::Ignore));
        // request_id 非整数（mpv 未来会拒绝）当成垃圾行，不要 panic
        assert!(matches!(
            classify_line(r#"{"request_id":1.5}"#),
            Incoming::Ignore
        ));
        assert!(matches!(classify_line(""), Incoming::Ignore));
    }

    /// 核心回归 1：分片到达时，半行必须留住，不能把不完整的 JSON 当消息处理。
    /// mpv 一条消息可能被拆成多次 WriteFile，也可能一次 WriteFile 带多条消息。
    #[test]
    fn consume_lines_keeps_partial_tail_and_splits_multiple_lines() {
        let pending = pending();
        let rx = subscribe(&pending, 3);
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let handler: Mutex<Option<EventHandler>> = Mutex::new(Some(Arc::new(move |ev: Value| {
            sink.lock().unwrap().push(ev);
        })));
        let mut acc: Vec<u8> = Vec::new();

        // 第一条：半行，不能有反应
        acc.extend_from_slice(br#"{"event":"property-change","id":1,"na"#);
        let partial_len = acc.len();
        consume_lines(&mut acc, &pending, &handler).unwrap();
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(acc.len(), partial_len, "半行必须原样留在缓冲里");

        // 补齐第一行 + 第二行（回复）+ 第三行带 \r\n
        acc.extend_from_slice(
            b"me\":\"pause\",\"data\":true}\n{\"request_id\":3,\"error\":\"success\",\"data\":1}\n",
        );
        consume_lines(&mut acc, &pending, &handler).unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(200)).unwrap()["data"],
            json!(1)
        );
        let got = events.lock().unwrap().clone();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["name"], json!("pause"));
        assert!(acc.is_empty(), "整行消费完缓冲应为空");

        // CRLF：mpv 在 Windows 上也可能发 \r\n，不能把 \r 留在 JSON 里
        acc.extend_from_slice(b"{\"event\":\"shutdown\"}\r\n");
        consume_lines(&mut acc, &pending, &handler).unwrap();
        assert_eq!(events.lock().unwrap().len(), 2);
        assert_eq!(events.lock().unwrap()[1]["event"], json!("shutdown"));
        assert!(acc.is_empty());
    }

    /// 核心回归 2：**事件与回复交错、回复还乱序**时，每行都要落到正确的去处。
    ///
    /// 真机实测的顺序是「别的客户端的 property-change → 自己命令的回复」，
    /// 这里再加一层乱序（id 2 的回复先于 id 1），确保实现没有依赖任何到达顺序。
    #[test]
    fn handle_line_routes_interleaved_events_and_out_of_order_replies() {
        let pending = pending();
        let rx1 = subscribe(&pending, 1);
        let rx2 = subscribe(&pending, 2);

        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let handler_slot: Mutex<Option<EventHandler>> =
            Mutex::new(Some(Arc::new(move |ev: Value| {
                sink.lock().unwrap().push(ev);
            })));

        // 交给读线程的原始行：事件、回复 2、事件、回复 1，再来一条无关事件
        for line in [
            r#"{"event":"property-change","id":3,"name":"pause","data":false}"#,
            r#"{"request_id":2,"error":"success","data":"second"}"#,
            r#"{"event":"property-change","id":2,"name":"duration","data":1234.5}"#,
            r#"{"request_id":1,"error":"success","data":"first"}"#,
            r#"{"event":"end-file","reason":"eof"}"#,
        ] {
            handle_line(line, &pending, &handler_slot);
        }

        assert_eq!(
            rx1.recv_timeout(Duration::from_millis(200)).unwrap()["data"],
            json!("first")
        );
        assert_eq!(
            rx2.recv_timeout(Duration::from_millis(200)).unwrap()["data"],
            json!("second")
        );
        // 两个回复都到了，且不会互相串台（rx1 里只应有一条）
        assert!(rx1.try_recv().is_err(), "id=1 只该收到一条回复");
        // handle_line 只投递不删表：清表是 request 侧在拿到回复/超时后自己做的，
        // 读线程若也删，会出现「发送方超时删表时读线程已取走 sender 还没 send」的丢回复窗口。
        assert_eq!(
            pending.lock().unwrap().len(),
            2,
            "投递后表项仍由 request 侧负责清理"
        );

        let names: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e["event"].as_str().unwrap_or("").to_string())
            .collect();
        assert_eq!(names, vec!["property-change", "property-change", "end-file"]);
        assert_eq!(events.lock().unwrap()[1]["name"], json!("duration"));
    }

    /// 不认识的 request_id 不能 panic、不能误投给别人；没有回调时事件被安静丢弃。
    #[test]
    fn handle_line_ignores_unknown_ids_and_events_without_handler() {
        let pending = pending();
        let rx = subscribe(&pending, 5);
        let handler: Mutex<Option<EventHandler>> = Mutex::new(None);

        handle_line(
            r#"{"request_id":99,"error":"success","data":1}"#,
            &pending,
            &handler,
        );
        handle_line(r#"{"event":"property-change","id":1}"#, &pending, &handler);
        handle_line("{broken", &pending, &handler);

        assert!(rx.try_recv().is_err(), "id=5 不该收到别人的回复");
        assert!(
            pending.lock().unwrap().contains_key(&5),
            "没被消费的 sender 必须留在表里"
        );
    }

    /// 管道路径两种写法等价；写死这个是为了日志里能对上 mpv 的 `--input-ipc-server`。
    #[test]
    fn pipe_path_accepts_bare_name_and_full_path() {
        assert_eq!(pipe_path("bplayer-mpv-1-1"), r"\\.\pipe\bplayer-mpv-1-1");
        assert_eq!(pipe_path(r"\\.\pipe\x"), r"\\.\pipe\x");
    }
}
