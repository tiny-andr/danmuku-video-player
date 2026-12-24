#!/usr/bin/env node
// 跳播补场（弹幕跟着进度条实时归位）的回归测试。
//
// 两件事必须钉住：
//  ① 「真跳」判据 —— 浏览器因解码卡顿自己发的 seeking 不能被当成用户跳播，
//     否则会凭空补出一屏弹幕（实测用户原话：没点进度条，弹幕突然成片出现）。
//  ② 同一落点的重复 seek 只处理一次 —— 连补两次会让同一批弹幕进队列两遍，屏上成对出现。
//
// 做法与 danmaku-dedupe.mjs 一致：从 src/index.html 抠真实函数源码跑，测的是真代码。
// 插件侧的几何（seekTo / refit / roll / liveFrac）另用一套假 DOM 驱动，见文件后半段。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML = resolve(HERE, '..', 'src', 'index.html');
const VENDOR = resolve(HERE, '..', 'src', 'vendor', 'artplayer-plugin-danmuku.js');
const src = readFileSync(HTML, 'utf8');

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

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(56)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

/* ================================================================== *
 * 一、前端判据
 * ================================================================== */

// 用假的 art / 插件 / 定时器把两个真实函数装起来跑
function makeCtx(opts = {}) {
  const calls = [];
  const state = {
    seekAt: -1,
    seekTs: 0,
    tickAt: 0,
    now: 0,
    rate: 1,
    plugin: opts.plugin || { seekTo(t) { calls.push(['seekTo', t]); }, reset() { calls.push(['reset']); } },
  };
  const body = ['scheduleDanmakuFlushOnSeek', 'scheduleDanmakuFlush']
    .map((n) => extractFn(src, n)).join('\n');
  // 闭包里的状态必须能改：用 ctx 上的可写属性，不能把 ctx 的字段解构成固定值。
  // danmakuSeekAt / danmakuSeekTs / danmakuTickAt 是模块级 var，要在闭包里声明并暴露读写口。
  const factory = new Function(
    'ctx',
    `
    var danmakuSeekAt = -1, danmakuSeekTs = 0, danmakuTickAt = 0;
    var seekFlushTimer = null;
    var Date = { now: function () { return ctx.ts || 0; } };
    var art = {
      get currentTime() { return ctx.now; },
      get playbackRate() { return ctx.rate; },
    };
    function danmakuPlugin() { return ctx.plugin; }
    // mpv 版的 scheduleDanmakuFlush 走 danmakuCatchUpOnSeek（窗口内直接补、窗口外先重装）。
    // 这一组旧判据只关心「什么时候该补」，所以这里用 main 的直接补场口径当桩；
    // mpv 的窗口重装/异步等待另见本文件后半段。
    function danmakuCatchUpOnSeek(p, now) {
      if (!p) return;
      if (typeof p.seekTo === 'function') p.seekTo(now);
      else if (typeof p.reset === 'function') p.reset();
    }
    function setTimeout(fn) { ctx.pending = fn; return 1; }
    function clearTimeout() { ctx.pending = null; }
    ${body}
    return {
      onSeek: scheduleDanmakuFlushOnSeek,
      flush: scheduleDanmakuFlush,
      runPending: function () { if (ctx.pending) { var f = ctx.pending; ctx.pending = null; f(); } },
      setTick: function (v) { danmakuTickAt = v; },
      setSeekAt: function (v) { danmakuSeekAt = v; },
      get seekAt() { return danmakuSeekAt; },
    };
    `
  );
  return { state, calls, api: factory(state) };
}

// ---- ② 解码卡顿的 seeking 不能补场 ----
{
  const { state, calls, api } = makeCtx();
  api.setTick(100);    // 正常播放到 100 秒
  state.now = 100.3;     // 位置几乎没动（浏览器自己重新取数据）
  api.onSeek();
  api.runPending();
  check('卡顿时 seeking（位置没变）不补场', calls.length, 0);
}
{
  const { state, calls, api } = makeCtx();
  api.setTick(100);
  state.now = 102;       // 2 秒内的小幅抖动也不算跳播
  api.onSeek();
  api.runPending();
  check('位置小幅抖动（2s）不算跳播', calls.length, 0);
}
{
  const { state, calls, api } = makeCtx();
  api.setTick(100);
  state.now = 100.9;     // 正常播放推进（timeupdate 间隔）不触发
  api.onSeek();
  api.runPending();
  check('正常播放推进不触发补场', calls.length, 0);
}

