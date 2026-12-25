#!/usr/bin/env node
// 原生弹幕桥（DirectComposition）前端侧回归。
// 从 src/index.html 抠真实函数：颜色/样式换算、整份队列下发、过滤顺序、无周期重发与 DOM 回退。
// 原生层的绘制由 Rust/纯 C++ 单测和真机冒烟覆盖，这里钉住 JS 与 IPC 之间的约定。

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
const sendAllFn = extractFn(src, 'nativeDanmakuSendAll');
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
  assert.equal(s.outlineEnabled, true, '未提供时默认开启校准描边');
  assert.equal(s.outlineStrength, 0.75, '界面默认/最大100%换算成原生物理倍率为0.75（旧版75%的实际效果）');
  assert.equal(s.projection45, false, '默认使用外描边而不是斜45度投影');

  const s2 = styleFor({ fontSize: '4%', opacity: 0.5, speed: 20, synchronousPlayback: false, margin: ['5%', 180] });
  assert.equal(s2.fontSize, 29);
  assert.equal(s2.opacity, 0.5);
  assert.equal(s2.speed, 20);
  assert.equal(s2.marginTop, 0.05);
  assert.equal(s2.marginBottom, 0.25);
  assert.equal(s2.antiOverlap, true, '未提供时默认防重叠');
  assert.deepEqual(s2.modes, [0, 1, 2]);
  assert.equal(s2.outlineEnabled, true);
  assert.equal(s2.outlineStrength, 0.75);
  assert.equal(s2.projection45, false);

  const weak = styleFor({ fontSize: 25, outline: false, outlineStrength: 0.1 });
  assert.equal(weak.outlineEnabled, false, '关闭描边要显式下发 false');
  assert.equal(weak.outlineStrength, 0.375, '界面下限50% × 物理上限比例0.75 = 0.375');
  const strong = styleFor({ fontSize: 25, outline: true, outlineStrength: '0.8' });
  assert.equal(strong.outlineEnabled, true);
  assert.ok(Math.abs(strong.outlineStrength - 0.6) < 1e-9, '界面80%的实际倍率是0.6');
  assert.equal(styleFor({ fontSize: 25, outlineStrength: 1 }).outlineStrength, 0.75, '界面100%最多只施加0.75物理倍率');
  assert.equal(styleFor({ fontSize: 25, outlineStrength: 9 }).outlineStrength, 0.75, '超过100%的界面值回落到上限，实际仍为0.75');
  assert.equal(styleFor({ fontSize: 25, outlineStrength: 'oops' }).outlineStrength, 0.75, '非法强度回落界面100%，实际0.75');
  assert.equal(styleFor({ fontSize: 25, outlineStrength: null }).outlineStrength, 0.75);

  // 投影开启时等同于未勾选描边：outlineEnabled=false，强度即使保留也不参与绘制。
  const proj = styleFor({ fontSize: 25, outline: true, outlineStrength: 1, projection45: true });
  assert.equal(proj.projection45, true, '投影标记要下发原生');
  assert.equal(proj.outlineEnabled, false, '投影与描边互斥，开启投影强制关闭描边');
  assert.equal(proj.outlineStrength, 0.75, '强度仅随样式保留，原生投影分支忽略它');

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

  // 描边只改样式，不重发弹幕队列；styleKey 含新字段，开关/强度变化都要实时下发。
  plugin.option.outline = false;
  sendStyle(plugin);
  assert.equal(calls.length, 3);
  assert.deepEqual([calls[2][1].style.outlineEnabled, calls[2][1].style.outlineStrength], [false, 0.75]);
  sendStyle(plugin);
  assert.equal(calls.length, 3, '描边未变时不重复下发');
  plugin.option.outline = true;
  plugin.option.outlineStrength = 0.8;
  sendStyle(plugin);
  assert.equal(calls.length, 4);
  assert.equal(calls[3][1].style.outlineEnabled, true);
  assert.ok(Math.abs(calls[3][1].style.outlineStrength - 0.6) < 1e-9, '界面80%下发原生实际倍率0.6');

  // 切到斜45度投影：样式变更立即下发，outlineEnabled=false 让原生走纯投影分支。
  plugin.option.outline = false;
  plugin.option.projection45 = true;
  sendStyle(plugin);
  assert.equal(calls.length, 5);
  assert.deepEqual([calls[4][1].style.outlineEnabled, calls[4][1].style.projection45], [false, true]);
  sendStyle(plugin);
  assert.equal(calls.length, 5, '投影状态未变时不重复下发');
  plugin.option.projection45 = false;
  plugin.option.outline = true;
  sendStyle(plugin);
  assert.equal(calls.length, 6, '从投影切回描边也要重发样式');
  assert.deepEqual([calls[5][1].style.outlineEnabled, calls[5][1].style.projection45], [true, false]);
}

