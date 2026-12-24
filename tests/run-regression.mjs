#!/usr/bin/env node
// 回归汇总（T9）：顺序跑既有 11 个 Node 回归 + 新增静态/mock 单测，逐项打印 PASS/FAIL。
// 任一失败退出 1。既有的 test:lanes 依赖 MSVC/Windows SDK，本脚本照常调用并如实报告结果。

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = [
  'tests/installer-filename.mjs',
  'tests/danmaku-dedupe.mjs',
  'tests/danmaku-seek.mjs',
  'tests/loop-mode.mjs',
  'tests/next-control.mjs',
  'tests/folder-autoplay.mjs',
  'tests/subtitle-panel.mjs',
  'tests/native-lanes.mjs',
  'tests/native-clock.mjs',
  'tests/native-timeline.mjs',
  'tests/native-trace.mjs',
  'tests/mpv-fullscreen.mjs',
  'tests/native-danmaku.mjs',
  'tests/updater-ui.mjs',
  'tests/test-mode-gate.mjs',
  'tests/test-ids.mjs',
  'tests/mock-mpv.mjs',
];

const results = [];
for (const t of TESTS) {
  const started = Date.now();
  const args = t.endsWith('native-trace.mjs') ? [t, '--selftest'] : [t];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 180000 });
  const ok = r.status === 0;
  const elapsed = Date.now() - started;
  results.push({ t, ok, status: r.status, elapsed });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${t}  (${elapsed}ms${ok ? '' : `, exit=${r.status}`})`);
  if (!ok) {
    const tail = ((r.stdout || '') + '\n' + (r.stderr || '')).trim().split('\n').slice(-12).join('\n');
    console.log(tail);
  }
}
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n回归汇总：${passed}/${results.length} PASS，${failed} FAIL`);
process.exit(failed ? 1 : 0);
