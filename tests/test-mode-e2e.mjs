#!/usr/bin/env node
// 测试口子端到端（T7）：启动隔离 debug exe + mock mpv，通过回环 HTTP 驱动真实流程。
// 运行前需 cargo build --manifest-path src-tauri/Cargo.toml 生成 debug exe。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestApp, ApiError } from './helpers/test-app.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(label, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  if (!cond) failed++;
}
async function expectApiError(fn, code, status) {
  try {
    await fn();
    return { ok: false, got: 'no error' };
  } catch (e) {
    const okCode = code === undefined || e.code === code;
    const okStatus = status === undefined || e.status === status;
    return { ok: okCode && okStatus, code: e.code, status: e.status, message: e.message };
  }
}
async function waitUntil(fn, timeoutMs = 6000, interval = 100, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
      last = v;
    } catch (e) {
      last = { err: e && e.message };
    }
    await sleep(interval);
  }
  throw new Error(`waitUntil 超时: ${label} last=${JSON.stringify(last)}`);
}

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-e2e-media-'));
const videoDir = path.join(fixtureRoot, '片 源目录');
const folderDir = path.join(fixtureRoot, '剧集');
const emptyDir = path.join(fixtureRoot, '空目录');
fs.mkdirSync(videoDir, { recursive: true });
fs.mkdirSync(folderDir, { recursive: true });
fs.mkdirSync(emptyDir, { recursive: true });
const videoPath = path.join(videoDir, '片 源.mkv');
fs.writeFileSync(videoPath, '');
fs.writeFileSync(path.join(videoDir, '片 源.xml'),
  '<?xml version="1.0" encoding="UTF-8"?><i>' +
  '<d p="0.5,1,25,16777215,1700000000,0,abc,1">第一条</d>' +
  '<d p="1.5,1,25,16777215,1700000000,0,abc,2">第二条</d>' +
  '<d p="2.5,1,25,16777215,1700000000,0,abc,3">第三条</d></i>');
fs.writeFileSync(path.join(folderDir, '第1集.mp4'), '');
fs.writeFileSync(path.join(folderDir, '第2集.mp4'), '');
fs.writeFileSync(path.join(folderDir, '第2集.xml'), '<i><d p="0.5,1,25,16777215,1,0,a,1">x</d></i>');
const notDir = path.join(fixtureRoot, 'not-a-dir.txt');
fs.writeFileSync(notDir, 'x');

async function withApp(opts, fn) {
  const app = await startTestApp(opts);
  try {
    return await fn(app);
  } finally {
    await app.cleanup();
  }
}