// ---- 真的拖了进度条，必须补场 ----
{
  const { state, calls, api } = makeCtx();
  api.setTick(100);
  state.now = 600;
  api.onSeek();
  api.runPending();
  check('拖到 600 秒 → 调 seekTo(600)', calls, [['seekTo', 600]]);
}
{
  // 往回拖也要补
  const { state, calls, api } = makeCtx();
  api.setTick(600);
  state.now = 30;
  api.onSeek();
  api.runPending();
  check('往回拖到 30 秒 → 调 seekTo(30)', calls, [['seekTo', 30]]);
}

// ---- ① 同一落点 1.5 秒内只补一次 ----
{
  const { state, calls, api } = makeCtx();
  api.setTick(0);
  state.now = 600;
  state.ts = 10000;
  api.onSeek(); api.runPending();
  api.onSeek(); api.runPending();   // 连发第二个
  check('同一落点连发两次只补一次', calls, [['seekTo', 600]]);
}
{
  // 隔了一会儿再拖回同一位置，必须照常补（只比位置不比时间就是这里的 bug）。
  // 场景要写实：补过 600 之后又播到了 650，用户隔 50 秒再拖回 600。
  const { state, calls, api } = makeCtx();
  api.setTick(0);
  state.now = 600;
  state.ts = 10000;
  api.onSeek(); api.runPending();
  api.setTick(650);                 // 这期间正常播到了 650
  state.now = 600;
  state.ts = 60000;                 // 50 秒后再拖回同一点
  api.onSeek(); api.runPending();
  check('隔段时间拖回同一落点照常补', calls.length, 2);
}

// ---- 落点相差超过 1 秒，即使很近也算新的一次 ----
{
  const { state, calls, api } = makeCtx();
  api.setTick(0);
  state.now = 600;
  state.ts = 10000;
  api.onSeek(); api.runPending();
  api.setTick(600);
  state.now = 605;
  state.ts = 10500;                // 0.5 秒后落到 605
  api.onSeek(); api.runPending();
  check('落点差 5 秒 → 算新的跳播', calls, [['seekTo', 600], ['seekTo', 605]]);
}

// ---- 插件没有 seekTo 时回落 reset（仍要清屏，不能什么都不做）----
{
  const calls = [];
  const plugin = { reset() { calls.push('reset'); } };
  const { state, api } = makeCtx({ plugin });
  api.setTick(0);
  state.now = 600;
  api.onSeek(); api.runPending();
  check('插件无 seekTo → 回落 reset 清屏', calls, ['reset']);
}

/* ================================================================== *
 * 二、插件几何（seekTo / refit / roll / liveFrac）
 * ================================================================== */
{
  const vendor = readFileSync(VENDOR, 'utf8');
  check('插件暴露 seekTo', vendor.includes('seekTo:i.seekTo.bind(i)'), true);
  check('插件有 refit', vendor.includes('refit(t){'), true);
  check('插件有 roll 两步赋值', vendor.includes('void t.offsetWidth'), true);
  check('暂停续飞用 liveFrac（不再退回右边缘）',
    vendor.includes('this.roll(e.$ref,i,this.liveFrac(e.$ref,t),e.$restTime)'), true);
  check('缩放重排也保住位置',
    vendor.includes('let i=t+e.$ref.clientWidth,r=this.liveFrac(e.$ref,t);'), true);
  // 回收时必须清补场标记，否则旧弹幕会在将来某刻从半路冒出来
  check('makeWait 清补场标记', vendor.includes('makeWait(t){t.$skipFrac=0,t.$skipRest=0,t.$skipAt=0,'), true);
}

