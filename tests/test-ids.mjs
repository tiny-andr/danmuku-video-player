#!/usr/bin/env node
// DOM 测试钩子静态检查（T5）：data-testid 清单、静态唯一性、动态挂载片段、最小 aria。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML = resolve(HERE, '..', 'src', 'index.html');
const src = readFileSync(HTML, 'utf8');
const markAt = src.indexOf('<script src="vendor/artplayer.js">');
const markup = markAt > 0 ? src.slice(0, markAt) : src;

function extractFn(text, name) {
  const needle = 'function ' + name + '(';
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`index.html 找不到 function ${name}()`);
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

let failed = 0;
function ok(label, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail ? ' :: ' + detail : ''}`);
  if (!cond) failed++;
}

const STATIC_IDS = [
  'toolbar.open-video', 'toolbar.open-folder', 'toolbar.playlist', 'toolbar.settings',
  'chip.video', 'chip.danmaku', 'stage', 'placeholder', 'resume.continue',
  'toast.stack', 'playlist.panel', 'playlist.list', 'playlist.close',
  'settings.mask', 'settings.close', 'settings.autostart', 'settings.version',
  'settings.update-status', 'settings.update-check', 'settings.update-install', 'settings.update-skip',
  'update.dialog', 'update.now', 'update.later', 'update.skip', 'update.close', 'update.error',
  'subtitle.panel', 'subtitle.close', 'subtitle.list', 'subtitle.count', 'subtitle.size',
  'subtitle.colors', 'subtitle.outline', 'subtitle.delay', 'subtitle.reset',
  'audio.panel', 'audio.close', 'audio.list',
  'block.panel', 'block.enabled', 'block.dedupe', 'block.words', 'block.close',
  'density.panel', 'density.range', 'density.stat', 'density.close',
  'control.subtitle-entry', 'control.audio-entry', 'control.block-entry',
];
for (const id of STATIC_IDS) {
  ok(`静态 HTML 含 data-testid="${id}"`, markup.includes(`data-testid="${id}"`), '缺失');
}

// 静态 HTML 内的 data-testid 字面量不能重复（动态列表项/轨道项不在静态 HTML 里）
const seen = new Map();
for (const m of markup.matchAll(/data-testid="([^"]+)"/g)) {
  seen.set(m[1], (seen.get(m[1]) || 0) + 1);
}
const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([k, n]) => `${k}x${n}`);
ok('静态 HTML 的 data-testid 字面量不重复', dups.length === 0, dups.join(', '));

// 动态挂载片段
const dyn = {
  mountFitControl: ['control.fit'],
  mountStopControl: ['control.stop'],
  mountNextControl: ['control.next'],
  mountLoopSetting: ['control.loop'],
  mountDensityControl: ['control.density-entry'],
  refreshAudioMenu: ['track.audio.item', 'data-track-id'],
  refreshSubtitleMenu: ['track.subtitle.item', 'data-track-id'],
  renderPlaylist: ['playlist.item', 'data-ep-index'],
};
for (const [fn, needles] of Object.entries(dyn)) {
  const body = extractFn(src, fn);
  for (const n of needles) ok(`${fn} 含 ${n}`, body.includes(n), '缺失');
}

// aria：toast live region
{
  const tag = (src.match(/<div[^>]*id="toastStack"[^>]*>/) || [''])[0];
  ok('#toastStack 带 aria-live="polite"', /aria-live="polite"/.test(tag), tag);
}
// aria：颜色按钮
{
  const at = markup.indexOf('id="subColors"');
  const block = markup.slice(at, at + 1200);
  ok('颜色按钮含 aria-label 字幕颜色 白色/黄色/青色',
    block.includes('aria-label="字幕颜色 白色"') && block.includes('aria-label="字幕颜色 黄色"') && block.includes('aria-label="字幕颜色 青色"'));
  const colorBtns = block.match(/<button[^>]*class="sub-color"[^>]*>/g) || [];
  ok('三个颜色按钮都有 aria-label', colorBtns.length >= 3 && colorBtns.every((b) => /aria-label="[^"]+"/.test(b)), colorBtns.join(' | '));
}
// aria：关闭按钮
for (const id of ['densityClose', 'blockClose', 'audioClose', 'subtitleClose', 'plClose', 'settingsClose', 'updateClose']) {
  const tag = (src.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`)) || [''])[0];
  ok(`关闭按钮 #${id} 有 aria-label`, /aria-label="[^"]+"/.test(tag), tag);
}
// 面板 role/aria
for (const id of ['densityPanel', 'blockPanel', 'audioPanel', 'subtitlePanel']) {
  const tag = (markup.match(new RegExp(`<div[^>]*id="${id}"[^>]*>`)) || [''])[0];
  ok(`面板 #${id} 有 role="dialog" aria-modal="true" aria-label`, /role="dialog"/.test(tag) && /aria-modal="true"/.test(tag) && /aria-label="[^"]+"/.test(tag), tag);
}
ok('index.html 不含 onclick= 内联事件', !src.includes('onclick='));

console.log(failed ? `\n${failed} FAILED test-ids` : '\nPASS test-ids');
process.exit(failed ? 1 : 0);
