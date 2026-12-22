#!/usr/bin/env node
// mock mpv 协议测试（T6）：直接按 mpv JSON IPC 协议与 tests/fixtures/mock-mpv.mjs 对话。

import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(HERE, 'fixtures', 'mock-mpv.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(label, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  if (!cond) failed++;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-mockmpv-'));
const video = path.join(tmp, '片 源.mkv');
const eofVideo = path.join(tmp, 'eof.mkv');
const sub = path.join(tmp, 'sub.srt');
fs.writeFileSync(video, '');
fs.writeFileSync(eofVideo, '');
fs.writeFileSync(eofVideo + '.mock.json', JSON.stringify({ duration: 0.4 }));
fs.writeFileSync(sub, '1\n00:00:00,000 --> 00:00:02,000\nhi\n');
const pidfile = path.join(tmp, 'mock.pid');
const pipeName = `bplayer-mock-test-${process.pid}-${Date.now()}`;
const pipePath = `\\\\.\\pipe\\${pipeName}`;

const child = spawn(process.execPath, [
  FIXTURE,
  '--wid=1',
  '--input-ipc-server=' + pipePath,
  '--no-config', '--idle=yes', '--keep-open=yes',
], {
  env: { ...process.env, BPLAYER_TEST_MOCK_PIDFILE: pidfile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d.toString(); });
let stdout = '';
child.stdout.on('data', (d) => { stdout += d.toString(); });
let exitInfo = null;
child.on('exit', (code, signal) => { exitInfo = { code, signal }; });

function connectPipe(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(pipePath);
      let done = false;
      sock.once('connect', () => { done = true; resolve(sock); });
      sock.once('error', () => {
        sock.destroy();
        if (done) return;
        if (Date.now() >= deadline) reject(new Error(`连接 mock 管道超时；stderr=${stderr}`));
        else setTimeout(tryOnce, 80);
      });
    };
    tryOnce();
  });
}

let sock = null;
let nextId = 1;
const pending = new Map();
const events = [];
let lineBuf = '';
function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg && typeof msg.request_id === 'number') {
    const p = pending.get(msg.request_id);
    if (p) { pending.delete(msg.request_id); p.resolve(msg); }
  } else if (msg && typeof msg.event === 'string') {
    events.push(msg);
  }
}
function send(command) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`等待回复超时: ${JSON.stringify(command)}`));
    }, 3000);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
    });
    sock.write(JSON.stringify({ command, request_id: id }) + '\n');
  });
}
function waitEvent(pred, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const idx = events.findIndex(pred);
      if (idx >= 0) { const [ev] = events.splice(idx, 1); return resolve(ev); }
      if (Date.now() >= deadline) return reject(new Error(`等待事件超时；已收事件=${JSON.stringify(events.map((e) => e.event + (e.name ? ':' + e.name : '')))}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}
const getProp = async (name) => (await send(['get_property', name])).data;
const setProp = async (name, value) => send(['set_property', name, value]);

async function main() {
  sock = await connectPipe();
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    lineBuf += chunk;
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      onLine(line);
    }
  });

  check('pidfile 写出且等于子进程 pid', fs.existsSync(pidfile) && Number(fs.readFileSync(pidfile, 'utf8').trim()) === child.pid,
    { pidfile: fs.existsSync(pidfile) ? fs.readFileSync(pidfile, 'utf8') : null, pid: child.pid });

  // observe
  for (const [id, name] of [[1, 'duration'], [2, 'track-list'], [3, 'sid'], [4, 'time-pos'], [5, 'eof-reached']]) {
    const r = await send(['observe_property', id, name]);
    check(`observe_property ${name} -> success`, r.error === 'success', r);
  }

  // unknown property
  let r = await send(['get_property', 'no-such-prop']);
  check('未知属性返回 property unavailable', r.error === 'property unavailable' && r.data === null, r);

  // loadfile
  events.length = 0;
  r = await send(['loadfile', video, 'replace']);
  check('loadfile 回复 success', r.error === 'success', r);
  await waitEvent((e) => e.event === 'file-loaded');
  check('loadfile 发出 file-loaded', true);
  check('duration 默认 60', (await getProp('duration')) === 60);
  const tracks = await getProp('track-list');
  check('内置 track-list 长度 3', Array.isArray(tracks) && tracks.length === 3, tracks);
  check('内置轨含 audio 1 与两条 sub', tracks.filter((t) => t.type === 'audio').length === 1 && tracks.filter((t) => t.type === 'sub').length === 2, tracks);

  // set_property sid -> property-change
  events.length = 0;
  r = await setProp('sid', 2);
  check('set_property sid 2 回复 success', r.error === 'success', r);
  const sidEv = await waitEvent((e) => e.event === 'property-change' && e.name === 'sid');
  check('sid 变更发出 property-change', sidEv.data === 2, sidEv);

  // seek
  r = await send(['seek', 30, 'absolute']);
  check('seek 回复 success', r.error === 'success', r);
  let t = await getProp('time-pos');
  check('seek 30 后 time-pos ≈ 30', Math.abs(t - 30) <= 1, t);

  // pause / resume
  await setProp('pause', true);
  await sleep(120);
  const t1 = await getProp('time-pos');
  await sleep(600);
  const t2 = await getProp('time-pos');
  check('pause=true 600ms 后 time-pos 不动', Math.abs(t2 - t1) < 0.02, { t1, t2 });
  await setProp('pause', false);
  const t3 = await getProp('time-pos');
  await sleep(700);
  const t4 = await getProp('time-pos');
  check('pause=false 600ms 后 time-pos 前进 ≥0.2', t4 - t3 >= 0.2, { t3, t4 });

  // sub-add
  events.length = 0;
  r = await send(['sub-add', sub, 'select']);
  check('sub-add 回复 success', r.error === 'success', r);
  const tracks2 = await getProp('track-list');
  check('sub-add 后 track-list 长度 4', Array.isArray(tracks2) && tracks2.length === 4, tracks2);
  const ext = tracks2[tracks2.length - 1];
  check('新字幕轨 external:true selected:true', ext && ext.external === true && ext.selected === true, ext);

  // eof fixture
  events.length = 0;
  r = await send(['loadfile', eofVideo, 'replace']);
  check('loadfile eof 夹具回复 success', r.error === 'success', r);
  await waitEvent((e) => e.event === 'file-loaded');
  const dur = await getProp('duration');
  check('eof.mkv.mock.json 覆盖 duration=0.4', Math.abs(dur - 0.4) < 1e-6, dur);
  const endEv = await waitEvent((e) => e.event === 'end-file' && e.reason === 'eof', 3000);
  check('eof 触发 end-file reason=eof', endEv.reason === 'eof', endEv);
  check('eof-reached=true', (await getProp('eof-reached')) === true);
  const endPos = await getProp('time-pos');
  check('eof 时 time-pos 到片尾', Math.abs(endPos - 0.4) < 0.05, endPos);

  // quit
  r = await send(['quit']);
  check('quit 回复 success', r.error === 'success', r);
  sock.end();
  const deadline = Date.now() + 1000;
  while (!exitInfo && Date.now() < deadline) await sleep(20);
  check('quit 后 1s 内退出且 code 0', exitInfo && exitInfo.code === 0, { exitInfo, stderr, stdout });

  if (sock) sock.destroy();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  console.log(failed ? `\n${failed} FAILED mock-mpv` : '\nPASS mock-mpv');
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error('mock-mpv 测试异常:', e && e.message ? e.message : e);
  if (stderr) console.error('child stderr:', stderr.slice(0, 800));
  try { if (sock) sock.destroy(); } catch (_) {}
  try { child.kill(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