{
  // 描边选项属于用户存档白名单；旧 ver2 存档没有这两个字段时由默认值接管，不要求升版本。
  const storage = new Map();
  const fakeStorage = { setItem: (k, v) => storage.set(k, v) };
  const saveConfig = new Function('CONFIG_KEY', 'CONFIG_VER', 'OUTLINE_SCALE_VER', 'localStorage', extractFn(src, 'saveConfig') + '\nreturn saveConfig;')('bplayer_danmaku_config', 2, 2, fakeStorage);
  saveConfig({ speed: 20, antiOverlap: true, synchronousPlayback: true, fontSize: 25, theme: 'light', margin: [10, '75%'], modes: [0, 1, 2], opacity: 1, outline: false, outlineStrength: 0.65, projection45: true, ignored: 'x' });
  let saved = JSON.parse(storage.get('bplayer_danmaku_config'));
  assert.equal(saved.outline, false);
  assert.equal(saved.outlineStrength, 0.65);
  assert.equal(saved.projection45, true, '投影开关也要落盘');
  assert.equal(saved.outlineScaleVer, 2, '存档标记新版界面值，避免下次误当旧版倍率再除一次');
  assert.equal('ignored' in saved, false);
  assert.equal(saved.ver, 2);
  saveConfig({ outline: 1, outlineStrength: 1, projection45: false });
  saved = JSON.parse(storage.get('bplayer_danmaku_config'));
  assert.equal(saved.outline, true, '只有明确 false 才关闭描边');
  assert.equal(saved.projection45, false);
}

{
  // 旧版把 outlineStrength 直接存成实际倍率（最大0.75）；新版界面100%应迁移成1，而不是悄悄变细。
  let raw = null;
  const fakeStorage = { getItem: () => raw, setItem: (k, v) => { raw = v; } };
  const loadSavedConfig = new Function('CONFIG_KEY', 'CONFIG_VER', 'OUTLINE_SCALE_VER', 'localStorage', 'snapSpeed', extractFn(src, 'loadSavedConfig') + '\nreturn loadSavedConfig;')('bplayer_danmaku_config', 2, 2, fakeStorage, (x) => x);
  raw = JSON.stringify({ ver: 2, speed: 20, outline: true, outlineStrength: 0.75 });
  let c = loadSavedConfig();
  assert.equal(c.outlineStrength, 1, '旧版最大档0.75迁移为新版界面100%');
  assert.equal(c.speed, 20, '迁移描边不丢其它弹幕设置');
  assert.equal('outlineScaleVer' in c, false, '标记不传给插件');
  raw = JSON.stringify({ ver: 2, outlineStrength: 0.6 });
  assert.ok(Math.abs(loadSavedConfig().outlineStrength - 0.8) < 1e-9, '旧版0.6迁移为界面80%');
  raw = JSON.stringify({ ver: 2, outlineScaleVer: 2, outlineStrength: 0.75 });
  assert.equal(loadSavedConfig().outlineStrength, 0.75, '新版用户主动选的界面75%不能再次除0.75');
}

