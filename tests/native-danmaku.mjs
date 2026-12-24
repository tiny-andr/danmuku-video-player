#!/usr/bin/env node
// 原生弹幕桥（DirectComposition）前端侧回归。
// 从 src/index.html 抠真实函数：颜色/样式换算、队列字段映射、外推时钟的可见性同步。
// 原生层的绘制由 Rust 单测和真机冒烟覆盖，这里只钉住 JS 与 IPC 之间的约定。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(HERE, '..', 'src', 'index.html'), 'utf8');

function extractFn(text, name) {
  const needle = 'function ' + name + '(';
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`index.html 里找不到 ${name}()`);
  const open = text.indexOf('{', at);
  let depth = 0, mode = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (mode) {
      if (ch === '\\') { i++; continue; }
      if (mode === 'line') { if (ch === '\n') mode = null; continue; }
      if (mode === 'block') { if (ch === '*' && text[i + 1] === '/') { mode = null; i++; } continue; }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"') || (mode === 'bt' && ch === '`')) mode = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { mode = 'line'; i++; continue; }
    if (ch === '/' && text[i + 1] === '*') { mode = 'block'; i++; continue; }
    if (ch === "'") { mode = 'sq'; continue; }
    if (ch === '"') { mode = 'dq'; continue; }
    if (ch === '`') { mode = 'bt'; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return text.slice(at, i + 1); }
  }
  throw new Error(`函数 ${name} 的大括号不配平`);
}

const colorFn = extractFn(src, 'nativeDanmakuColor');
const styleFn = extractFn(src, 'nativeDanmakuStyleFromPlugin');
const sendStyleFn = extractFn(src, 'nativeDanmakuSendStyle');
const windowFn = extractFn(src, 'nativeDanmakuSendWindow');
const syncFn = extractFn(src, 'nativeDanmakuSyncNow');

const nativeDanmakuColor = new Function(colorFn + '\nreturn nativeDanmakuColor;')();

{
  assert.equal(nativeDanmakuColor('#FF00AA'), 0xFF00AA);
  assert.equal(nativeDanmakuColor('#abc'), 0xAABBCC);
  assert.equal(nativeDanmakuColor('00ff00'), 0x00FF00);
  assert.equal(nativeDanmakuColor(0x123456), 0x123456);
  assert.equal(nativeDanmakuColor('not-a-color'), 0xFFFFFF);
  assert.equal(nativeDanmakuColor(null), 0xFFFFFF);
}

function styleFor(option, rate = 1, height = 720, dpr = 1) {
  const art = { template: { $player: { clientHeight: height } }, playbackRate: rate };
  const fakeWindow = { devicePixelRatio: dpr };
  const factory = new Function('art', 'window', colorFn + '\n' + styleFn + '\nreturn nativeDanmakuStyleFromPlugin;')(art, fakeWindow);
  return factory({ option });
}

{
  const s = styleFor({
    fontSize: 30, opacity: 100, speed: 20, synchronousPlayback: true,
    margin: [10, '75%'], modes: [0, 2, 1], antiOverlap: false
  }, 2);
  assert.equal(s.fontSize, 30);
  assert.equal(s.opacity, 1);
  assert.equal(s.speed, 10, '开启同步倍速时，滚动时长应按播放倍速缩短');
  assert.ok(Math.abs(s.marginTop - 10 / 720) < 1e-9);
  assert.equal(s.marginBottom, 0.75);
  assert.deepEqual(s.modes, [0, 2, 1]);
  assert.equal(s.antiOverlap, false);

  const s2 = styleFor({ fontSize: '4%', opacity: 0.5, speed: 20, synchronousPlayback: false, margin: ['5%', 180] });
  assert.equal(s2.fontSize, 29);
  assert.equal(s2.opacity, 0.5);
  assert.equal(s2.speed, 20);
  assert.equal(s2.marginTop, 0.05);
  assert.equal(s2.marginBottom, 0.25);
  assert.equal(s2.antiOverlap, true, '未提供时默认防重叠');
  assert.deepEqual(s2.modes, [0, 1, 2]);

  const s3 = styleFor({ fontSize: 5, opacity: 'oops', margin: [1, 1] });
  assert.equal(s3.fontSize, 12, '字号下限与插件一致');
  assert.equal(s3.opacity, 1, '非法不透明度回落 1');
  assert.equal(s3.speed, 20, '非法速度回落默认值');

  // 原生层画布和 D2D 都是物理像素（96 DPI），插件字号却是 CSS px；
  // 不乘 devicePixelRatio 的话，150% 屏幕上字号相对视频会缩成 2/3。
  const dpr150 = styleFor({ fontSize: 25, opacity: 100, speed: 20 }, 1, 720, 1.5);
  assert.equal(dpr150.fontSize, 37.5, '150% 缩放：25 CSS px → 37.5 物理像素');
  const dpr200 = styleFor({ fontSize: 25, opacity: 100, speed: 20 }, 1, 720, 2);
  assert.equal(dpr200.fontSize, 50, '200% 缩放：25 CSS px → 50 物理像素');
  const pctDpr = styleFor({ fontSize: '4%', opacity: 100, speed: 20 }, 1, 720, 1.5);
  assert.equal(pctDpr.fontSize, 43.5, '百分比字号先按插件规则取整成 CSS px，再换算成物理像素');
  const floorDpr = styleFor({ fontSize: 5, opacity: 100, speed: 20 }, 1, 720, 1.5);
  assert.equal(floorDpr.fontSize, 18, '12px 下限是 CSS px 下限，换算后是 18 物理像素');
}

