#!/usr/bin/env node
// 同屏重复弹幕隐藏的回归测试（npm run test:danmaku）。
//
// 做法与 audio-plan.mjs 一致：直接从 src/index.html 抠出 `danmakuKey` /
// `dedupeOnScreen` 的真实源码，在同一个 Function 作用域里 eval 后跑断言 ——
// 测的是真实代码而不是副本，改了 index.html 测试立刻跟着变。
//
// 「同画面」的定义：与上一条**放出来**的同文弹幕时间差 < 一条弹幕的在屏时长。
// 超过这个时长的重复属于不同时段，必须照常显示。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML = resolve(HERE, '..', 'src', 'index.html');
const src = readFileSync(HTML, 'utf8');

/** 从源码里抠出一个 `function name(...) {...}` 的完整文本（跳过字符串与注释）。 */
function extractFn(text, name) {
  const needle = 'function ' + name + '(';
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`index.html 里找不到 ${name}()：去重逻辑没有被抽成可测的纯函数`);
  const open = text.indexOf('{', at);
  let depth = 0;
  let mode = null;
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

const NAMES = ['danmakuKey', 'dedupeOnScreen'];
const body = NAMES.map((n) => extractFn(src, n)).join('\n');
// blockState 是去重的开关来源；只给这一个字段，别的字段这两个纯函数不读。
// 它留在 eval 出来的函数作用域里，所以开关要通过返回出来的 state 对象改。
const { danmakuKey, dedupeOnScreen, state } = new Function(
  `var blockState = { enabled: false, words: '', dedupe: true };\n${body}\nreturn { ${NAMES.join(', ')}, state: blockState };`
)();

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(52)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}
const D = (time, text) => ({ time, text, mode: 0, color: '#FFFFFF', border: false, style: {} });
const texts = (list) => list.map((d) => d.text);
const times = (list) => list.map((d) => d.time);

// ---- 开关 ----
check('关闭时原样返回（同一引用，不复制）', (() => {
  const list = [D(0, '666'), D(1, '666')];
  state.dedupe = false;
  const got = dedupeOnScreen(list, 20);
  state.dedupe = true;
  return got === list;
})(), true);

// ---- 同屏重复只留最早一条 ----
check('同屏三条重复只留第一条', texts(dedupeOnScreen([D(0, '666'), D(3, '666'), D(6, '666')], 20)), ['666']);
check('同屏重复保留最早的', times(dedupeOnScreen([D(0, '666'), D(3, '666')], 20)), [0]);
check('不同文本互不影响', texts(dedupeOnScreen([D(0, '666'), D(1, '2333'), D(2, '666')], 20)), ['666', '2333']);

// ---- 不同时段必须照常显示 ----
check('超出在屏时长的重复两条都留', texts(dedupeOnScreen([D(0, '666'), D(25, '666')], 20)), ['666', '666']);
check('边界：时间差恰好等于在屏时长 → 两条都留', texts(dedupeOnScreen([D(0, '666'), D(20, '666')], 20)), ['666', '666']);
check('边界：时间差只差一点点 → 只留第一条', texts(dedupeOnScreen([D(0, '666'), D(19.9, '666')], 20)), ['666']);

// ---- 基准是「上一条保留的」，不是「上一条被丢掉的」 ----
// 连着三条重复：基准若跟着被丢掉的走，第三条会跟着第二条一起被判重复 → 只剩一条；
// 基准若跟着保留的走，第三条与第一条只差 12s < 20s 仍算同屏 → 也是一条。
// 这里钉住的是「时间差从保留的那条算起」：第四条与第一条差 21s > 20s，必须放出来。
check('基准是上一条保留的（不被丢掉的带偏）',
  times(dedupeOnScreen([D(0, '666'), D(5, '666'), D(12, '666'), D(21, '666')], 20)), [0, 21]);

// ---- 归一化：只压空白和大小写，不碰标点 ----
check('忽略大小写', texts(dedupeOnScreen([D(0, 'HAHA'), D(1, 'haha')], 20)), ['HAHA']);
check('压缩空白 + 去首尾空格', texts(dedupeOnScreen([D(0, '哈 哈'), D(1, ' 哈  哈 ')], 20)), ['哈 哈']);
check('标点不同算两条', texts(dedupeOnScreen([D(0, '666'), D(1, '666！')], 20)), ['666', '666！']);

// ---- 拿不到速度时不许静默清空 ----
check('seconds=0 原样放行', texts(dedupeOnScreen([D(0, '666'), D(1, '666')], 0)), ['666', '666']);
check('seconds=NaN 原样放行', texts(dedupeOnScreen([D(0, '666'), D(1, '666')], NaN)), ['666', '666']);
check('空列表原样返回', dedupeOnScreen([], 20).length, 0);
check('列表里混进 null 条目不抛', (() => {
  // 真实 danmakuList 不会有 null（两个解析入口只 push 完整条目），这里只钉「不抛」。
  // null 的 key 是空串，跟着第一条空 key 走，不影响正常条目的判定。
  const out = dedupeOnScreen([null, D(0, '666'), D(1, '666')], 20);
  return out.length === 2 && out[1].text === '666';
})(), true);

// ---- danmakuKey 本身 ----
check('key: 全角空格也压成一个半角空格', danmakuKey('哈　哈'), '哈 哈');
check('key: 换行/制表符压成空格', danmakuKey('a\n\tb'), 'a b');
check('key: null/undefined 变空串', [danmakuKey(null), danmakuKey(undefined)], ['', '']);

// ---- 性能：全片 6 万条、默认极慢档（20 秒/屏）不能退化 ----
{
  const big = [];
  for (let i = 0; i < 60000; i++) big.push(D(i * 0.5, '弹幕' + (i % 50)));
  const t0 = performance.now();
  const out = dedupeOnScreen(big, 20);
  const ms = performance.now() - t0;
  check('6 万条：同屏内每种文本只留一条', new Set(texts(out)).size, 50);
  console.log(`      （6 万条去重耗时 ${ms.toFixed(1)} ms，保留 ${out.length} 条）`);
  if (ms > 2000) { console.error('FAIL  6 万条去重超过 2 秒'); failed++; }
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
