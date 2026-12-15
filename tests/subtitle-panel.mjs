#!/usr/bin/env node
// 字幕样式面板与存档的回归测试（npm run test:subtitle）。
//
// 从 src/index.html 抠真实函数和常量来跑，不复制实现：
//   - main 的最终交互是「改动即保存」，没有保存按钮、位置选项和未保存预览；
//   - 字号/颜色/描边/重置都要立即落盘，延时仍然永不落盘；
//   - 存档只写 size/color/outline/ver，旧 v2 里的 position 必须被忽略；
//   - mpv 文本字幕固定 5% 底边内缩（sub-pos=95），位图仍固定 100。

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

function mustMatch(re, what) {
  const m = src.match(re);
  if (!m) throw new Error(`index.html 里找不到 ${what}`);
  return m[0];
}

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(52)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

// ---- 面板静态契约：与 main 最终版一致 ----
const panelStart = src.indexOf('<div class="block-panel" id="subtitlePanel"');
const panelEnd = src.indexOf('<aside class="playlist"', panelStart);
if (panelStart < 0 || panelEnd < 0) throw new Error('找不到字幕面板 HTML 区段');
const panel = src.slice(panelStart, panelEnd);

check('字幕面板没有保存按钮', panel.includes('id="subSave"'), false);
check('字幕面板没有位置单选框', panel.includes('id="subPosInside"') || panel.includes('id="subPosBelow"'), false);
check('字幕面板没有位置行文案', panel.includes('>位置<'), false);
check('字幕面板没有两层说明 footer', panel.includes('block-foot'), false);
check('字幕面板只有重置一个操作按钮', (panel.match(/class="sub-btn/g) || []).length, 1);
check('重置按钮仍在', panel.includes('id="subReset"'), true);
check('全文件不再有 .sub-btn.primary 样式', src.includes('.sub-btn.primary'), false);
check('全文件不再有 resetSubtitleStylePreview', src.includes('resetSubtitleStylePreview'), false);
check('全文件不再有 subSave 绑定', src.includes('subSave'), false);
check('全文件不再有 subPos 绑定', src.includes('subPos'), false);
const refreshMpvMenusBody = extractFn(src, 'refreshMpvMenus');
check('字幕菜单外挂排在前面（对齐 main）',
  refreshMpvMenusBody.includes('if (external) extItems.push(item); else embItems.push(item);') &&
  refreshMpvMenusBody.includes('subItems = extItems.concat(embItems);'), true);
check('自动挂字幕使用 main 优先级',
  refreshMpvMenusBody.includes('var auto = pickAutoSubtitle(mpvSubList);'), true);

// ---- 真实样式纯函数 / 面板绑定 ----
const decls = [
  mustMatch(/var SUB_STYLE_KEY = [^;]+;/, 'SUB_STYLE_KEY'),
  mustMatch(/var SUB_STYLE_VER = [^;]+;/, 'SUB_STYLE_VER'),
  mustMatch(/var SUB_SIZE_STEPS = [^;]+;/, 'SUB_SIZE_STEPS'),
  mustMatch(/var SUB_COLORS = [^;]+;/, 'SUB_COLORS'),
  mustMatch(/var SUB_DELAY_LIMIT = [^;]+;/, 'SUB_DELAY_LIMIT'),
  mustMatch(/var SUB_SIZE_V1_MAP = [^;]+;/, 'SUB_SIZE_V1_MAP'),
].join('\n');
const styleFns = ['defaultSubStyle', 'isSubSize', 'isSubColor', 'loadSubStyle', 'saveSubStyle', 'bindSubtitleStylePanel']
  .map((n) => extractFn(src, n)).join('\n');

class FakeElement {
  constructor(id, attrs = {}) {
    this.id = id;
    this.value = '';
    this.checked = false;
    this.attrs = attrs;
    this.listeners = {};
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  fire(type) { if (this.listeners[type]) this.listeners[type].call(this); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
}

function makeHarness(storage) {
  const calls = { apply: 0, refresh: 0, save: 0, delayPush: 0, subDelay: [], toast: [] };
  const el = {
    subSize: new FakeElement('subSize'),
    subOutline: new FakeElement('subOutline'),
    subDelay: new FakeElement('subDelay'),
    subReset: new FakeElement('subReset'),
  };
  el.subSize.value = '32';
  el.subDelay.value = '0';
  const colors = ['#ffffff', '#ffff00', '#00ffff'].map((c) => new FakeElement('', { 'data-color': c }));
  const doc = {
    querySelectorAll(sel) {
      if (sel === '#subColors .sub-color') return colors;
      throw new Error('意外的选择器: ' + sel);
    },
  };
  function $(id) {
    if (!el[id]) throw new Error('面板绑定了已删除的控件: ' + id);
    return el[id];
  }
  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); calls.save++; },
  };
  const body = decls + '\nvar subStyle = { size: 32, color: "#ffffff", outline: false };\n' +
    styleFns + '\nreturn { loadSubStyle: loadSubStyle, saveSubStyle: saveSubStyle, ' +
    'bindSubtitleStylePanel: bindSubtitleStylePanel, getStyle: function () { return subStyle; }, ' +
    'setStyle: function (v) { subStyle = v; } };';
  const api = new Function(
    '$', 'document', 'localStorage', 'applySubtitleStyle', 'refreshSubStyleControls',
    'pushMpvSubtitleStyle', 'setSubDelay', 'toast', body
  )(
    $, doc, localStorage,
    () => { calls.apply++; },
    () => { calls.refresh++; },
    () => { calls.delayPush++; },
    (ms) => { calls.subDelay.push(ms); },
    (msg) => { calls.toast.push(msg); }
  );
  return { api, calls, el, colors };
}

function readStyle(storage) {
  const raw = storage.get('bplayer_subtitle_style');
  return raw ? JSON.parse(raw) : null;
}

{
  const storage = new Map();
  const h = makeHarness(storage);
  h.api.bindSubtitleStylePanel();
  check('绑定初始化刷新控件', h.calls.refresh, 1);

  h.el.subSize.value = '44';
  h.el.subSize.fire('change');
  check('字号 change 立即生效', h.api.getStyle().size, 44);
  check('字号 change 立即落盘', readStyle(storage), { size: 44, color: '#ffffff', outline: false, ver: 2 });

  const yellow = h.colors.find((c) => c.getAttribute('data-color') === '#ffff00');
  yellow.fire('click');
  check('颜色点击立即生效', h.api.getStyle().color, '#ffff00');
  check('颜色点击立即落盘', readStyle(storage).color, '#ffff00');
  check('颜色点击后刷新高亮', h.calls.refresh >= 2, true);

  h.el.subOutline.checked = true;
  h.el.subOutline.fire('change');
  check('描边 change 立即生效', h.api.getStyle().outline, true);
  check('描边 change 立即落盘', readStyle(storage).outline, true);

  const savedBeforeDelay = storage.get('bplayer_subtitle_style');
  const saveCallsBeforeDelay = h.calls.save;
  h.el.subDelay.value = '2.5';
  h.el.subDelay.fire('input');
  h.el.subDelay.fire('change');
  check('延时 input 仍下发预览', h.calls.subDelay, [2500]);
  check('延时 change 只推 mpv 属性', h.calls.delayPush, 1);
  check('延时永不写 localStorage', storage.get('bplayer_subtitle_style'), savedBeforeDelay);
  check('延时操作不触发保存', h.calls.save, saveCallsBeforeDelay);

  h.el.subReset.fire('click');
  check('重置恢复默认字号', h.api.getStyle().size, 32);
  check('重置恢复默认颜色', h.api.getStyle().color, '#ffffff');
  check('重置恢复默认描边', h.api.getStyle().outline, false);
  check('重置立即落盘', readStyle(storage), { size: 32, color: '#ffffff', outline: false, ver: 2 });
  check('重置提示新文案', h.calls.toast, ['已恢复默认样式']);
  check('存档从不带 position 字段', storage.get('bplayer_subtitle_style').includes('position'), false);
}

// ---- 存档读取：旧版带 position 也不进入运行时状态 ----
{
  const storage = new Map([['bplayer_subtitle_style', JSON.stringify({
    ver: 2, size: 44, color: '#00ffff', outline: true, position: 'below',
  })]]);
  const h = makeHarness(storage);
  const style = h.api.loadSubStyle();
  check('v2 存档保留字号/颜色/描边', style, { size: 44, color: '#00ffff', outline: true });
  check('v2 存档忽略旧 position', Object.prototype.hasOwnProperty.call(style, 'position'), false);
}
{
  const storage = new Map([['bplayer_subtitle_style', JSON.stringify({
    ver: 1, size: 18, color: '#ffff00', outline: true, position: 'below',
  })]]);
  const h = makeHarness(storage);
  check('v1 存档字号按档位迁移', h.api.loadSubStyle(), { size: 32, color: '#ffff00', outline: true });
}
{
  const storage = new Map([['bplayer_subtitle_style', '{broken']]);
  const h = makeHarness(storage);
  check('损坏存档回落完整默认值', h.api.loadSubStyle(), { size: 32, color: '#ffffff', outline: false });
}
{
  const storage = new Map();
  const h = makeHarness(storage);
  h.api.setStyle({ size: 38, color: '#ffff00', outline: true });
  h.api.saveSubStyle();
  check('saveSubStyle 只写四项', readStyle(storage), { size: 38, color: '#ffff00', outline: true, ver: 2 });
  check('saveSubStyle 不写 position', 'position' in readStyle(storage), false);
}

// ---- mpv 属性换算：文本固定 5% 内缩，位图仍固定 100 ----
const ratioDecl = mustMatch(/var MPV_SUB_BOTTOM_RATIO = [^;]+;/, 'MPV_SUB_BOTTOM_RATIO');
const posFn = extractFn(src, 'mpvSubPosPercent');
const posAt = new Function(`${ratioDecl}\n${posFn}\nreturn mpvSubPosPercent();`)();
check('文本字幕 sub-pos 固定 95（5% 内缩）', posAt, 95);
check('不再依赖画面高度/旧 12px 常量', src.includes('MPV_SUB_POS_INSET'), false);
check('位图字幕仍固定 100', src.includes('mpvSubIsImage() ? 100 : mpvSubPosPercent()'), true);

// ---- 自动挂载优先级：外挂 > 内嵌 default > 唯一文本轨 > 位图兜底 > 不选 ----
{
  const imgDecl = mustMatch(/var MPV_IMAGE_SUB_CODECS = [^;]+;/, 'MPV_IMAGE_SUB_CODECS');
  const pickFns = extractFn(src, 'mpvSubIsImageCodec') + '\n' + extractFn(src, 'pickAutoSubtitle');
  const pick = new Function(`${imgDecl}\n${pickFns}\nreturn pickAutoSubtitle;`)();
  const pgs = (id, extra = {}) => ({ id, codec: 'hdmv_pgs_subtitle', ...extra });
  const srt = (id, extra = {}) => ({ id, codec: 'subrip', ...extra });
  const ext = srt(9, { 'external-filename': 'D:/movie/foo.ass' });
  check('自动挂：外挂排在 track-list 末尾也优先', pick([pgs(1, { default: true }), srt(2), ext]), ext);
  check('自动挂：没有外挂时选内嵌 default', pick([srt(2), pgs(1, { default: true })]), pgs(1, { default: true }));
  check('自动挂：文本与位图都标 default 时先选文本（对齐 main，不按 track-list 顺序）',
    pick([pgs(1, { default: true }), srt(2, { default: true })]), srt(2, { default: true }));
  check('自动挂：无 default 的唯一文本轨', pick([pgs(1), srt(2), pgs(3)]), srt(2));
  check('自动挂：多条未标默认文本轨不替用户选', pick([srt(2), srt(3)]), null);
  check('自动挂：无文本轨时位图兜底', pick([pgs(1), pgs(2)]), pgs(1));
  check('自动挂：空列表不选', pick([]), null);
}

// ---- 手动令牌：用户亲手选过字幕（或关闭）后，自动挂载不许覆盖 ----
{
  const openBody = extractFn(src, 'mpvOpenVideoAsync');
  const dropBody = extractFn(src, 'addDroppedSubtitle');
  const menuBody = refreshMpvMenusBody;
  const subMenuBody = extractFn(src, 'refreshSubtitleMenu');
  check('手动令牌声明在外层，能与关闭抑制一起在换片复位',
    src.includes('var subtitleManual = false;') &&
    openBody.includes('subtitleAutoSuppressed = false;') &&
    openBody.includes('subtitleManual = false;'), true);
  check('自动挂载同时受手动令牌与关闭抑制约束',
    menuBody.includes('!subtitleAutoSuppressed && !subtitleManual && mpvSubList.length'), true);
  check('mpv 预选不符合 main 优先级时自动改选',
    menuBody.includes('if (String(auto.id) !== String(selId))') &&
    menuBody.includes('mb.setSid(auto.id);'), true);
  check('没有符合优先级的轨时关闭 mpv 的擅自预选',
    menuBody.includes('} else if (selSub) {') &&
    menuBody.includes('mb.setSid(null);'), true);
  check('菜单点选手动字幕会置位令牌（即使 addSub 生效前 selected 仍为空）',
    subMenuBody.includes('subtitleManual = true;') &&
    subMenuBody.indexOf('subtitleManual = true;') > subMenuBody.indexOf('item.addEventListener'), true);
  check('拖入字幕文件同样置位手动令牌', dropBody.includes('subtitleManual = true;'), true);
}

// ---- 设置弹窗：与 main 一致，不留旧版说明/页脚（用户看到的只能是勾选项+版本） ----
{
  const maskStart = src.indexOf('class="settings-mask"');
  const maskEnd = src.indexOf('<script', maskStart);
  const modal = maskStart >= 0 && maskEnd > maskStart ? src.slice(maskStart, maskEnd) : '';
  check('设置弹窗无旧版说明与 mpv 页脚', !modal.includes('settings-desc') && !modal.includes('settings-foot'), true);
  check('设置弹窗不残留旧版说明样式', !src.includes('.settings-desc') && !src.includes('.settings-foot'), true);
  check('设置弹窗只有开机自启复选框与版本', modal.includes('id="optAutostart"') && modal.includes('id="settingsVer"'), true);
}

if (failed) {
  console.error(`\n${failed} 项未通过`);
  process.exit(1);
}
console.log('\n全部通过');
