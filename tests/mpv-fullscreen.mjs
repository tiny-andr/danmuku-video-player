import fs from 'node:fs';
import assert from 'node:assert/strict';
const html = fs.readFileSync('src/index.html', 'utf8');
const start = html.indexOf('var mpvFullscreenInstalled');
const end = html.indexOf('// clip-path 的 path', start);
assert(start > 0 && end > start, 'fullscreen bridge block must exist');
const code = html.slice(start, end);
function makeClassList() {
  const s = new Set();
  return { add: v => s.add(v), remove: v => s.delete(v), has: v => s.has(v), values: () => [...s] };
}
const calls = [];
const events = [];
const listeners = [];
let syncCount = 0;
const body = { classList: makeClassList() };
const doc = {
  body,
  addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  dispatchEvent(e) { events.push(e.type); return true; },};
const Element = function () {};
Element.prototype.requestFullscreen = function () { return Promise.reject(new Error('original API must be replaced')); };
const Document = function () {};
Document.prototype.exitFullscreen = function () { return Promise.reject(new Error('original API must be replaced')); };
Object.defineProperty(Document.prototype, 'fullscreenElement', { configurable: true, get() { return null; } });
Object.defineProperty(Document.prototype, 'fullscreenEnabled', { configurable: true, get() { return false; } });
Object.setPrototypeOf(doc, Document.prototype);
const Event = function (type) { this.type = type; };
const window = { __TAURI__: { core: { invoke(cmd, args) { calls.push({ cmd, args }); return Promise.resolve(); } } } };
function syncMpvRect() { syncCount++; }
const fn = new Function('window', 'Element', 'Document', 'document', 'Event', 'syncMpvRect', code + '; return installMpvFullscreen;')(window, Element, Document, doc, Event, syncMpvRect);
fn(); fn();
assert.equal(listeners.length, 1, 'install must be idempotent');
const el = new Element();
const p = el.requestFullscreen();
assert.equal(calls.length, 1);
assert.deepEqual(calls[0], { cmd: 'window_set_fullscreen', args: { fullscreen: true } });
await p;
assert.equal(doc.fullscreenElement, el);
assert.equal(doc.fullscreenEnabled, true);
assert.equal(body.classList.has('bplayer-native-fs'), true);
await doc.exitFullscreen();
assert.equal(calls[1].args.fullscreen, false);
assert.equal(doc.fullscreenElement, null);
assert.equal(body.classList.has('bplayer-native-fs'), false);
assert.equal(syncCount, 2);
assert.deepEqual(events, ['fullscreenchange', 'fullscreenchange']);
// already fullscreen: repeat request must not toggle the native window again
await el.requestFullscreen(); await doc.exitFullscreen();
const n = calls.length;
await el.requestFullscreen();
assert.equal(calls.length, n + 1);
const before = calls.length;
let prevented = false, stopped = false;
listeners[0].fn({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
await new Promise(r => setTimeout(r, 0));
assert.equal(calls[before].args.fullscreen, false);
assert.equal(prevented && stopped, true);
assert.equal(doc.fullscreenElement, null);
// non-Escape must not exit
await el.requestFullscreen();
const n2 = calls.length;
listeners[0].fn({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
assert.equal(calls.length, n2);
// exit when not fullscreen is a no-op
await doc.exitFullscreen(); await doc.exitFullscreen();
assert.equal(calls.length, n2 + 1);
console.log('mpv fullscreen bridge: PASS (' + calls.length + ' native toggles)');

// 「窗口全屏」（Artplayer 的 fullscreenWeb）只铺满应用自己的客户区，不能切 Tauri
// 原生全屏。与 1.3.6 WebView2 版一致：隐藏应用自己的 toolbar/infobar，把 stage 提到视口，
// Artplayer 自带的 .art-fullscreen-web 和 .art-controls 控制栏仍正常显示。
const webNeedle = "art.on('fullscreenWeb', function (on) {";
const webAt = html.indexOf(webNeedle);
assert(webAt > 0, 'index.html 必须注册 fullscreenWeb 处理');
const webEnd = html.indexOf('\n    });', webAt);
assert(webEnd > webAt, 'fullscreenWeb 处理结束标记缺失');
const webHandler = html.slice(webAt, webEnd + '\n    });'.length);
assert.ok(!/window_set_fullscreen/.test(webHandler), 'fullscreenWeb 不得调用 Tauri 原生全屏');
assert.match(webHandler, /classList\.add\('bplayer-web-fs'\)/, '进入窗口全屏需加 bplayer-web-fs body 类');
assert.match(webHandler, /classList\.remove\('bplayer-web-fs'\)/, '退出窗口全屏需移除 bplayer-web-fs');
assert.match(webHandler, /syncMpvRect\(\)/, '窗口全屏切换后需重算 mpv 宿主矩形');
assert.match(html, /body\.bplayer-web-fs \.toolbar,\s*body\.bplayer-web-fs \.infobar\s*\{\s*display:\s*none;\s*\}/, '窗口全屏必须隐藏应用顶栏与信息栏');
assert.match(html, /body\.bplayer-web-fs \.stage\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*width:\s*100vw;[^}]*height:\s*100vh;/s, '窗口全屏必须把 stage 铺满视口（否则被 .stage overflow 裁切）');
assert.ok(!/body\.bplayer-web-fs[^{]*\.art-(controls|bottom|control)\b[^{]*\{[^}]*display:\s*none/s.test(html), '窗口全屏不能隐藏 Artplayer 自带控制栏');
assert.ok(!/mpvWebFullscreen/.test(code), '标准全屏桥不应依赖窗口全屏状态');
assert.match(html, /i18n:\s*\{\s*\/\/[\s\S]*?'zh-cn':\s*\{/, 'Artplayer 覆盖 i18n 必须放在 zh-cn 语言下（mergeDeep 不合并顶层键）');
assert.match(html, /'Web Fullscreen':\s*'窗口全屏'/, '按钮提示应为窗口全屏');
assert.match(html, /'Exit Web Fullscreen':\s*'退出窗口全屏'/, '退出提示应为退出窗口全屏');

const namedWeb = webHandler
  .replace("art.on('fullscreenWeb', function (on) {", 'function handlerRef(on) {')
  .replace(/\n    \}\);\s*$/, '\n    }');
const webBody = { classList: makeClassList() };
let webSyncCount = 0;
const webFn = new Function(
  'document', 'syncMpvRect',
  'function syncMpvRect() { globalThis.__onWebSync(); }' + namedWeb + '; return handlerRef;',
);
globalThis.__onWebSync = () => { webSyncCount += 1; };
const triggerWeb = webFn({ body: webBody }, () => {});
triggerWeb(true);
assert.equal(webBody.classList.has('bplayer-web-fs'), true, '进入窗口全屏需加 body 类');
assert.equal(webSyncCount, 1, '进入窗口全屏后需重算 mpv 宿主矩形');
triggerWeb(true);
assert.equal(webBody.classList.has('bplayer-web-fs'), true, '重复进入保持 body 类');
triggerWeb(false);
assert.equal(webBody.classList.has('bplayer-web-fs'), false, '退出窗口全屏需移除 body 类');
assert.equal(webSyncCount, 3, '退出窗口全屏同样重算宿主矩形');
console.log('web fullscreen bridge: PASS');