{
  // 纯映射：输入已经是 danmakuQueue() 的整份结果，不再做任何时间切片或原生抽样。
  const calls = [];
  const state = { active: true, queueGeneration: 0 };
  const factory = new Function(
    'nativeDanmaku', 'danmakuQueue', 'nativeDanmakuEnqueue', 'nativeDanmakuColor',
    'var debugQueue = [];\n' + sendAllFn + '\nreturn nativeDanmakuSendAll;'
  );
  const raw = [
    { text: '滚动', time: 12.5, mode: 0, color: '#FF0000' },
    { text: '顶部', time: 13, mode: 1, color: '00ff00' },
    { text: '异常模式', time: 14, mode: 7, color: '#123' },
    { text: '', time: 15, mode: 0, color: '#FFFFFF' },
    { text: '坏时间', time: 'oops', mode: 0, color: '#FFFFFF' },
    { text: '五分钟后', time: 312.5, mode: 2, color: '#abc' }
  ];
  const sendAll = factory(
    state,
    () => raw,
    (cmd, args) => calls.push([cmd, args]),
    nativeDanmakuColor
  );
  assert.equal(sendAll(), raw, '返回值仍是原始过滤队列，供调试/UI 使用');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'mpv_native_queue');
  assert.deepEqual(calls[0][1].items, [
    { text: '滚动', start: 12.5, mode: 0, color: 0xFF0000 },
    { text: '顶部', start: 13, mode: 1, color: 0x00FF00 },
    { text: '异常模式', start: 14, mode: 0, color: 0x112233 },
    { text: '五分钟后', start: 312.5, mode: 2, color: 0xAABBCC }
  ]);
  assert.equal(state.queueGeneration, 1);
  assert.equal(state.queueCount, 4);
  state.active = false;
  assert.deepEqual(sendAll(), []);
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

/* -------------------- 整份下发 / 过滤顺序 / 无周期重发 -------------------- */
function makeCtx(list, opt = {}) {
  const ctx = {
    list,
    calls: [], timers: [], nextTimer: 1, styleSends: 0, kicks: 0,
    timersCreated: 0,
    now: opt.now || 0,
    rate: opt.rate || 1,
    densityState: { limit: opt.limit === undefined ? 0 : opt.limit },
    blockState: {
      enabled: !!opt.blockEnabled,
      words: opt.words || '',
      dedupe: opt.dedupe !== false,
    },
    nativeDanmaku: { active: opt.native !== false, queueGeneration: 0, queueCount: 0 },
    plugin: {
      option: {
        speed: 20, synchronousPlayback: true, visible: true,
        opacity: 100, fontSize: 25, antiOverlap: true, modes: [0, 1, 2]
      },
      config(o) { ctx.calls.push(['config', o.danmuku.map((d) => d.text)]); },
      load() { ctx.calls.push(['load']); return Promise.resolve(); },
      seekTo(t) { ctx.calls.push(['seekTo', t]); },
      reset() { ctx.calls.push(['reset']); },
    },
  };
  ctx.art = {
    get currentTime() { return ctx.now; },
    set currentTime(v) { ctx.now = v; },
    get playbackRate() { return ctx.rate; },
    template: { $player: { clientHeight: 720 } },
  };
  const names = [
    'danmakuKey', 'dedupeOnScreen', 'danmakuOnScreenSeconds', 'danmakuWindowQueue',
    'stopDanmakuWindowScroll', 'danmakuLoadWindow', 'startDanmakuWindowScroll',
    'applyDanmaku', 'reapplyDanmakuIfSpanChanged', 'danmakuCatchUpOnSeek',
    'blockWords', 'filterDanmaku', 'densityFilter', 'danmakuQueue',
  ];
  const body = names.map((n) => extractFn(src, n)).join('\n');
  const factory = new Function('ctx', `
    var danmakuList = ctx.list;
    var blockState = ctx.blockState;
    var blockWordsCache = null;
    var densityState = ctx.densityState;
    var debugQueue = [];
    var nativeDanmaku = ctx.nativeDanmaku;
    var art = ctx.art;
    var DANMAKU_HALF_WINDOW = 180, DANMAKU_RELOAD_STEP = 150;
    var danmakuWindowAnchor = -99999, danmakuWindowTimer = null, danmakuWindowGen = 0;
    var danmakuAppliedSpan = -1, applyingDanmaku = false;
    function danmakuPlugin() { return ctx.plugin; }
    function nativeDanmakuEnqueue(cmd, args) { ctx.calls.push([cmd, args]); return Promise.resolve(); }
    function nativeDanmakuSendStyle(p) { ctx.styleSends++; }
    function nativeDanmakuKickSync() { ctx.kicks++; }
    function setInterval(fn, ms) { ctx.timersCreated++; var id = ctx.nextTimer++; ctx.timers.push({ id: id, fn: fn, ms: ms }); return id; }
    function clearInterval(id) { ctx.timers = ctx.timers.filter(function (t) { return t.id !== id; }); }
    ${colorFn}
    ${extractFn(src, 'nativeDanmakuSendAll')}
    ${body}
    return {
      applyDanmaku: applyDanmaku, reapply: reapplyDanmakuIfSpanChanged,
      catchUp: danmakuCatchUpOnSeek, queue: danmakuQueue, windowQueue: danmakuWindowQueue,
      setList: function (v) { danmakuList = v; },
      setBlockWords: function (v) { blockState.words = v; blockWordsCache = null; },
      get anchor() { return danmakuWindowAnchor; },
    };
  `);
  ctx.api = factory(ctx);
  ctx.queueCalls = () => ctx.calls.filter((c) => c[0] === 'mpv_native_queue');
  ctx.lastQueue = () => ctx.queueCalls()[ctx.queueCalls().length - 1][1].items;
  ctx.runTimers = () => { for (const t of ctx.timers.slice()) t.fn(); };
  return ctx;
}

