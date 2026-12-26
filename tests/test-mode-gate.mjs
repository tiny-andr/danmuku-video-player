#!/usr/bin/env node
// 前端测试模式门控（T4/T9）：从 src/index.html 抠出真实函数在 Node 里 eval。
// 另外做生产一致性静态门：配置未变、无调试端口、无新增网络框架依赖。

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const HTML = resolve(ROOT, 'src', 'index.html');
const src = readFileSync(HTML, 'utf8');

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

const names = ['testHookEnabled', 'enableTestMode', 'scheduleStartupUpdateCheckIfProduction'];
const fns = {};
for (const n of names) fns[n] = extractFn(src, n);
const body = names.map((n) => fns[n]).join('\n');

const { testHookEnabled, enableTestMode, scheduleStartupUpdateCheckIfProduction } = new Function(
  `${body}\nreturn { testHookEnabled, enableTestMode, scheduleStartupUpdateCheckIfProduction };`
)();

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(58)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  if (!ok) failed++;
}

const goodInfo = { enabled: true, protocol: 1, features: ['http-rpc', 'no-focus', 'mock-mpv'], http: true };
const offInfo = { enabled: false, protocol: 1, features: [], http: false };

// ---- testHookEnabled ----
for (const [label, v] of [
  ['null', null],
  ['{}', {}],
  ['enabled:false', offInfo],
  ['protocol:2', { ...goodInfo, protocol: 2 }],
  ['features:[]', { ...goodInfo, features: [] }],
  ['只 enabled+protocol 无 features', { enabled: true, protocol: 1 }],
]) {
  check(`testHookEnabled 拒绝 ${label}`, testHookEnabled(v), false);
}
check('testHookEnabled 接受完整信息', testHookEnabled(goodInfo), true);

// ---- enableTestMode 门控 ----
function makeDeps() {
  const listenCalls = [];
  const invokeCalls = [];
  const api = {
    dispatch: async () => null,
    snapshot: () => ({ protocol: 1 }),
    waitFor: async () => ({}),
    openVideo: async () => ({}),
    openFolder: async () => ({}),
    stop: async () => ({}),
    click: async () => ({ clicked: true }),
    player: async () => ({ ok: true }),
    invokeGuarded: async () => null,
    normalizeError: (e) => e,
  };
  return {
    listenCalls,
    invokeCalls,
    deps: {
      invoke: (cmd, args) => { invokeCalls.push([cmd, args]); return Promise.resolve(); },
      listen: (name, cb) => { listenCalls.push([name, cb]); return Promise.resolve(); },
      testApi: api,
    },
  };
}
{
  const fakeWindow = {};
  const { listenCalls, invokeCalls, deps } = makeDeps();
  const fn = new Function('window', 'info', 'deps', `${fns.testHookEnabled}\n${fns.enableTestMode}\nreturn enableTestMode(info, deps);`);
  const ret = fn(fakeWindow, offInfo, deps);
  check('关闭时 enableTestMode 返回 false', ret, false);
  check('关闭时 window.Bplayer.test === undefined', fakeWindow.Bplayer === undefined || fakeWindow.Bplayer.test === undefined, true);
  check('关闭时不注册 test-rpc 监听', listenCalls.length, 0);
  check('关闭时不调用 test_ui_ready', invokeCalls.length, 0);
}
{
  const fakeWindow = { Bplayer: { art: null } };
  const { listenCalls, invokeCalls, deps } = makeDeps();
  const fn = new Function('window', 'info', 'deps', `${fns.testHookEnabled}\n${fns.enableTestMode}\nreturn enableTestMode(info, deps);`);
  const ret = fn(fakeWindow, goodInfo, deps);
  check('开启时 enableTestMode 返回 true', ret, true);
  check('开启时恰注册一次 bplayer://test-rpc', listenCalls.map((x) => x[0]), ['bplayer://test-rpc']);
  check('开启时 Bplayer.test.version === 1', fakeWindow.Bplayer && fakeWindow.Bplayer.test && fakeWindow.Bplayer.test.version, 1);
  check('开启时 Bplayer.test 已冻结', Object.isFrozen(fakeWindow.Bplayer.test), true);
  check('开启时调用 test_ui_ready protocol 1',
    invokeCalls.some((x) => x[0] === 'test_ui_ready' && x[1] && x[1].protocol === 1), true);
}

