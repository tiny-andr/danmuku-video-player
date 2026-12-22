#!/usr/bin/env node
// 协议级 mock mpv（仅测试模式）：用 Node 命名管道实现 mpv JSON IPC 的最小子集。
// 不读媒体内容、不渲染、不初始化 DComp；只维护可观测状态机，让 Rust/前端走真实 IPC 链路。
//
// 支持：get_property / set_property / observe_property / loadfile / seek /
//       sub-add / audio-add / stop / quit；属性：time-pos/duration/pause/eof-reached/
//       speed/volume/mute/track-list/aid/sid/vid/width/height/hwdec-current 等。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PIPE_PREFIX = '--input-ipc-server=';
let pipePath = '';
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith(PIPE_PREFIX)) pipePath = arg.slice(PIPE_PREFIX.length);
}
if (!pipePath) {
  process.stderr.write('[mock-mpv] missing --input-ipc-server\n');
  process.exit(2);
}

const pidfile = process.env.BPLAYER_TEST_MOCK_PIDFILE;
if (pidfile) {
  try { fs.writeFileSync(pidfile, String(process.pid)); } catch (e) { /* 测试辅助文件写失败不致命 */ }
}

function initialTracks() {
  return [
    { id: 1, type: 'audio', codec: 'aac', lang: 'jpn', title: 'Japanese', 'demux-channel-count': 2, default: true, selected: true, external: false },
    { id: 2, type: 'sub', codec: 'subrip', lang: 'chi', title: 'Chinese', default: true, selected: true, external: false },
    { id: 3, type: 'sub', codec: 'hdmv_pgs_subtitle', lang: 'eng', title: 'English', default: false, selected: false, external: false },
  ];
}

const props = {
  duration: 60,
  width: 1920,
  height: 1080,
  'time-pos': 0,
  pause: false,
  'eof-reached': false,
  speed: 1,
  volume: 100,
  mute: false,
  'track-list': initialTracks(),
  aid: 1,
  sid: 2,
  vid: 1,
  'hwdec-current': null,
  'sub-delay': 0,
  'sub-scale': 1,
  'sub-visibility': true,
  'sub-color': '#FFFFFF',
  'sub-border-size': 0,
  'sub-pos': 95,
  'panscan': 0,
  'video-aspect-override': 'no',
  'video-rotate': 0,
};
let loaded = false;

const sockets = new Set();
const observers = new Map(); // observe id -> property name

function sendLine(sock, obj) {
  try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) { /* 连接已断 */ }
}
function broadcast(obj) {
  const line = JSON.stringify(obj) + '\n';
  for (const s of sockets) {
    try { s.write(line); } catch (e) { /* 忽略断开的连接 */ }
  }
}
function copy(v) {
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}
function emitProperty(name, data) {
  for (const [id, oname] of observers) {
    if (oname === name) broadcast({ event: 'property-change', id, name, data: copy(data) });
  }
}
function emitObservedSnapshot() {
  for (const [id, name] of observers) {
    if (Object.prototype.hasOwnProperty.call(props, name)) {
      broadcast({ event: 'property-change', id, name, data: copy(props[name]) });
    }
  }
}

function durationFor(file) {
  try {
    const metaPath = file + '.mock.json';
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.duration === 'number' && isFinite(meta.duration) && meta.duration > 0) {
        return meta.duration;
      }
    }
  } catch (e) { /* 损坏的 mock 元数据回退默认时长 */ }
  return 60;
}

function selectTrackType(type, id) {
  const want = (id === null || id === undefined || id === 'no' || id === 'none') ? null : Number(id);
  const list = props['track-list'];
  for (const t of list) {
    if (t.type === type) t.selected = (want !== null && t.id === want);
  }
  return (want !== null && Number.isFinite(want)) ? want : null;
}

function nextTrackId() {
  let max = 0;
  for (const t of props['track-list']) if (typeof t.id === 'number' && t.id > max) max = t.id;
  return max + 1;
}