{
  // ① 原生 active：一次发送全列表，开头 0.5s 与结尾 1000s 都在，不被 ±180s 窗口切掉。
  const list = [
    { time: 0.5, text: '开头', mode: 0, color: '#FF0000' },
    { time: 100, text: '中段', mode: 1, color: '#00ff00' },
    { time: 500, text: '远处', mode: 2, color: '#123' },
    { time: 1000, text: '结尾', mode: 0, color: '#abcdef' },
  ];
  const ctx = makeCtx(list, { now: 150, native: true });
  ctx.api.applyDanmaku();
  assert.equal(ctx.timersCreated, 0, '原生 active 不启动 DOM 的 150 秒窗口计时器');
  assert.equal(ctx.queueCalls().length, 1);
  assert.equal(ctx.queueCalls()[0][0], 'mpv_native_queue');
  assert.deepEqual(ctx.lastQueue().map((d) => d.text), ['开头', '中段', '远处', '结尾']);
  assert.deepEqual(ctx.lastQueue()[0], { text: '开头', start: 0.5, mode: 0, color: 0xFF0000 });
  assert.deepEqual(ctx.lastQueue()[3], { text: '结尾', start: 1000, mode: 0, color: 0xABCDEF });
  assert.equal(ctx.nativeDanmaku.queueGeneration, 1);
  assert.ok(ctx.nativeDanmaku.queueCount === 4);
}

{
  // ② 数据源仍是 filterDanmaku → dedupeOnScreen → densityFilter 的唯一入口，原生不再抽。
  const list = [
    { time: 1.0, text: '屏蔽项', mode: 0, color: '#fff' },
    { time: 2.0, text: '保留A', mode: 0, color: '#fff' },
    { time: 2.1, text: '重复', mode: 0, color: '#fff' },
    { time: 2.2, text: '重复', mode: 0, color: '#fff' },
    { time: 2.3, text: '保留B', mode: 0, color: '#fff' },
  ];
  const ctx = makeCtx(list, { now: 2, native: true, blockEnabled: true, words: '屏蔽', dedupe: true, limit: 1 });
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 1);
  // 去重后 [保留A, 重复, 保留B] 同在第 2 秒；密度 1 条/秒取等间隔第一项。
  assert.deepEqual(ctx.lastQueue().map((d) => d.text), ['保留A']);
  assert.deepEqual(ctx.api.queue().map((d) => d.text), ['保留A']);
}

{
  // ③ 原生 active 时连续播放/远距 seek 只让时钟处理：不重建队列、不启动 5 秒滚动。
  const list = [{ time: 0, text: '甲', mode: 0, color: '#fff' }, { time: 1000, text: '乙', mode: 0, color: '#fff' }];
  const ctx = makeCtx(list, { now: 50, native: true });
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 1);
  assert.equal(ctx.timersCreated, 0);
  for (let i = 0; i < 6; i++) { ctx.now += 5; ctx.runTimers(); }
  assert.equal(ctx.queueCalls().length, 1, '每 5 秒 tick 不重发队列');
  ctx.now = 1000;
  ctx.api.catchUp(ctx.plugin, 1000);
  assert.equal(ctx.queueCalls().length, 1, '远距 seek 不重发整份队列');
  assert.equal(ctx.calls.filter((c) => c[0] === 'config' || c[0] === 'load' || c[0] === 'seekTo').length, 0,
    '原生 active 不调用 DOM 插件重载/补场');
  await Promise.resolve(); await Promise.resolve();
  ctx.now = 1200;
  ctx.api.catchUp(ctx.plugin, 1200);
  assert.equal(ctx.queueCalls().length, 1);
}

