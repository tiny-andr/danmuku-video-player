#!/usr/bin/env node
// 循环方式决策的回归测试（npm run test:loop）。
//
// 做法和 tests/audio-plan.mjs 一样：直接从 src/index.html 里把 `isLoopMode` /
// `nextEpisodeIndex` 两个纯函数源码抠出来，在同一个 Function 作用域里 eval 后跑断言。
// 测的是真实代码而不是副本 —— 改了 index.html 测试立刻跟着变。
//
// 防的回归：
//   1) 旧行为是「播完最后一集就停」。列表循环必须回到第一集，而不是什么都不做。
//   2) 随机播放不能挑回当前集（那等于单集循环，用户会以为随机没生效）。
//   3) 没有播放列表 / 当前片不在列表里时必须返回 -1（调用方据此原地重播），
//      不能返回 0 去播列表第一集 —— 那会莫名其妙换片。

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
  if (at < 0) throw new Error(`index.html 里找不到 ${name}()：循环决策没有被抽成可测的纯函数`);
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

const NAMES = ['isLoopMode', 'nextEpisodeIndex', 'manualNextIndex'];
const body = NAMES.map((n) => extractFn(src, n)).join('\n');
const { isLoopMode, nextEpisodeIndex, manualNextIndex } = new Function(`${body}\nreturn { ${NAMES.join(', ')} };`)();

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(52)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

// ---- 白名单 ----
check('isLoopMode(list)', isLoopMode('list'), true);
check('isLoopMode(one)', isLoopMode('one'), true);
check('isLoopMode(shuffle)', isLoopMode('shuffle'), true);
check('isLoopMode(off) 不是档位', isLoopMode('off'), false);
check('isLoopMode(undefined)', isLoopMode(undefined), false);

// ---- 列表循环：顺序 + 末集回到第一集 ----
check('列表循环 第 1 集 → 第 2 集', nextEpisodeIndex('list', 0, 3, 0), 1);
check('列表循环 中间一集 → 下一集', nextEpisodeIndex('list', 1, 3, 0), 2);
check('列表循环 最后一集 → 回到第一集（旧行为是停）', nextEpisodeIndex('list', 2, 3, 0), 0);
check('列表循环 只有一集 → 还是这一集（调用方重播）', nextEpisodeIndex('list', 0, 1, 0), 0);

// ---- 单集循环 ----
check('单集循环 永远还是当前集', nextEpisodeIndex('one', 1, 5, 0), 1);
check('单集循环 末集也不换集', nextEpisodeIndex('one', 4, 5, 0), 4);

// ---- 随机播放（rnd 是函数：测试里给确定值，生产里传 Math.random）----
{
  const others = [];
  for (let i = 0; i < 200; i++) {
    const pick = nextEpisodeIndex('shuffle', 2, 5, () => (i % 10) / 10);
    if (pick === 2) failed++;
    others.push(pick);
  }
  check('随机播放 从不挑回当前集', others.every((p) => p !== 2), true);
  check('随机播放 只会落在列表范围内', others.every((p) => p >= 0 && p < 5), true);
  check('随机播放 覆盖除当前集外的每一集', [...new Set(others)].sort().join(','), '0,1,3,4');
  check('随机播放 rnd=0 → 第一候选', nextEpisodeIndex('shuffle', 2, 5, () => 0), 0);
  check('随机播放 rnd≈1 → 最后一集', nextEpisodeIndex('shuffle', 2, 5, () => 0.999999), 4);
  check('随机播放 rnd 越界(1) 也不出范围', nextEpisodeIndex('shuffle', 2, 5, () => 1), 0);
  check('随机播放 rnd=NaN 也不出范围', nextEpisodeIndex('shuffle', 2, 5, () => NaN), 0);
  check('随机播放 当前集是第 0 集', nextEpisodeIndex('shuffle', 0, 3, () => 0.5), 2);
  check('随机播放 当前集是末集', nextEpisodeIndex('shuffle', 2, 3, () => 0.5), 1);
  check('随机播放 只有一集 → 还是这一集', nextEpisodeIndex('shuffle', 0, 1, () => 0.3), 0);
  // 真的随机源：1000 次都不能挑回当前集（不能靠"大概率"蒙对）
  let selfPicks = 0;
  for (let i = 0; i < 1000; i++) if (nextEpisodeIndex('shuffle', 1, 4, Math.random) === 1) selfPicks++;
  check('随机播放 真随机源 1000 次零次自挑', selfPicks, 0);
}