// seekTo 的挑选范围：只补 (T - 在屏时长, T] 里的弹幕
{
  const vendor = readFileSync(VENDOR, 'utf8');
  const i = vendor.indexOf('seekTo(t){const s=Number(t)');
  const body = vendor.slice(i, i + 520);
  check('seekTo 先 reset', body.includes('this.reset()'), true);
  check('seekTo 只挑已开始且未飞完的', body.includes('if(!(el>=0)||el>=sp)continue'), true);
  check('seekTo 记录基准时刻供 refit 校准', body.includes('it.$skipAt=s'), true);
}

/* ================================================================== *
 * 三、真跑插件几何：seekTo 之后弹幕必须落在半路，剩余时间正确
 * ================================================================== */
{
  // 用假 DOM 驱动插件里的纯几何方法（refit / skipOf / roll）。
  // 真跑插件需要 Artplayer + Worker，这里只摘出与「位置计算」有关的源码求值，
  // 目的是钉住数值：跳过 40% 的轨迹就从 40% 处开始，不是从右边缘重来。
  const skipOfSrc = (() => {
    const i = readFileSync(VENDOR, 'utf8').indexOf('function skipOf(');
    const t = readFileSync(VENDOR, 'utf8');
    return t.slice(i, t.indexOf('}', t.indexOf('{', i)) + 1);
  })();
  const skipOf = new Function(`${skipOfSrc}; return skipOf;`)();

  check('没补场的弹幕 → 整条轨迹（1 表示从头）', skipOf({}), 0);
  check('补了 40% → 从 40% 处起步', skipOf({ $skipFrac: 0.4 }), 0.4);
  check('补了 0 → 当作从头', skipOf({ $skipFrac: 0 }), 0);
  check('补满 100% → 当作从头（不会瞬间消失）', skipOf({ $skipFrac: 1 }), 0);
  check('脏数据不炸', skipOf({ $skipFrac: 'abc' }), 0);

  // refit：以 $skipAt 为基准，按「此刻播放位置」重算，避免排队延迟造成偏移。
  // 被测代码是插件实例方法（this.speed / this.art.currentTime），所以外层要显式
  // 用 apply 把假实例绑成 this —— 直接把 this 当参数传会丢掉 this 绑定。
  const vendor = readFileSync(VENDOR, 'utf8');
  const iRefit = vendor.indexOf('refit(t){');
  const refitSrc = vendor.slice(iRefit, vendor.indexOf('liveFrac(', iRefit));
  // 源码里是对象方法简写 refit(t){...}，当函数声明直接 eval 会语法错，转成 function 表达式
  const refitDecl = refitSrc.replace(/^refit\(t\)/, 'function refit(t)');
  const refitFn = new Function('self', 'd', `${refitDecl}; return refit.call(self, d);`);
  // 被测的 refit 是插件实例方法：用 this.speed / this.art.currentTime，
  // 所以假实例必须把这两个字段直接挂在 this 上。
  const mkPlugin = (artNow, speed) => ({ speed, art: { currentTime: artNow } });

  const d1 = { time: 96, $skipAt: 100, $skipFrac: 0, $skipRest: 0 };
  refitFn(mkPlugin(100, 10), d1);
  // 跳到 100 秒，这条弹幕 96 秒出现、在屏 10 秒 → 已飞 4 秒 = 40%
  check('refit: 已飞 4/10 秒 → 40%', Math.round(d1.$skipFrac * 100) / 100, 0.4);
  check('refit: 剩余 6 秒', Math.round(d1.$skipRest * 10) / 10, 6);

  // 排队了 2 秒才放出：必须按放出那一刻重算，不是按 seek 那一刻
  const d2 = { time: 96, $skipAt: 100, $skipFrac: 0.4, $skipRest: 6 };
  refitFn(mkPlugin(102, 10), d2);
  check('refit: 排队 2 秒后重算 → 60%', Math.round(d2.$skipFrac * 100) / 100, 0.6);
  check('refit: 剩余 4 秒', Math.round(d2.$skipRest * 10) / 10, 4);

  // 已经飞过头（排队拖太久）：必须立刻飞完消失，不能停在半路不动。
  // seekTo 只在落点那一刻挑 (T-在屏时长, T] 里的条目，理论上不会过界；
  // 但队列排队、变速等情况下仍可能越过，这里钉住兜底行为。
  const d3 = { time: 96, $skipAt: 100, $skipFrac: 0.4, $skipRest: 6 };
  refitFn(mkPlugin(120, 10), d3);
  check('refit: 位置超出在屏时长 → 立刻飞完（frac=1, rest→0.1）',
    [d3.$skipFrac, Math.round(d3.$skipRest * 10) / 10], [1, 0.1]);

  // 没有补场标记的普通弹幕，refit 必须什么都不做
  const d4 = { time: 96, $skipFrac: 0, $skipRest: 0, $skipAt: 0 };
  refitFn(mkPlugin(100, 10), d4);
  check('refit: 普通弹幕不被改写', [d4.$skipFrac, d4.$skipRest], [0, 0]);
}

