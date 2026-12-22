// 测试启动器 helper：隔离 runDir + 环境变量启动 debug exe（mock mpv），
// 等 discovery 与 uiReady，提供回环 HTTP 客户端、优雅关停/强杀/清理。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug',
  process.platform === 'win32' ? 'danmuku-video-player.exe' : 'danmuku-video-player');
const MOCK = path.join(ROOT, 'tests', 'fixtures', 'mock-mpv.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ApiError extends Error {
  constructor(code, message, status, body) {
    super(message || code);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export async function startTestApp(opts = {}) {
  if (!fs.existsSync(EXE)) {
    throw new Error(`缺少 debug exe：${EXE}（先运行 cargo build --manifest-path src-tauri/Cargo.toml）`);
  }
  const token = opts.token || crypto.randomBytes(32).toString('hex');
  const runDir = opts.runDir || fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-e2e-'));
  const webviewDir = path.join(runDir, 'webview2');
  fs.mkdirSync(webviewDir, { recursive: true });
  const discoveryPath = path.join(runDir, 'discovery.json');
  const pidfile = path.join(runDir, 'mock.pid');
  const cdpPort = opts.cdp ? await freePort() : 0;

  const username = os.userInfo().username || '';
  const redact = (s) => {
    let t = String(s == null ? '' : s);
    if (runDir) t = t.split(runDir).join('<run>');
    if (username) t = t.split(username).join('<user>');
    t = t.replace(/C:\\Users\\[^\\\s"']+/gi, 'C:\\Users\\<user>');
    return t;
  };

  const env = { ...process.env };
  for (const k of [
    'BPLAYER_TEST_MODE', 'BPLAYER_TEST_TOKEN', 'BPLAYER_TEST_HTTP', 'BPLAYER_TEST_DISCOVERY',
    'BPLAYER_TEST_HIDDEN', 'BPLAYER_TEST_NODE', 'BPLAYER_TEST_MPV_MOCK', 'BPLAYER_TEST_MOCK_PIDFILE',
    'BPLAYER_DISABLE_MPV', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS',
  ]) delete env[k];
  env.BPLAYER_TEST_MODE = '1';
  env.BPLAYER_TEST_TOKEN = token;
  env.BPLAYER_TEST_HTTP = '1';
  env.BPLAYER_TEST_DISCOVERY = discoveryPath;
  env.BPLAYER_TEST_NODE = process.execPath;
  env.BPLAYER_TEST_MPV_MOCK = MOCK;
  env.BPLAYER_TEST_MOCK_PIDFILE = pidfile;
  env.WEBVIEW2_USER_DATA_FOLDER = webviewDir;
  env.BPLAYER_NATIVE_DANMAKU = '0';
  if (opts.hidden) env.BPLAYER_TEST_HIDDEN = '1';
  if (opts.cdp) {
    env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS =
      `--remote-debugging-port=${cdpPort} --remote-allow-origins=http://127.0.0.1:${cdpPort}`;
  }
  if (opts.extraEnv) Object.assign(env, opts.extraEnv);

  let logBuf = '';
  let spawnError = null;
  let exitInfo = null;
  const child = spawn(EXE, [], {
    cwd: runDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const capture = (d) => {
    logBuf += d.toString();
    if (logBuf.length > 64000) logBuf = logBuf.slice(-64000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('error', (e) => { spawnError = e; });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal, at: Date.now() };
      resolve(exitInfo);
    });
  });
  const childClosed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));

  // 等 discovery
  let disc = null;
  const discDeadline = Date.now() + (opts.timeoutMs || 20000);
  while (Date.now() < discDeadline) {
    if (spawnError) throw new Error(`启动失败: ${spawnError.message}`);
    if (fs.existsSync(discoveryPath)) {
      try {
        const j = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
        if (j && typeof j.port === 'number' && j.port > 0) { disc = j; break; }
      } catch (e) { /* 文件还没写完 */ }
    }
    if (exitInfo && !fs.existsSync(discoveryPath)) {
      throw new Error(`进程提前退出 code=${exitInfo.code} signal=${exitInfo.signal}; stderr=${redact(logBuf.slice(-2000))}`);
    }
    await sleep(50);
  }
  if (!disc) {
    throw new Error(`E_NO_DISCOVERY: 等待 discovery 超时; exe=${EXE}; health/probe stderr=${redact(logBuf.slice(-2000))}`);
  }
  const port = disc.port;

  function raw(method, urlPath, options = {}) {
    return new Promise((resolve, reject) => {
      const custom = options.headers || {};
      const customLower = Object.keys(custom).map((k) => k.toLowerCase());
      let body = options.body;
      if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) body = JSON.stringify(body);
      let head = `${method} ${urlPath} HTTP/1.1\r\n`;
      if (!customLower.includes('host')) head += `Host: 127.0.0.1:${port}\r\n`;
      const tok = options.token !== undefined ? options.token : token;
      if (!options.skipAuth && !customLower.includes('authorization')) head += `Authorization: Bearer ${tok}\r\n`;
      if (!customLower.includes('connection')) head += 'Connection: close\r\n';
      const hasCL = customLower.includes('content-length');
      const hasTE = customLower.includes('transfer-encoding');
      if (body !== undefined && !hasCL && !hasTE && !options.noAutoLength) {
        head += `Content-Length: ${Buffer.byteLength(body)}\r\n`;
      }
      if (body !== undefined && !customLower.includes('content-type') && !options.skipContentType) {
        head += `Content-Type: ${options.contentType || 'application/json'}\r\n`;
      }
      for (const [k, v] of Object.entries(custom)) head += `${k}: ${v}\r\n`;
      head += '\r\n';

      const sock = net.connect({ host: '127.0.0.1', port });
      let chunks = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const sep = buf.indexOf('\r\n\r\n');
        const headText = (sep >= 0 ? buf.slice(0, sep) : buf).toString('latin1');
        const bodyBuf = sep >= 0 ? buf.slice(sep + 4) : Buffer.alloc(0);
        const lines = headText.split('\r\n');
        const m = /^HTTP\/1\.\d\s+(\d+)/.exec(lines[0] || '');
        const status = m ? Number(m[1]) : 0;
        const headers = {};
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        const text = bodyBuf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        resolve({ status, headers, text, json });
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        sock.destroy();
        reject(new Error(`HTTP 超时 ${method} ${urlPath}`));
      }, options.timeoutMs || 15000);
      sock.on('connect', () => {
        sock.write(head);
        if (body !== undefined) sock.write(body);
      });
      sock.on('data', (c) => chunks.push(c));
      sock.on('end', finish);
      sock.on('close', finish);
      sock.on('error', (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  async function rpc(cmd, args = {}) {
    const res = await raw('POST', '/v1/rpc', { body: JSON.stringify({ cmd, args: args || {} }) });
    if (res.status >= 200 && res.status < 300 && res.json && res.json.ok === true) return res.json.data;
    const code = res.json && res.json.error && res.json.error.code ? res.json.error.code : 'E_HTTP';
    const message = res.json && res.json.error && res.json.error.message ? res.json.error.message : `HTTP ${res.status}`;
    throw new ApiError(code, message, res.status, res.json || res.text);
  }
  async function health() {
    const res = await raw('GET', '/v1/health');
    if (res.status !== 200 || !res.json || res.json.ok !== true) {
      throw new ApiError(res.json && res.json.error ? res.json.error.code : 'E_HTTP', 'health failed', res.status, res.json);
    }
    return res.json.data;
  }
  async function state() {
    const res = await raw('GET', '/v1/state');
    if (res.status !== 200 || !res.json || res.json.ok !== true) {
      throw new ApiError(res.json && res.json.error ? res.json.error.code : 'E_HTTP', 'state failed', res.status, res.json);
    }
    return res.json.data;
  }

  function waitExit(ms = 8000) {
    if (exitInfo) return Promise.resolve(exitInfo);
    let timer;
    return Promise.race([
      exitPromise,
      new Promise((res) => { timer = setTimeout(() => res(null), ms); }),
    ]).finally(() => clearTimeout(timer));
  }
  async function killHard() {
    if (exitInfo) return exitInfo;
    try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    const info = await waitExit(3000);
    return info;
  }
  async function shutdown() {
    if (exitInfo) return exitInfo;
    let res = null;
    try { res = await raw('POST', '/v1/shutdown', { body: '{}', timeoutMs: 5000 }); } catch (e) { /* 可能已开始退出 */ }
    const info = await waitExit(8000);
    if (!info) {
      return { code: null, signal: null, timeout: true, status: res && res.status };
    }
    return info;
  }
  function mockPid() {
    try {
      const n = Number(fs.readFileSync(pidfile, 'utf8').trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch (e) { return null; }
  }
  function isAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
  }

  async function cleanup() {
    let exit = exitInfo;
    if (!exit) {
      try { exit = await shutdown(); } catch (e) { exit = null; }
      if (!exit || exit.timeout) {
        try { exit = await killHard(); } catch (e) { /* ignore */ }
      }
    }
    let pid = mockPid();
    let mockAlive = false;
    let forcedKill = false;
    if (pid) {
      const dl = Date.now() + 1500;
      while (Date.now() < dl && isAlive(pid)) await sleep(50);
      mockAlive = isAlive(pid);
      if (mockAlive) {
        // 兜底：测试自己拉起的 mock 不能留成孤儿
        try { process.kill(pid, 'SIGKILL'); forcedKill = true; } catch (e) { /* ignore */ }
        const dl2 = Date.now() + 1000;
        while (Date.now() < dl2 && isAlive(pid)) await sleep(50);
        mockAlive = isAlive(pid);
      }
    }
    // WebView2 子进程在宿主退出后还要一点时间释放 user-data 目录里的文件句柄：
    // 只删一次会在 Windows 上偶发 EBUSY/EPERM，这里短重试到 4 秒。
    const rmOnce = () => {
      try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (e) { /* 下一轮重试 */ }
    };
    rmOnce();
    const rmDeadline = Date.now() + 4000;
    while (fs.existsSync(runDir) && Date.now() < rmDeadline) {
      await sleep(150);
      rmOnce();
    }
    return { exit, mockPid: pid, mockAlive, forcedKill, runDirRemoved: !fs.existsSync(runDir) };
  }

  // 等 UI 握手 + mock mpv 自动初始化完成
  let lastHealth = null;
  const readyDeadline = Date.now() + (opts.timeoutMs || 20000);
  let ready = false;
  while (Date.now() < readyDeadline) {
    if (spawnError) throw new Error(`启动失败: ${spawnError.message}`);
    if (exitInfo) {
      throw new Error(`进程提前退出 code=${exitInfo.code} signal=${exitInfo.signal}; stderr=${redact(logBuf.slice(-2500))}`);
    }
    try {
      const res = await raw('GET', '/v1/health', { timeoutMs: 2000 });
      lastHealth = res.json;
      if (res.status === 200 && res.json && res.json.ok === true) {
        const d = res.json.data;
        if (d.uiReady === true && d.uiProtocol === 1 && d.mpv && d.mpv.alive === true && d.mpv.mock === true) {
          ready = true;
          break;
        }
      }
    } catch (e) { /* 还没起来 */ }
    await sleep(100);
  }
  if (!ready) {
    try { await killHard(); } catch (e) { /* ignore */ }
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    throw new Error(`E_UI_TIMEOUT: uiReady/mock mpv 未就绪; lastHealth=${JSON.stringify(lastHealth)}; stderr=${redact(logBuf.slice(-2500))}`);
  }

  return {
    pid: child.pid,
    port,
    token,
    runDir,
    discoveryPath,
    pidfile,
    exe: EXE,
    cdpPort,
    child,
    raw,
    rpc,
    health,
    state,
    shutdown,
    waitExit,
    killHard,
    mockPid,
    isAlive,
    cleanup,
    stderr: () => redact(logBuf),
    exitInfo: () => exitInfo,
    childClosed,
  };
}
