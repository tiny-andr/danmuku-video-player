#!/usr/bin/env node
// 「打开文件夹后自动从第一集开播」的决策测试（npm run test:folder）。
//
// 做法和 tests/loop-mode.mjs 一样：直接从 src/index.html 里把 `folderStartIndex`
// 纯函数源码抠出来 eval 后跑断言 —— 测的是真实代码，不是副本。
//
// 防的回归：
//   1) 空目录 / 扫描失败不能返回 0：那会让调用方去播 episodes[0] = undefined，
//      表现为「打开了空文件夹却报错/黑屏」，正确行为是只显示空列表、不进播放态。
//   2) 有剧集必须返回 0（第一集），不能返回 -1 —— 那就退回旧行为「等用户点」。
//   3) 越界/坏数据（非数组）不能被当成有剧集。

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
  if (at < 0) throw new Error(`index.html 里找不到 ${name}()：自动开播决策没被抽成可测的纯函数`);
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

const { folderStartIndex } = new Function(
  `${extractFn(src, 'folderStartIndex')}\nreturn { folderStartIndex };`
)();

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(46)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

// ---- 有剧集：从第一集开始 ----
check('单集文件夹 → 第 0 集', folderStartIndex([{ path: 'a.mp4' }]), 0);
check('三集文件夹 → 第 0 集', folderStartIndex([{ path: 'a' }, { path: 'b' }, { path: 'c' }]), 0);

// ---- 空 / 缺数据：不进播放态（-1） ----
check('空数组 → -1（只显示空列表）', folderStartIndex([]), -1);
check('null → -1', folderStartIndex(null), -1);
check('undefined → -1', folderStartIndex(undefined), -1);

console.log(failed ? `\n${failed} 条断言失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