/* ================================================================== *
 * 三、mpv 窗口版：全片先屏蔽→去重→密度，再切 ±180s；窗口外先 load 完再补场
 * ================================================================== */
function makeWindowCtx(list = []) {
  const calls = [];
  const resolvers = [];
  const state = {
    list, calls, now: 0, rate: 1,
    nativeDanmaku: { active: false },
    plugin: {
      option: { speed: 20, synchronousPlayback: false },
      config(opt) { calls.push(['config', opt.danmuku.map((d) => d.text)]); },
      load() { calls.push(['load']); return new Promise((resolve) => { resolvers.push(resolve); }); },
      seekTo(t) { calls.push(['seekTo', t]); },
      reset() { calls.push(['reset']); },
    },
  };
  const names = ['danmakuKey', 'dedupeOnScreen', 'danmakuOnScreenSeconds', 'danmakuQueue', 'danmakuWindowQueue', 'danmakuLoadWindow', 'danmakuCatchUpOnSeek'];
  const body = names.map((n) => extractFn(src, n)).join('\n');
  const factory = new Function('ctx', `
    var DANMAKU_HALF_WINDOW = 180;
    var blockState = { enabled: false, words: '', dedupe: true };
    var danmakuList = ctx.list;
    var danmakuWindowAnchor = -99999, danmakuWindowGen = 0, danmakuAppliedSpan = -1, applyingDanmaku = false;
    var art = { get currentTime() { return ctx.now; }, get playbackRate() { return ctx.rate; } };
    var nativeDanmaku = ctx.nativeDanmaku;
    function danmakuPlugin() { return ctx.plugin; }
    function nativeDanmakuSendStyle(p) { ctx.calls.push(['nativeStyle', p.option.speed]); }
    function nativeDanmakuSendWindow(t) { ctx.calls.push(['nativeWindow', t]); }
    function filterDanmaku(list) { ctx.calls.push(['filter']); return list; }
    function densityFilter(list) { ctx.calls.push(['density', list.length]); return list; }
    ${body}
    return {
      queue: danmakuQueue, windowQueue: danmakuWindowQueue,
      loadWindow: danmakuLoadWindow, catchUp: danmakuCatchUpOnSeek,
      get anchor() { return danmakuWindowAnchor; },
      get gen() { return danmakuWindowGen; },
    };
  `);
  return { state, calls, resolvers, api: factory(state), finishLast: async () => { resolvers.pop()(); await Promise.resolve(); await Promise.resolve(); } };
}
const D2 = (time, text) => ({ time, text });

