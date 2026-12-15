#!/usr/bin/env node
// 控制栏「下一集」按钮的接线与状态回归测试（npm run test:next）。
//
// 和 loop-mode.mjs 一样，从 src/index.html 抠真实源码跑，不复制一份实现：
//   - 用一个最小假 DOM 真跑 mountNextControl / refreshNextControl；
//   - 验证按钮位置（播放/暂停右边）、禁用态、点击不穿透、状态刷新；
//   - 验证挂载点、control 事件刷新、renderPlaylist 刷新、手动入口的接线还在。
//
// 防的回归：
//   1) 按钮只在创建时算一次可用性，换集/清空列表后一直停在旧状态；
//   2) 禁用时点击仍触发换集，或者点击冒泡到播放器触发暂停；
//   3) 手动下一集误用 nextEpisodeIndex：单集循环下原地重播，按钮像没生效。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML = resolve(HERE, '..', 'src', 'index.html');
const src = readFileSync(HTML, 'utf8');

function extractFn(text, name) {
  const needle = 'function ' + name + '(';
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`index.html 里找不到 ${name}()`);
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

const iconMatch = src.match(/var NEXT_ICON = ([\s\S]*?);\r?\n/);
if (!iconMatch) throw new Error('index.html 里找不到 NEXT_ICON');
const FNS = ['refreshNextControl', 'mountNextControl'];
const body = `var NEXT_ICON = ${iconMatch[1]};\n` + FNS.map((n) => extractFn(src, n)).join('\n') +
  `\nreturn { ${FNS.join(', ')} };`;

class FakeClassList {
  constructor(el) { this.el = el; }
  contains(c) { return this.el._classes.has(c); }
  add(c) { this.el._classes.add(c); }
  remove(c) { this.el._classes.delete(c); }
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : !!force;
    if (on) this.add(c); else this.remove(c);
    return on;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.title = '';
    this.innerHTML = '';
    this._classes = new Set();
    this.classList = new FakeClassList(this);
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
  }
  get className() { return Array.from(this._classes).join(' '); }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
    this.classList = new FakeClassList(this);
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.children;
    const i = list.indexOf(this);
    return i >= 0 && i + 1 < list.length ? list[i + 1] : null;
  }
  appendChild(el) {
    if (el.parentNode) el.parentNode.removeChild(el);
    el.parentNode = this;
    this.children.push(el);
    return el;
  }
  removeChild(el) {
    const i = this.children.indexOf(el);
    if (i >= 0) { this.children.splice(i, 1); el.parentNode = null; }
    return el;
  }
  insertBefore(el, ref) {
    if (!ref) return this.appendChild(el);
    const i = this.children.indexOf(ref);
    if (i < 0) return this.appendChild(el);
    if (el.parentNode) el.parentNode.removeChild(el);
    el.parentNode = this;
    const at = this.children.indexOf(ref);
    this.children.splice(at, 0, el);
    return el;
  }
  querySelector(sel) {
    if (sel.charAt(0) !== '.') return null;
    const cls = sel.slice(1);
    for (const el of this.children) if (el.classList.contains(cls)) return el;
    return null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, fn) {
    (this.listeners[type] || (this.listeners[type] = [])).push(fn);
  }
  click() {
    const ev = { stopped: false, stopPropagation() { this.stopped = true; } };
    for (const fn of this.listeners.click || []) fn(ev);
    return ev;
  }
}

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(54)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

const created = [];
const document = {
  createElement(tag) { const el = new FakeElement(tag); created.push(el); return el; },
  querySelector() { return null; },
};
function $(id) { return created.find((el) => el.id === id) || null; }

const box = new FakeElement('div');
const play = new FakeElement('div');
play.className = 'art-control art-control-playAndPause';
const volume = new FakeElement('div');
volume.className = 'art-control art-control-volume';
box.appendChild(play);
box.appendChild(volume);
const art = { template: { $controlsLeft: box } };

let available = false;
let nextCalls = 0;
const win = {
  __BplayerNextState: function () { return { available: available }; },
  __BplayerNextEpisode: function () { nextCalls++; return true; },
};
const api = new Function('window', 'document', '$', 'art', body)(win, document, $, art);