async function main() {
  // 1. 未授权 / 坏 Host
  await withApp({}, async (app) => {
    console.log('--- 1 unauthorized_401 ---');
    const noAuth = await app.raw('GET', '/v1/health', { skipAuth: true });
    check('无 token GET /v1/health -> 401 E_UNAUTHORIZED',
      noAuth.status === 401 && noAuth.json && noAuth.json.error && noAuth.json.error.code === 'E_UNAUTHORIZED', noAuth.json);
    const wrong = await app.raw('GET', '/v1/health', { headers: { Authorization: 'Bearer ' + '0'.repeat(64) } });
    check('错 token -> 401 E_UNAUTHORIZED', wrong.status === 401 && wrong.json.error.code === 'E_UNAUTHORIZED', wrong.json);
    const badHost = await app.raw('GET', '/v1/health', { headers: { Host: 'evil.example' } });
    check('Host: evil.example -> 403 E_BAD_HOST', badHost.status === 403 && badHost.json.error.code === 'E_BAD_HOST', badHost.json);
    check('401 响应不含 WWW-Authenticate 细节', !/www-authenticate/i.test(JSON.stringify(noAuth.headers)), noAuth.headers);
  });

  // 2. health / state
  await withApp({}, async (app) => {
    console.log('--- 2 health_ready ---');
    const h = await app.health();
    check('health protocol=1 testMode=true', h.protocol === 1 && h.testMode === true, h);
    check('health uiReady=true uiProtocol=1', h.uiReady === true && h.uiProtocol === 1, h);
    check('health mpv.mock=true & alive=true', h.mpv && h.mpv.mock === true && h.mpv.alive === true, h.mpv);
    check('health http.port 与 discovery 一致', h.http && h.http.port === app.port, { health: h.http, port: app.port });
    const hText = (await app.raw('GET', '/v1/health')).text;
    check('health 响应不含 token', !hText.includes(app.token));
    const st = await app.state();
    check('state protocol=1 且 pendingRpc=0', st.protocol === 1 && st.pendingRpc === 0, st);
    check('state window 有 visible/focused/foreground/fullscreen/hidden',
      st.window && ['visible', 'focused', 'foreground', 'fullscreen', 'hidden'].every((k) => typeof st.window[k] === 'boolean'), st.window);
    const blocked = st.policy && st.policy.blocked || [];
    const wanted = ['updater_check', 'updater_download', 'updater_install', 'updater_open_releases', 'set_autostart', 'reveal_path', 'pick_video', 'pick_folder'];
    check('state.policy.blocked 列出 8 个受门控命令', wanted.every((w) => blocked.includes(w)) && blocked.length === 8, blocked);
  });

  // 3. 打开 / 播放 / 暂停 / 跳转 / 继续 / 弹幕 / 停止
  await withApp({}, async (app) => {
    console.log('--- 3 open_play_pause_seek_stop ---');
    const missing = await expectApiError(() => app.rpc('openVideo', { path: path.join(videoDir, '不存在.mkv') }), 'E_MEDIA_NOT_FOUND', 200);
    check('openVideo 不存在文件 -> E_MEDIA_NOT_FOUND (HTTP 200)', missing.ok, missing);
    const opened = await app.rpc('openVideo', { path: videoPath });
    check('openVideo 返回不透明 mediaId', /^m_[0-9a-f]{12}$/.test(opened.mediaId), opened);
    check('openVideo phase 为 playing|paused', opened.phase === 'playing' || opened.phase === 'paused', opened);
    check('openVideo playlist index=0 count=1', opened.playlist && opened.playlist.index === 0 && opened.playlist.count === 1, opened.playlist);
    await waitUntil(async () => (await app.rpc('snapshot')).playback.time >= 0.3, 6000, 100, 'playback.time>=0.3');
    check('播放时间推进到 >=0.3', true);
    const paused = await app.rpc('player', { op: 'pause' });
    check('player pause -> {ok:true}', paused && paused.ok === true, paused);
    const snapPaused = await app.rpc('waitFor', { path: 'playback.paused', equals: true, timeoutMs: 3000 });
    check('waitFor playback.paused == true', snapPaused.playback.paused === true, snapPaused.playback);
    const tPaused1 = snapPaused.playback.time;
    await sleep(450);
    const snapPaused2 = await app.rpc('snapshot');
    check('暂停后 time 基本不动', Math.abs(snapPaused2.playback.time - tPaused1) < 0.3, { tPaused1, tPaused2: snapPaused2.playback.time });

    await app.rpc('player', { op: 'seek', value: 30 });
    const snapped = await waitUntil(async () => {
      const s = await app.rpc('snapshot');
      return s.playback.time >= 29.5 && s.playback.time <= 31.5 ? s : null;
    }, 6000, 100, 'seek 30');
    check('seek 30 后 playback.time 在 29.5-31.5', snapped.playback.time >= 29.5 && snapped.playback.time <= 31.5, snapped.playback.time);
    const tSeek = snapped.playback.time;
    const played = await app.rpc('player', { op: 'play' });
    check('player play -> {ok:true}', played && played.ok === true, played);
    const resumed = await app.rpc('waitFor', { path: 'playback.paused', equals: false, timeoutMs: 3000 });
    check('play 后 paused=false', resumed.playback.paused === false, resumed.playback);
    await waitUntil(async () => (await app.rpc('snapshot')).playback.time > tSeek + 0.1, 5000, 100, 'time 继续增长');
    check('play 后 time 继续增长', true);
    const dan = await app.rpc('waitFor', { path: 'media.hasDanmaku', equals: true, timeoutMs: 3000 });
    check('同名 xml 配对成功 hasDanmaku=true', dan.media.hasDanmaku === true && dan.media.danmakuCount >= 3, dan.media);
    const stopped = await app.rpc('stop');
    check('stop 后 phase=stopped', stopped.phase === 'stopped', stopped.phase);
    check('stop 后 media.id=null', stopped.media.id === null, stopped.media);
  });

  // 4. 打开文件夹 / 空目录 / 非目录
  await withApp({}, async (app) => {
    console.log('--- 4 open_folder_playlist ---');
    const opened = await app.rpc('openFolder', { dir: folderDir });
    check('openFolder 2 集 started=true playlistCount=2', opened.started === true && opened.playlistCount === 2 && /^m_[0-9a-f]{12}$/.test(opened.mediaId), opened);
    const snap = await app.rpc('snapshot');
    check('打开文件夹后 playlist.index=0 count=2', snap.playlist.index === 0 && snap.playlist.count === 2, snap.playlist);
    const empty = await app.rpc('openFolder', { dir: emptyDir });
    check('空目录 started=false playlistCount=0 mediaId=null',
      empty.started === false && empty.playlistCount === 0 && empty.mediaId === null, empty);
    const bad = await expectApiError(() => app.rpc('openFolder', { dir: notDir }), 'E_NOT_A_DIRECTORY', 200);
    check('openFolder 非目录 -> E_NOT_A_DIRECTORY', bad.ok, bad);
  });

  // 5. 按 data-testid 点击（不碰坐标）
  await withApp({}, async (app) => {
    console.log('--- 5 click_by_test_id ---');
    const c1 = await app.rpc('click', { testId: 'toolbar.settings' });
    check('click toolbar.settings -> clicked', c1.clicked === true, c1);
    const s1 = await app.rpc('snapshot');
    check('点击后 panels.settings=true', s1.panels.settings === true, s1.panels);
    await app.rpc('click', { testId: 'settings.close' });
    await waitUntil(async () => (await app.rpc('snapshot')).panels.settings === false, 2000, 50, 'settings closed');
    check('click settings.close -> panels.settings=false', true);
    await app.rpc('click', { testId: 'toolbar.playlist' });
    const s2 = await app.rpc('snapshot');
    check('click toolbar.playlist -> panels.playlist=true', s2.panels.playlist === true, s2.panels);
    await app.rpc('click', { testId: 'playlist.close' });
    const s3 = await app.rpc('snapshot');
    check('click playlist.close -> panels.playlist=false', s3.panels.playlist === false, s3.panels);
    const nope = await expectApiError(() => app.rpc('click', { testId: 'no.such.testid' }), 'E_NO_ELEMENT', 200);
    check('click 不存在 testId -> E_NO_ELEMENT', nope.ok, nope);
    const badArgs = await expectApiError(() => app.rpc('click', {}), 'E_BAD_ARGS', 200);
    check('click 缺 testId -> E_BAD_ARGS', badArgs.ok, badArgs);
  });

  // 6. 副作用门控：8 个命令全 E_TEST_BLOCKED，不写注册表
  await withApp({}, async (app) => {
    console.log('--- 6 guarded_commands_blocked ---');
    let regBefore = '';
    try {
      regBefore = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'Danmuku Video Player'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (e) { regBefore = 'MISSING'; }
    const asset = { name: 'Danmuku.Video.Player_2.0.1_x64-setup.exe', size: 1, sha256: '0'.repeat(64), url: 'https://example.invalid/x.exe' };
    const cases = [
      ['updater_check', {}],
      ['updater_download', { asset }],
      ['updater_install', {}],
      ['updater_open_releases', {}],
      ['set_autostart', { enable: true }],
      ['reveal_path', { path: videoDir }],
      ['pick_video', {}],
      ['pick_folder', {}],
    ];
    for (const [name, args] of cases) {
      const r = await expectApiError(() => app.rpc('invokeGuarded', { name, args }), 'E_TEST_BLOCKED', 200);
      check(`${name} -> E_TEST_BLOCKED`, r.ok, r);
    }
    const version = await app.rpc('invokeGuarded', { name: 'app_version', args: {} });
    check('app_version 返回 2.0.1', version === '2.0.1', version);
    const auto = await app.rpc('invokeGuarded', { name: 'get_autostart', args: {} });
    check('get_autostart 不拦（返回布尔）', typeof auto === 'boolean', auto);
    const denied = await expectApiError(() => app.rpc('invokeGuarded', { name: 'fs_stat', args: { path: videoPath } }), 'E_COMMAND_NOT_ALLOWED', 200);
    check('白名单外命令 -> E_COMMAND_NOT_ALLOWED', denied.ok, denied);
    let regAfter = '';
    try {
      regAfter = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'Danmuku Video Player'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (e) { regAfter = 'MISSING'; }
    check('HKCU Run 键未被改动', regAfter === regBefore, { before: regBefore.slice(0, 80), after: regAfter.slice(0, 80) });
  });

  // 7. waitFor 超时映射 504 E_TEST_TIMEOUT
  await withApp({}, async (app) => {
    console.log('--- 7 wait_for_timeout ---');
    await app.rpc('openVideo', { path: videoPath });
    await app.rpc('player', { op: 'play' });
    const started = Date.now();
    const r = await expectApiError(() => app.rpc('waitFor', { path: 'playback.paused', equals: true, timeoutMs: 300 }), 'E_TEST_TIMEOUT', 504);
    const elapsed = Date.now() - started;
    check('waitFor 超时 -> HTTP 504 E_TEST_TIMEOUT', r.ok, r);
    check('waitFor 超时耗时合理（>=250ms 且 <4s）', elapsed >= 250 && elapsed < 4000, elapsed);
    const bad = await expectApiError(() => app.rpc('waitFor', { path: 'Bad-Path', equals: 1, timeoutMs: 300 }), 'E_BAD_ARGS', 200);
    check('waitFor 非法 path -> E_BAD_ARGS', bad.ok, bad);
  });

  // 8. 响应脱敏：不出现路径 / 片名 / 用户名 / .mkv
  await withApp({}, async (app) => {
    console.log('--- 8 response_redaction ---');
    await app.rpc('openVideo', { path: videoPath });
    const healthText = (await app.raw('GET', '/v1/health')).text;
    const stateText = (await app.raw('GET', '/v1/state')).text;
    const snapText = (await app.raw('POST', '/v1/rpc', { body: JSON.stringify({ cmd: 'snapshot', args: {} }) })).text;
    let blockedText = '';
    try { await app.rpc('invokeGuarded', { name: 'reveal_path', args: { path: videoPath } }); } catch (e) { blockedText = JSON.stringify(e.body || e.message); }
    let missingErrText = '';
    try { await app.rpc('openVideo', { path: path.join(videoDir, ' 缺失 片 源.mkv') }); } catch (e) { missingErrText = JSON.stringify(e.body || e.message); }
    const joined = [healthText, stateText, snapText, blockedText, missingErrText].join('\n');
    const username = os.userInfo().username;
    check('响应不含 runDir', !joined.includes(app.runDir), '含 runDir');
    check('响应不含片名 片 源', !joined.includes('片 源'), '含 片 源');
    check('响应不含用户名', !joined.toLowerCase().includes(username.toLowerCase()), '含用户名');
    check('响应不含 C:\\Users', !/c:[\\/]+users/i.test(joined), '含 C:\\Users');
    check('响应不含 .mkv', !joined.includes('.mkv'), '含 .mkv');
    check('响应不含 token', !joined.includes(app.token), '含 token');
    check('snapshot 含 media.id 且为 m_ 开头', /"id":"m_[0-9a-f]{12}"/.test(snapText), snapText.slice(0, 200));
    const disc = fs.readFileSync(app.discoveryPath, 'utf8');
    check('discovery 文件不含 token', !disc.includes(app.token));
  });

  // 9. 协议 / 路由 / 体积错误
  await withApp({}, async (app) => {
    console.log('--- 9 protocol_errors ---');
    const badJson = await app.raw('POST', '/v1/rpc', { body: '{bad' });
    check('坏 JSON -> 400 E_BAD_REQUEST', badJson.status === 400 && badJson.json.error.code === 'E_BAD_REQUEST', badJson.json);
    const unknown = await app.raw('POST', '/v1/rpc', { body: JSON.stringify({ cmd: 'nope', args: {} }) });
    check('未知 cmd -> 404 E_UNKNOWN_COMMAND', unknown.status === 404 && unknown.json.error.code === 'E_UNKNOWN_COMMAND', { status: unknown.status, json: unknown.json });
    const wrongCt = await app.raw('POST', '/v1/rpc', { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ cmd: 'snapshot', args: {} }) });
    check('text/plain -> 415 E_UNSUPPORTED_MEDIA_TYPE', wrongCt.status === 415 && wrongCt.json.error.code === 'E_UNSUPPORTED_MEDIA_TYPE', wrongCt.json);
    const badHost = await app.raw('POST', '/v1/rpc', { headers: { Host: 'evil.example' }, body: '{}' });
    check('非回环 Host -> 403 E_BAD_HOST', badHost.status === 403 && badHost.json.error.code === 'E_BAD_HOST', badHost.json);
    const huge = await app.raw('POST', '/v1/rpc', { headers: { 'Content-Length': '65537' }, body: '', noAutoLength: true });
    check('Content-Length 65537 -> 413', huge.status === 413 && huge.json.error.code === 'E_PAYLOAD_TOO_LARGE', { status: huge.status, json: huge.json });
    const chunked = await app.raw('POST', '/v1/rpc', { headers: { 'Transfer-Encoding': 'chunked' }, body: '', noAutoLength: true, skipContentType: true });
    check('chunked -> 400', chunked.status === 400 && chunked.json.error.code === 'E_BAD_REQUEST', { status: chunked.status, json: chunked.json });
    const wrongMethod = await app.raw('GET', '/v1/rpc');
    check('GET /v1/rpc -> 405 E_METHOD_NOT_ALLOWED', wrongMethod.status === 405 && wrongMethod.json.error.code === 'E_METHOD_NOT_ALLOWED', wrongMethod.json);
    const unknownPath = await app.raw('GET', '/v1/nope');
    check('未知路由 -> 404 E_NOT_FOUND', unknownPath.status === 404 && unknownPath.json.error.code === 'E_NOT_FOUND', unknownPath.json);
  });

  // 10. 并行实例（测试模式旁路单实例互斥）
  {
    console.log('--- 10 parallel_instances ---');
    const app1 = await startTestApp({});
    const app2 = await startTestApp({});
    try {
      check('两个实例端口不同', app1.port !== app2.port, { p1: app1.port, p2: app2.port });
      check('两个实例 token 不同', app1.token !== app2.token);
      const h1 = await app1.health();
      const h2 = await app2.health();
      check('两个实例均 uiReady', h1.uiReady === true && h2.uiReady === true);
      const cross = await app2.raw('GET', '/v1/health', { token: app1.token });
      check('实例 1 的 token 打实例 2 -> 401', cross.status === 401, cross.status);
      const o1 = await app1.rpc('openVideo', { path: videoPath });
      const o2 = await app2.rpc('openVideo', { path: videoPath });
      check('两个实例各自 openVideo 成功', /^m_[0-9a-f]{12}$/.test(o1.mediaId) && /^m_[0-9a-f]{12}$/.test(o2.mediaId));
      const s1 = await app1.shutdown();
      const s2 = await app2.shutdown();
      check('并行实例各自优雅退出 code 0', s1.code === 0 && s2.code === 0, { s1, s2 });
    } finally {
      await app1.cleanup();
      await app2.cleanup();
    }
  }

  // 11. 优雅关停清理
  await withApp({}, async (app) => {
    console.log('--- 11 graceful_shutdown_cleanup ---');
    await app.rpc('openVideo', { path: videoPath });
    await waitUntil(() => app.mockPid() !== null, 3000, 50, 'pidfile');
    const mockPid = app.mockPid();
    check('mock pid 存活且已写 pidfile', mockPid > 0 && app.isAlive(mockPid), mockPid);
    const started = Date.now();
    const res = await app.raw('POST', '/v1/shutdown', { body: '{}' });
    check('POST /v1/shutdown -> 202 closing:true', res.status === 202 && res.json.ok === true && res.json.data.closing === true, { status: res.status, json: res.json });
    const exit = await app.waitExit(8000);
    const elapsed = Date.now() - started;
    check('子进程 <=8s 以 code 0 退出', exit.code === 0 && elapsed <= 8000, { exit, elapsed });
    check('discovery 已删除', !fs.existsSync(app.discoveryPath));
    const gone = await waitUntil(() => !app.isAlive(mockPid), 3000, 50, 'mock pid 退出');
    check('mock pid 不再存活', gone === true);
    const cleanupInfo = await app.cleanup();
    check('runDir 已清理', !fs.existsSync(app.runDir), cleanupInfo);
  });

  // 12. 强杀父进程：Job Object 连带回收 mock
  {
    console.log('--- 12 hard_kill_cleanup ---');
    const app = await startTestApp({});
    try {
      await app.rpc('openVideo', { path: videoPath });
      await waitUntil(() => app.mockPid() !== null, 3000, 50, 'pidfile');
      const mockPid = app.mockPid();
      check('强杀前 mock pid 存活', mockPid > 0 && app.isAlive(mockPid), mockPid);
      await app.killHard();
      await app.waitExit(3000);
      const gone = await waitUntil(() => !app.isAlive(mockPid), 3000, 50, 'mock pid 被 Job Object 回收');
      check('强杀父进程后 mock pid <=3s 消失', gone === true, mockPid);
      const info = await app.cleanup();
      check('强杀后 runDir 由 cleanup 删除', !fs.existsSync(app.runDir), info);
    } finally {
      await app.cleanup().catch(() => {});
    }
  }

  // 13. 连续三次启动/open/shutdown
  {
    console.log('--- 13 repeat_three_runs ---');
    let ok = true;
    const ports = [];
    for (let i = 0; i < 3; i++) {
      const app = await startTestApp({});
      try {
        ports.push(app.port);
        const o = await app.rpc('openVideo', { path: videoPath });
        if (!/^m_[0-9a-f]{12}$/.test(o.mediaId)) ok = false;
        const s = await app.shutdown();
        if (s.code !== 0) ok = false;
        if (fs.existsSync(app.discoveryPath)) ok = false;
      } finally {
        await app.cleanup();
      }
    }
    check('连续 3 次启动/open/shutdown 均成功（code 0、discovery 清理）', ok && ports.length === 3, ports);
  }

  console.log(failed ? `\n${failed} FAILED test-mode-e2e` : '\nPASS test-mode-e2e');
  try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch (e) {}
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('test-mode-e2e 异常:', e && e.stack ? e.stack : e);
  try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