function handleCommand(msg, sock) {
  const id = msg.request_id;
  const cmd = Array.isArray(msg.command) ? msg.command : [];
  const name = String(cmd[0] || '');
  const reply = (error, data) => {
    const out = { request_id: id, error };
    if (data !== undefined) out.data = data;
    sendLine(sock, out);
  };

  switch (name) {
    case 'get_property': {
      const prop = cmd[1];
      if (Object.prototype.hasOwnProperty.call(props, prop)) reply('success', copy(props[prop]));
      else reply('property unavailable', null);
      return;
    }
    case 'observe_property': {
      const obsId = Number(cmd[1]);
      const prop = String(cmd[2]);
      observers.set(obsId, prop);
      reply('success');
      if (Object.prototype.hasOwnProperty.call(props, prop)) {
        sendLine(sock, { event: 'property-change', id: obsId, name: prop, data: copy(props[prop]) });
      }
      return;
    }
    case 'set_property': {
      const prop = cmd[1];
      let value = cmd[2];
      if (prop === 'sid' || prop === 'aid') {
        const type = prop === 'sid' ? 'sub' : 'audio';
        const sel = selectTrackType(type, value);
        props[prop] = sel;
        reply('success');
        emitProperty(prop, sel);
        emitProperty('track-list', props['track-list']);
        return;
      }
      if (prop === 'pause') value = !!value;
      if (prop === 'mute') value = !!value;
      if (prop === 'time-pos') {
        const cur = Number(props['time-pos']) || 0;
        const delta = Number(value);
        props['time-pos'] = Number.isFinite(delta) ? Math.max(0, cur + delta) : cur;
      }
      props[prop] = value;
      reply('success');
      emitProperty(prop, value);
      return;
    }
    case 'loadfile': {
      const file = String(cmd[1] || '');
      const dur = durationFor(file);
      props.duration = dur;
      props.width = 1920;
      props.height = 1080;
      props['time-pos'] = 0;
      props.pause = false;
      props['eof-reached'] = false;
      props.speed = 1;
      props.volume = 100;
      props.mute = false;
      props['track-list'] = initialTracks();
      props.aid = 1;
      props.sid = 2;
      props.vid = 1;
      loaded = true;
      reply('success');
      broadcast({ event: 'start-file' });
      broadcast({ event: 'file-loaded' });
      emitObservedSnapshot();
      return;
    }
    case 'seek': {
      if (!loaded) { reply('no file loaded'); return; }
      let target = Number(cmd[1]);
      if (!Number.isFinite(target)) { reply('invalid parameter'); return; }
      const mode = cmd[2];
      if (mode === 'relative') target = (Number(props['time-pos']) || 0) + target;
      if (mode === 'relative-percent') target = (Number(props.duration) || 0) * target / 100;
      if (target < 0) target = 0;
      if (props.duration > 0 && target > props.duration) target = props.duration;
      props['time-pos'] = target;
      props['eof-reached'] = false;
      reply('success');
      emitProperty('time-pos', target);
      emitProperty('eof-reached', false);
      broadcast({ event: 'seek' });
      return;
    }
    case 'sub-add':
    case 'audio-add': {
      const file = String(cmd[1] || '');
      const flags = cmd.slice(2).map((x) => String(x));
      const select = flags.includes('select');
      const type = name === 'audio-add' ? 'audio' : 'sub';
      const ext = path.extname(file).toLowerCase();
      let codec = 'subrip';
      if (name === 'sub-add') {
        if (ext === '.ass' || ext === '.ssa') codec = 'ass';
        else if (ext === '.vtt') codec = 'webvtt';
      } else {
        codec = 'aac';
      }
      const newId = nextTrackId();
      if (select) {
        for (const t of props['track-list']) if (t.type === type) t.selected = false;
      }
      const track = {
        id: newId, type, codec, lang: '', title: path.basename(file),
        default: false, selected: select, external: true, 'external-filename': file,
      };
      props['track-list'].push(track);
      if (select) props[type === 'sub' ? 'sid' : 'aid'] = newId;
      reply('success');
      emitProperty('track-list', props['track-list']);
      if (select) emitProperty(type === 'sub' ? 'sid' : 'aid', newId);
      return;
    }
    case 'stop': {
      loaded = false;
      props['time-pos'] = 0;
      props.pause = true;
      props['eof-reached'] = false;
      props['track-list'] = initialTracks();
      props.aid = 1;
      props.sid = 2;
      reply('success');
      emitObservedSnapshot();
      return;
    }
    case 'quit': {
      reply('success');
      setTimeout(() => {
        for (const s of sockets) { try { s.destroy(); } catch (e) { /* ignore */ } }
        process.exit(0);
      }, 30);
      return;
    }
    default:
      reply('invalid parameter');
  }
}

const server = net.createServer((sock) => {
  sockets.add(sock);
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      handleCommand(msg, sock);
    }
  });
  sock.on('close', () => sockets.delete(sock));
  sock.on('error', () => sockets.delete(sock));
});

setInterval(() => {
  if (!loaded || props.pause || props['eof-reached']) return;
  const speed = Number(props.speed) > 0 ? Number(props.speed) : 1;
  let t = (Number(props['time-pos']) || 0) + 0.25 * speed;
  const dur = Number(props.duration) || 0;
  if (dur > 0 && t >= dur) {
    t = dur;
    props['time-pos'] = t;
    props['eof-reached'] = true;
    emitProperty('time-pos', t);
    emitProperty('eof-reached', true);
    broadcast({ event: 'end-file', reason: 'eof' });
  } else {
    props['time-pos'] = t;
    emitProperty('time-pos', t);
  }
}, 250);

server.on('error', (err) => {
  process.stderr.write('[mock-mpv] listen error: ' + (err && err.message ? err.message : err) + '\n');
  process.exit(1);
});
server.listen(pipePath);