// ---- 挂载：播放/暂停右边、可用性初始化 ----
api.mountNextControl();
const btn = $('ctlNext');
check('挂载出 #ctlNext', !!btn, true);
check('按钮带原生控制栏类名', btn.classList.contains('art-control') && btn.classList.contains('art-control-next'), true);
check('按钮在播放/暂停右边、音量左边', box.children.indexOf(btn), box.children.indexOf(play) + 1);
check('按钮 title', btn.title, '下一集');
check('按钮 aria-label', btn.attributes['aria-label'], '下一集');
check('按钮 role=button', btn.attributes.role, 'button');
check('图标包含三角形和竖条', btn.innerHTML.includes('<path') && btn.innerHTML.includes('<rect'), true);
check('单集/无列表时初始置灰', btn.classList.contains('is-disabled'), true);
check('单集/无列表时 aria-disabled=true', btn.attributes['aria-disabled'], 'true');
api.mountNextControl();
check('重复挂载不重复插按钮', box.children.length, 3);

// ---- 置灰时点击：吞掉事件、不换集 ----
let ev = btn.click();
check('点击总是阻止冒泡（不穿透到暂停）', ev.stopped, true);
check('置灰时点击不触发换集', nextCalls, 0);

// ---- 状态刷新：多集可用 → 点击换集 → 再置灰 ----
available = true;
api.refreshNextControl();
check('多集时取消置灰', btn.classList.contains('is-disabled'), false);
check('多集时 aria-disabled=false', btn.attributes['aria-disabled'], 'false');
ev = btn.click();
check('可用时点击触发手动下一集', nextCalls, 1);
check('可用时点击同样阻止冒泡', ev.stopped, true);

available = false;
api.refreshNextControl();
check('播完/停止后刷新回到置灰', btn.classList.contains('is-disabled'), true);
btn.click();
check('重新置灰后点击不再换集', nextCalls, 1);

// ---- 状态源缺失：宁可置灰，不能报错 ----
const savedState = win.__BplayerNextState;
delete win.__BplayerNextState;
available = true;
api.refreshNextControl();
check('没有状态源时按不可用处理', btn.classList.contains('is-disabled'), true);
win.__BplayerNextState = savedState;

// ---- 没有播放/暂停按钮可定位时：至少退化为追加到左组 ----
{
  const box2 = new FakeElement('div');
  const art2 = { template: { $controlsLeft: box2 } };
  const localCreated = [];
  const doc2 = {
    createElement(tag) { const el = new FakeElement(tag); localCreated.push(el); return el; },
    querySelector() { return null; },
  };
  const $2 = (id) => localCreated.find((el) => el.id === id) || null;
  const win2 = { __BplayerNextState: () => ({ available: false }) };
  const api2 = new Function('window', 'document', '$', 'art', body)(win2, doc2, $2, art2);
  api2.mountNextControl();
  check('缺少播放键时仍挂到左组末尾', box2.children.length === 1 && box2.children[0].id === 'ctlNext', true);
}

// ---- 源码接线静态检查 ----
check('createPlayer 调用了 mountNextControl', src.includes('mountNextControl();'), true);
check('control 事件显示时刷新按钮状态', src.includes("art.on('control', function (show) { if (show) refreshNextControl(); });"), true);
check('renderPlaylist 末尾刷新按钮状态', extractFn(src, 'renderPlaylist').includes('refreshNextControl();'), true);
check('暴露 __bplayerRefreshNext', src.includes('window.__bplayerRefreshNext = refreshNextControl;'), true);
check('暴露手动下一集状态源', src.includes('window.__BplayerNextState = function ()'), true);
check('暴露手动下一集入口', src.includes('window.__BplayerNextEpisode = function ()'), true);
check('手动入口读循环方式并用 manualNextIndex', src.includes('manualNextIndex(appSettings.loop, currentEpIndex, playlist.length, Math.random)'), true);
check('置灰样式存在', src.includes('.art-control.art-control-next.is-disabled'), true);

console.log(failed ? `\n${failed} 条断言失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