{
  // 窗口被拖到另一块缩放率不同的屏幕：DPR 变了必须重新下发样式，不能被 styleKey 去重吃掉。
  const calls = [];
  const fakeWindow = { devicePixelRatio: 1 };
  const state = { active: true, styleKey: '' };
  const plugin = {
    option: {
      fontSize: 25, opacity: 100, speed: 20, synchronousPlayback: true,
      margin: [10, '75%'], modes: [0, 1, 2], antiOverlap: true
    }
  };
  const art = { template: { $player: { clientHeight: 720 } }, playbackRate: 1 };
  const sendStyle = new Function(
    'nativeDanmaku', 'art', 'nativeDanmakuEnqueue', 'window',
    colorFn + '\n' + styleFn + '\n' + sendStyleFn + '\nreturn nativeDanmakuSendStyle;'
  )(state, art, (cmd, args) => calls.push([cmd, args]), fakeWindow);
  sendStyle(plugin);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].style.fontSize, 25);
  sendStyle(plugin);
  assert.equal(calls.length, 1, 'DPR 未变时不重复下发');
  fakeWindow.devicePixelRatio = 1.5;
  sendStyle(plugin);
  assert.equal(calls.length, 2, 'DPR 变化后必须重新下发字号');
  assert.equal(calls[0][0], 'mpv_native_style');
  assert.equal(calls[1][1].style.fontSize, 37.5);
}

{
  const calls = [];
  const state = { active: true };
  const factory = new Function(
    'nativeDanmaku', 'danmakuWindowQueue', 'nativeDanmakuEnqueue', 'nativeDanmakuColor',
    'var debugQueue = [];\n' + windowFn + '\nreturn nativeDanmakuSendWindow;'
  );
  const raw = [
    { text: '滚动', time: 12.5, mode: 0, color: '#FF0000' },
    { text: '顶部', time: 13, mode: 1, color: '00ff00' },
    { text: '异常模式', time: 14, mode: 7, color: '#123' },
    { text: '', time: 15, mode: 0, color: '#FFFFFF' },
    { text: '坏时间', time: 'oops', mode: 0, color: '#FFFFFF' }
  ];
  const sendWindow = factory(
    state,
    () => raw,
    (cmd, args) => calls.push([cmd, args]),
    nativeDanmakuColor
  );
  const result = sendWindow(12.5);
  assert.equal(result, raw, '仍返回原始队列给调试/UI 使用');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'mpv_native_queue');
  assert.deepEqual(calls[0][1].items, [
    { text: '滚动', start: 12.5, mode: 0, color: 0xFF0000 },
    { text: '顶部', start: 13, mode: 1, color: 0x00FF00 },
    { text: '异常模式', start: 14, mode: 0, color: 0x112233 }
  ]);
  state.active = false;
  assert.deepEqual(sendWindow(12.5), []);
  assert.equal(calls.length, 1, '非激活状态不再下发给原生层');
}

{
  const calls = [];
  let visible = true;
  const state = { active: true, lastSyncKey: '' };
  const art = { get playbackRate() { return 2; } };
  const plugin = () => ({ option: { visible } });
  const factory = new Function(
    'nativeDanmaku', 'art', 'danmakuPlugin', 'nativeDanmakuEnqueue', 'isFinite',
    syncFn + '\nreturn nativeDanmakuSyncNow;'
  );
  const syncNow = factory(state, art, plugin, (cmd, args) => calls.push([cmd, args]), isFinite);
  syncNow({ time: 3.25, paused: false, rate: 2 });
  syncNow({ time: 3.25, paused: false, rate: 2 });
  assert.equal(calls.length, 1, '同一时间/状态不重复下发');
  assert.deepEqual(calls[0], ['mpv_native_sync', { time: 3.25, playing: true, rate: 2, active: true }]);

  visible = false;
  syncNow({ time: 3.25, paused: false, rate: 2 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1], { time: 3.25, playing: true, rate: 2, active: false });

  visible = true;
  syncNow({ time: 3.25, paused: true, eof: true, rate: 2 });
  assert.deepEqual(calls[2][1], { time: 3.25, playing: false, rate: 2, active: true });
}

console.log('native-danmaku: 全部通过');