{
  // 全片队列先在整份列表上去重再切窗口：跨文本插入的重复也会被去掉，
  // 窗口边界不重新起算去重基准。顺序必须是 filter → dedupe → density。
  const { state, api } = makeWindowCtx([D2(2, 'x'), D2(3, 'y'), D2(4, 'x'), D2(600, 'z')]);
  state.calls.length = 0;
  check('mpv：窗口内同文跨其他文本仍去重', api.windowQueue(2).map((d) => d.text), ['x', 'y']);
  check('mpv：窗口切片来自全片去重结果', api.windowQueue(600).map((d) => d.text), ['z']);
  check('mpv：队列顺序 filter→dedupe→density（density 收到去重后的 3 条）',
    state.calls.slice(0, 2), [['filter'], ['density', 3]]);
}

{
  // 落点在窗口外：先 config/load，load 完成前不 seekTo；完成后补正确落点。
  const { state, calls, api, finishLast } = makeWindowCtx([D2(600, 'far'), D2(700, 'near')]);
  state.now = 650;
  api.catchUp(state.plugin, 650);
  check('mpv：窗口外先重装（config + load）',
    calls.filter((c) => c[0] === 'config' || c[0] === 'load'), [['config', ['far', 'near']], ['load']]);
  check('mpv：load 完成前不 seekTo', calls.some((c) => c[0] === 'seekTo'), false);
  await finishLast();
  check('mpv：load 完成后 seekTo 落点', calls[calls.length - 1], ['seekTo', 650]);
}

{
  // 落点在当前窗口内：直接补场，不重装窗口。
  const { state, calls, api, finishLast } = makeWindowCtx([D2(0, 'a'), D2(600, 'b')]);
  state.now = 650;
  api.catchUp(state.plugin, 650);
  await finishLast();
  const n = calls.length;
  state.now = 700;
  api.catchUp(state.plugin, 700);
  check('mpv：窗口内不 config/load，直接 seekTo', calls.slice(n), [['seekTo', 700]]);
}

{
  // 连续跳两次：第一次晚到的 load 完成后不能拿旧落点补场。
  const { state, calls, api, resolvers } = makeWindowCtx([D2(600, 'a'), D2(900, 'b')]);
  state.now = 600;
  api.catchUp(state.plugin, 600);
  state.now = 900;
  api.catchUp(state.plugin, 900);
  resolvers[0](); await Promise.resolve(); await Promise.resolve();
  check('mpv：旧 load 完成后不补旧落点', calls.some((c) => c[0] === 'seekTo' && c[1] === 600), false);
  resolvers[1](); await Promise.resolve(); await Promise.resolve();
  check('mpv：最新 load 完成后补最新落点', calls[calls.length - 1], ['seekTo', 900]);
}

{
  // 原生层接管时，换窗口只下发原生队列，不再让 Web 插件 config/load/seekTo。
  const { state, calls, api } = makeWindowCtx([D2(600, 'far'), D2(700, 'near')]);
  state.nativeDanmaku.active = true;
  state.now = 650;
  api.catchUp(state.plugin, 650);
  check('原生：窗口外只下发原生队列', calls.filter((c) => c[0] === 'config' || c[0] === 'load' || c[0] === 'seekTo'), []);
  check('原生：远距 seek 不重建队列/不调用 DOM（由平滑时钟重新落点）',
    calls.filter((c) => c[0] === 'nativeStyle' || c[0] === 'nativeWindow').length, 0);
  await Promise.resolve(); await Promise.resolve();
  check('原生：load 完成回调不调用 Web seekTo', calls.some((c) => c[0] === 'seekTo'), false);
  state.calls.length = 0;
  api.catchUp(state.plugin, 700);
  await Promise.resolve(); await Promise.resolve();
  check('原生：窗口内不重装、不调用 Web seekTo（由 sync 重新落点）',
    calls.filter((c) => c[0] === 'nativeWindow' || c[0] === 'seekTo' || c[0] === 'config' || c[0] === 'load'), []);
}

{
  // load 期间用户又挪了位置：落点已变，不再按旧 now 补。
  const { state, calls, api, finishLast } = makeWindowCtx([D2(600, 'a')]);
  state.now = 600;
  api.catchUp(state.plugin, 600);
  state.now = 601;
  await finishLast();
  check('mpv：load 期间位置变了就不补', calls.some((c) => c[0] === 'seekTo'), false);
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