// ---- 启动更新检查门控 ----
{
  let calls = 0;
  const spy = () => { calls++; };
  const r = scheduleStartupUpdateCheckIfProduction(goodInfo, spy);
  check('测试模式不排启动更新检查（返回 false）', r, false);
  check('测试模式不调用 schedule 回调', calls, 0);
}
{
  let calls = 0;
  const spy = () => { calls++; };
  const r = scheduleStartupUpdateCheckIfProduction(offInfo, spy);
  check('生产模式调用一次启动更新检查', [r, calls], [true, 1]);
}
{
  let calls = 0;
  const spy = () => { calls++; };
  scheduleStartupUpdateCheckIfProduction(null, spy);
  check('旧后端拿不到 info(null) 仍走生产分支', calls, 1);
}

// ---- 源码扫描：测试 API 只允许在 enableTestMode 内安装 ----
{
  const marker = 'window.Bplayer.test =';
  const fnAt = src.indexOf(fns.enableTestMode);
  const fnEnd = fnAt + fns.enableTestMode.length;
  let total = 0;
  let outside = 0;
  let idx = src.indexOf(marker);
  while (idx >= 0) {
    total++;
    if (idx < fnAt || idx >= fnEnd) outside++;
    idx = src.indexOf(marker, idx + marker.length);
  }
  check('window.Bplayer.test = 只出现在 enableTestMode 函数体内', { total: total > 0, outside }, { total: true, outside: 0 });
}
{
  const marker = "deps.listen('bplayer://test-rpc'";
  const fnAt = src.indexOf(fns.enableTestMode);
  const fnEnd = fnAt + fns.enableTestMode.length;
  let total = 0;
  let outside = 0;
  let idx = src.indexOf(marker);
  while (idx >= 0) {
    total++;
    if (idx < fnAt || idx >= fnEnd) outside++;
    idx = src.indexOf(marker, idx + marker.length);
  }
  check('bplayer://test-rpc 监听代码只出现在 enableTestMode 内', { total: total > 0, outside }, { total: true, outside: 0 });
}
{
  const gateAt = src.indexOf('scheduleStartupUpdateCheckIfProduction');
  check('index.html 调用了 scheduleStartupUpdateCheckIfProduction', gateAt >= 0, true);
  const def = extractFn(src, 'scheduleStartupUpdateCheck');
  const withoutDef = src.replace(def, '');
  check('index.html 不再无条件直接调用 scheduleStartupUpdateCheck()',
    /scheduleStartupUpdateCheck\s*\(\s*\)/.test(withoutDef), false);
}

