import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function extractFn(text, name) {
  const needle = 'function ' + name + '(';
  const start = text.indexOf(needle);
  assert.ok(start >= 0, `missing function ${name}`);
  let i = text.indexOf('{', start);
  assert.ok(i >= 0, `missing body ${name}`);
  let depth = 0;
  let inStr = '';
  let inLineComment = false;
  let inBlockComment = false;
  for (; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inLineComment) {
      if (c === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && n === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inStr) {
      if (c === '\\') { i++; continue; }
      if (c === inStr) inStr = '';
      continue;
    }
    if (c === '/' && n === '/') { inLineComment = true; i++; continue; }
    if (c === '/' && n === '*') { inBlockComment = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const consts = `
  var UPDATE_PREFS_KEY = 'bplayer_update';
  var UPDATE_PREFS_VER = 1;
`;
const fns = [
  'normalizeUpdateVersion',
  'defaultUpdatePrefs',
  'loadUpdatePrefs',
  'saveUpdatePrefs',
  'isUpdateAssetVerifiable',
  'updatePercent',
].map((n) => extractFn(src, n)).join('\n');

const api = new Function(`
  ${consts}
  ${fns}
  return { normalizeUpdateVersion, defaultUpdatePrefs, loadUpdatePrefs, saveUpdatePrefs, isUpdateAssetVerifiable, updatePercent };
`)();

function memoryStore(initial) {
  const m = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    dump: () => Object.fromEntries(m),
  };
}

// 默认值与版本回落
assert.deepEqual(api.defaultUpdatePrefs(), { autoCheck: true, skippedVersion: '' });
assert.equal(api.normalizeUpdateVersion(' v2.1.0 '), '2.1.0');
assert.equal(api.normalizeUpdateVersion(null), '');
assert.deepEqual(api.loadUpdatePrefs(memoryStore()), { autoCheck: true, skippedVersion: '' });
assert.deepEqual(
  api.loadUpdatePrefs(memoryStore({ bplayer_update: JSON.stringify({ autoCheck: false, skippedVersion: '2.1.0' }) })),
  { autoCheck: true, skippedVersion: '' },
  'old save without ver falls back to defaults'
);
assert.deepEqual(
  api.loadUpdatePrefs(memoryStore({ bplayer_update: '{bad json' })),
  { autoCheck: true, skippedVersion: '' }
);

// 保存后能原样读回，skippedVersion 归一化并带 ver
const store = memoryStore();
api.saveUpdatePrefs({ autoCheck: false, skippedVersion: 'v2.1.0' }, store);
assert.equal(JSON.parse(store.getItem('bplayer_update')).ver, 1);
assert.deepEqual(api.loadUpdatePrefs(store), { autoCheck: false, skippedVersion: '2.1.0' });
api.saveUpdatePrefs(api.defaultUpdatePrefs(), store);
assert.deepEqual(api.loadUpdatePrefs(store), { autoCheck: true, skippedVersion: '' });

// 安装包可验证性：缺 SHA-256 / 大小 / 非 https / 路径非法都拒绝
const good = {
  name: 'Danmuku.Video.Player-v2.1.0-win-x64.exe',
  size: 38989973,
  sha256: 'a'.repeat(64),
  url: 'https://github.com/tiny-andr/danmuku-video-player/releases/download/v2.1.0/Danmuku.Video.Player-v2.1.0-win-x64.exe',
};
assert.equal(api.isUpdateAssetVerifiable(good), true);
assert.equal(api.isUpdateAssetVerifiable(null), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, sha256: '' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, sha256: 'a'.repeat(63) }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, sha256: 'g'.repeat(64) }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, size: 0 }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, size: '123' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, url: 'http://example.invalid/a.exe' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: '../Danmuku.Video.Player-v2.1.0-win-x64.exe' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'other.exe' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player_2.1.0_x64-setup.exe' }), false, '旧 NSIS 名不再可自动安装');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'DanmukuVideoPlayer-Setup-2.1.0.exe' }), false, '旧 Inno 的 -Setup-版本号 命名不再可自动安装');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-2.1.0-win-x64.exe' }), false, '文件名缺少版本 v 前缀');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-vv2.1.0-win-x64.exe' }), false, '版本 v 前缀不能重复');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-v2.1.0-win-arm64.exe' }), false, '平台/架构必须是 win-x64');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-v2.1.0-windows-x64.exe' }), false, '平台标签不能写成 windows');
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-v2.1.0-beta-win-x64.exe' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, name: 'Danmuku.Video.Player-v2.1.0-win-x64.exe.part' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, url: 'https://user:pass@example.invalid/a.exe' }), false);
assert.equal(api.isUpdateAssetVerifiable({ ...good, url: 'http://example.invalid/a.exe' }), false);

assert.equal(api.updatePercent(0, 100), 0);
assert.equal(api.updatePercent(50, 200), 25);
assert.equal(api.updatePercent(300, 200), 100);
assert.equal(api.updatePercent(10, 0), 0);

// 页面结构：设置区 / 启动弹窗 / 关键命令接线都在
for (const id of [
  'settingsVer', 'updStatus', 'updNotes', 'updProgress', 'updCheck', 'updInstall', 'updSkip', 'optAutoUpdate',
  'updateMask', 'updateDialogVersion', 'updateDialogNotes', 'updateDialogWarning', 'updateDialogProgress',
  'updateDialogError', 'updateSkip', 'updateLater', 'updateNow', 'updateClose', 'updateOpenReleases',
]) {
  assert.ok(src.includes(`id="${id}"`), `missing #${id}`);
}
for (const cmd of ['updater_check', 'updater_download', 'updater_install', 'updater_open_releases']) {
  assert.ok(src.includes(`'${cmd}'`), `missing invoke ${cmd}`);
}
assert.ok(src.includes("T.event.listen('updater://progress'"), 'missing progress listener');
const autoCheck = extractFn(src, 'scheduleStartupUpdateCheck');
assert.ok(autoCheck.includes('checkForUpdate(false)'), 'startup should auto check');
assert.ok(!autoCheck.includes('startUpdateFlow'), 'startup must not download automatically');
const checkFn = extractFn(src, 'checkForUpdate');
assert.ok(checkFn.includes('!manual && !skipped'), 'auto popup respects skipped version');
assert.ok(checkFn.includes('openUpdateDialog()'), 'auto check opens update dialog');
const flowFn = extractFn(src, 'startUpdateFlow');
assert.ok(flowFn.includes('isUpdateAssetVerifiable(asset)'), 'download refuses unverifiable asset');
assert.ok(flowFn.includes("invoke('updater_download'"), 'update flow downloads');
assert.ok(flowFn.includes("invoke('updater_install'"), 'update flow installs after verified download');

console.log('updater-ui: ok');