// ---- 没有列表 / 当前片不在列表里：一律 -1（原地重播） ----
check('空列表 → -1', nextEpisodeIndex('list', 0, 0, 0), -1);
check('当前片不在列表里(cur=-1) → -1', nextEpisodeIndex('list', -1, 3, 0), -1);
check('cur 越界 → -1', nextEpisodeIndex('list', 3, 3, 0), -1);
check('len 非数字 → -1', nextEpisodeIndex('list', 0, undefined, 0), -1);

// ---- 未知档位按默认（列表循环）走 ----
check('未知档位 → 按列表循环', nextEpisodeIndex('off', 2, 3, 0), 0);
check('undefined 档位 → 按列表循环', nextEpisodeIndex(undefined, 0, 3, 0), 1);

// ---- 手动「下一集」：列表顺序，单集循环也真的换片，随机不含当前集 ----
check('手动列表 第 1 集 → 第 2 集', manualNextIndex('list', 0, 3, 0), 1);
check('手动列表 末集 → 回到第一集', manualNextIndex('list', 2, 3, 0), 0);
check('手动单集循环 也真的换到下一集', manualNextIndex('one', 1, 5, 0), 2);
check('手动单集循环 末集 → 回到第一集', manualNextIndex('one', 4, 5, 0), 0);
check('手动随机 rnd=0 → 第一候选', manualNextIndex('shuffle', 2, 5, () => 0), 0);
check('手动随机 rnd≈1 → 最后一集', manualNextIndex('shuffle', 2, 5, () => 0.999999), 4);
check('手动随机 不挑回当前集', manualNextIndex('shuffle', 2, 5, () => 0.5) !== 2, true);
check('手动未知档位 → 按列表顺序', manualNextIndex('off', 0, 3, 0), 1);
check('手动 只有一集 → -1', manualNextIndex('list', 0, 1, 0), -1);
check('手动 空列表 → -1', manualNextIndex('list', 0, 0, 0), -1);
check('手动 当前片不在列表里 → -1', manualNextIndex('list', -1, 3, 0), -1);
check('手动 cur 越界 → -1', manualNextIndex('list', 3, 3, 0), -1);

// ---- 设置存档：mpv 版在旧 v5（只有 fit）上升 v6 加 loop，并兼容 main 的带 loop v5 ----
{
  const isFitModeSrc = extractFn(src, 'isFitMode');
  const isFitMode = new Function(`${isFitModeSrc}\nreturn isFitMode;`)();
  const loadSrc = extractFn(src, 'loadAppSettings');
  const saveSrc = extractFn(src, 'saveAppSettings');
  const mk = (raw) => {
    const store = { value: raw, writes: [] };
    const localStorage = {
      getItem() { return store.value; },
      setItem(_k, v) { store.writes.push(JSON.parse(v)); store.value = v; },
    };
    const appSettings = { fit: 'contain', loop: 'list' };
    const api = new Function(
      'localStorage', 'appSettings', 'SETTINGS_KEY', 'SETTINGS_VER', 'isFitMode', 'isLoopMode',
      `${isFitModeSrc}\n${loadSrc}\n${saveSrc}\nreturn { load: loadAppSettings, save: saveAppSettings };`
    )(localStorage, appSettings, 'bplayer_settings', 6, isFitMode, isLoopMode);
    return { store, appSettings, api };
  };
  const load = (raw) => { const t = mk(raw); t.api.load(); return t.appSettings; };
  check('v6 读 fit + loop', load(JSON.stringify({ fit: 'cover', loop: 'shuffle', ver: 6 })), { fit: 'cover', loop: 'shuffle' });
  check('main 的 v5 带 loop 也保留', load(JSON.stringify({ fit: 'fill', loop: 'one', ver: 5 })), { fit: 'fill', loop: 'one' });
  check('mpv 旧 v5 只有 fit → loop 默认列表', load(JSON.stringify({ fit: 'cover', ver: 5 })), { fit: 'cover', loop: 'list' });
  check('v4 只有 fit → loop 默认列表', load(JSON.stringify({ fit: 'fill', ver: 4 })), { fit: 'fill', loop: 'list' });
  check('坏 loop 回落默认', load(JSON.stringify({ fit: 'cover', loop: 'off', ver: 6 })), { fit: 'cover', loop: 'list' });
  check('坏 fit 回落默认', load(JSON.stringify({ fit: 'stretch', loop: 'one', ver: 6 })), { fit: 'contain', loop: 'one' });
  check('损坏 JSON 全部默认', load('{bad'), { fit: 'contain', loop: 'list' });
  {
    const t = mk('{}');
    t.appSettings.fit = 'cover';
    t.appSettings.loop = 'shuffle';
    t.api.save();
    check('保存写 fit + loop + ver 6', t.store.writes.at(-1), { fit: 'cover', loop: 'shuffle', ver: 6 });
  }
}

console.log(failed ? `\n${failed} 条断言失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