{
  // ④ 屏蔽/去重/密度/倍速改变只重发当前过滤后的完整新列表；清空也显式发空数组。
  const list = [
    { time: 100, text: '保留甲', mode: 0, color: '#fff' },
    { time: 100.1, text: '重复', mode: 0, color: '#fff' },
    { time: 115, text: '重复', mode: 0, color: '#fff' },
    { time: 200, text: '屏蔽乙', mode: 0, color: '#fff' },
  ];
  const ctx = makeCtx(list, { now: 100, native: true, blockEnabled: true, words: '屏蔽', dedupe: true, limit: 0 });
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 1);
  assert.deepEqual(ctx.lastQueue().map((d) => d.text), ['保留甲', '重复']);

  ctx.api.setBlockWords('保留'); // 与 applyBlockSettings 一样清词库缓存
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 2);
  assert.deepEqual(ctx.lastQueue().map((d) => d.text), ['重复', '屏蔽乙'], '改屏蔽词后重发新全量，仍按同屏窗去重');

  ctx.blockState.enabled = false;
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 3);
  assert.deepEqual(ctx.lastQueue().map((d) => d.text), ['保留甲', '重复', '屏蔽乙']);

  ctx.blockState.dedupe = false;
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 4);
  assert.equal(ctx.lastQueue().length, 4);

  ctx.densityState.limit = 1;
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 5);
  assert.ok(ctx.lastQueue().length < 4, '密度变化触发重新过滤并重发');

  // 2× 使同屏去重时长 20s→10s：相隔 15s 的重复不再被去掉，必须重发全量。
  const rateCtx = makeCtx([
    { time: 100, text: '重复', mode: 0, color: '#fff' },
    { time: 115, text: '重复', mode: 0, color: '#fff' },
  ], { now: 100, native: true, dedupe: true, limit: 0, rate: 1 });
  rateCtx.api.applyDanmaku();
  assert.equal(rateCtx.queueCalls().length, 1);
  assert.equal(rateCtx.lastQueue().length, 1, '1× 时 15s 小于 20s 同屏窗，去重为一条');
  rateCtx.rate = 2;
  rateCtx.api.reapply();
  assert.equal(rateCtx.queueCalls().length, 2, '倍速改变同屏去重跨度后重发全量');
  assert.equal(rateCtx.lastQueue().length, 2, '2× 时同屏窗缩短到 10s，保留两条');
  assert.ok(rateCtx.styleSends >= 1 && rateCtx.kicks >= 1);

  ctx.api.setList([]);
  ctx.api.applyDanmaku();
  assert.equal(ctx.queueCalls().length, 6);
  assert.deepEqual(ctx.lastQueue(), [], '清空弹幕必须显式下发空队列清掉原生旧内容');
  assert.deepEqual(ctx.calls.filter((c) => c[0] === 'mpv_native_queue').slice(-1)[0][1], { items: [] });
}

{
  // ⑤ 原生关闭时保持旧 DOM ±180s 窗口、p.load 与 5 秒滚动计时器。
  const list = [
    { time: 0.5, text: '窗外早', mode: 0, color: '#fff' },
    { time: 100, text: '窗内甲', mode: 0, color: '#fff' },
    { time: 250, text: '窗内乙', mode: 0, color: '#fff' },
    { time: 400, text: '窗外晚', mode: 0, color: '#fff' },
    { time: 1000, text: '远处', mode: 0, color: '#fff' },
  ];
  const ctx = makeCtx(list, { now: 180, native: false, dedupe: false, limit: 0 });
  ctx.api.applyDanmaku();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(ctx.queueCalls().length, 0, 'DOM 回退不走原生队列 IPC');
  assert.deepEqual(ctx.calls.filter((c) => c[0] === 'config'), [['config', ['窗外早', '窗内甲', '窗内乙']]]);
  assert.equal(ctx.calls.filter((c) => c[0] === 'load').length, 1);
  assert.equal(ctx.timersCreated, 1);
  assert.equal(ctx.timers.length, 1);
  ctx.now = 180 + 149;
  ctx.runTimers();
  assert.equal(ctx.calls.filter((c) => c[0] === 'load').length, 1, '未达 150s 步长不重载');
  ctx.now = 180 + 150;
  ctx.runTimers();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(ctx.calls.filter((c) => c[0] === 'load').length, 2, 'DOM 每 150s 仍滚动窗口');
  assert.equal(ctx.api.anchor, 330);
}

console.log('native-danmaku: 全部通过');