// ---- T9 生产一致性静态门 ----
{
  const confRaw = readFileSync(resolve(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8');
  const conf = JSON.parse(confRaw);
  check('tauri.conf.json app.windows[0].visible === false', conf.app.windows[0].visible, false);
  check('tauri.conf.json 不含 remote-debugging-port', confRaw.includes('remote-debugging-port'), false);
  check('tauri.conf.json 不含 additionalBrowserArgs', confRaw.includes('additionalBrowserArgs'), false);
  const cap = JSON.parse(readFileSync(resolve(ROOT, 'src-tauri', 'capabilities', 'default.json'), 'utf8'));
  check('capabilities permissions 仍为 ["core:default"]', cap.permissions, ['core:default']);
  const cargo = readFileSync(resolve(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  check('Cargo.toml 依赖段未引入网络框架', /^\s*(axum|hyper|tiny_http|warp|tokio)\s*=/m.test(cargo), false);
  check('index.html 不含 remote-debugging-port', src.includes('remote-debugging-port'), false);
}
{
  const doc = resolve(ROOT, 'docs', 'testing.md');
  if (!existsSync(doc)) {
    check('docs/testing.md 存在', false, true);
  } else {
    const text = readFileSync(doc, 'utf8');
    check('docs/testing.md 含 /v1/rpc', text.includes('/v1/rpc'), true);
    check('docs/testing.md 含 E_TEST_BLOCKED', text.includes('E_TEST_BLOCKED'), true);
    check('docs/testing.md 含 BPLAYER_TEST_MODE', text.includes('BPLAYER_TEST_MODE'), true);
  }
}
{
  const doc = resolve(ROOT, 'AGENTS.md');
  const text = readFileSync(doc, 'utf8');
  check('AGENTS.md 记录 testmode/testctl 模块', text.includes('testmode.rs') && text.includes('testctl.rs'), true);
  check('AGENTS.md 记录测试口子约束', text.includes('BPLAYER_TEST_MODE') && text.includes('E_TEST_BLOCKED'), true);
}
{
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};
  const need = ['test:gate', 'test:ids', 'test:mock-mpv', 'test:e2e', 'test:focus', 'test:playwright', 'test:regression'];
  check('package.json 含全部新测试脚本', need.every((k) => typeof scripts[k] === 'string'), true);
  check('playwright-core 在 devDependencies', !!(pkg.devDependencies && pkg.devDependencies['playwright-core']), true);
}
{
  // 若存在 .git：只读检查生产配置相对 main 未改动。
  // tauri.conf.json 只放行「新增随包 VC 运行库资源映射」这一种生产安装改动，
  // 其余任何字段（窗口、CSP、权限、测试口子）仍必须与 main 完全一致。
  if (existsSync(resolve(ROOT, '.git'))) {
    let diffCaps = '';
    let confCheck = { mappingOk: false, sameOther: false };
    try {
      diffCaps = execFileSync('git', ['diff', '--name-only', 'main', '--', 'src-tauri/capabilities/default.json'], { cwd: ROOT, encoding: 'utf8' }).trim();
      const mainConf = JSON.parse(execFileSync('git', ['show', 'main:src-tauri/tauri.conf.json'], { cwd: ROOT, encoding: 'utf8' }));
      const current = JSON.parse(readFileSync(resolve(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
      const allowed = {
        'resources/vcrt/msvcp140.dll': 'MSVCP140.dll',
        'resources/vcrt/vcruntime140.dll': 'VCRUNTIME140.dll',
        'resources/vcrt/vcruntime140_1.dll': 'VCRUNTIME140_1.dll',
      };
      const curRes = (current.bundle && current.bundle.resources) || {};
      const mainRes = (mainConf.bundle && mainConf.bundle.resources) || {};
      const mappingOk = Object.entries(allowed).every(([from, to]) => curRes[from] === to && !(from in mainRes));
      // 只允许挂仓库内已审查的 NSIS hooks 文件，用来在卸载/覆盖安装前结束运行中的播放器；
      // 不放行任何其它 windows/nsis 配置，更不碰窗口、CSP、权限或测试口子。
      const allowedHook = 'nsis-hooks.nsh';
      const curHook = current.bundle && current.bundle.windows && current.bundle.windows.nsis && current.bundle.windows.nsis.installerHooks;
      const mainHook = mainConf.bundle && mainConf.bundle.windows && mainConf.bundle.windows.nsis && mainConf.bundle.windows.nsis.installerHooks;
      const hookOk = curHook === allowedHook && mainHook === undefined;
      const stripAllowed = (conf) => {
        const copy = JSON.parse(JSON.stringify(conf));
        if (copy.bundle && copy.bundle.resources) {
          for (const from of Object.keys(allowed)) delete copy.bundle.resources[from];
        }
        if (copy.bundle && copy.bundle.windows && copy.bundle.windows.nsis && copy.bundle.windows.nsis.installerHooks === allowedHook) {
          delete copy.bundle.windows.nsis.installerHooks;
          if (Object.keys(copy.bundle.windows.nsis).length === 0) delete copy.bundle.windows.nsis;
          if (Object.keys(copy.bundle.windows).length === 0) delete copy.bundle.windows;
        }
        return copy;
      };
      confCheck = { mappingOk, hookOk, sameOther: isDeepStrictEqual(stripAllowed(current), mainConf) };
    } catch (e) {
      diffCaps = 'GIT_ERR:' + e.message;
    }
    check('tauri.conf.json 仅新增 VC 运行库资源映射与已审查的 NSIS hooks，其余相对 main 未改动',
      confCheck, { mappingOk: true, hookOk: true, sameOther: true });
    check('capabilities/default.json 相对 main 无改动', diffCaps, '');
  }
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS test-mode-gate');
process.exit(failed ? 1 : 0);
