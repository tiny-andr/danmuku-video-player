#!/usr/bin/env node
// 后台不抢焦点验收（T8）：测试模式默认「显示但不激活」，hidden 模式始终不显示。
// 用 PowerShell + P/Invoke 读取系统前台窗口句柄与光标坐标；不移动/点击鼠标。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestApp } from './helpers/test-app.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(label, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  if (!cond) failed++;
}

const PS_PROBE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class BplayerNativeProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
}
"@
$p = New-Object BplayerNativeProbe+POINT
[void][BplayerNativeProbe]::GetCursorPos([ref]$p)
$fg = [BplayerNativeProbe]::GetForegroundWindow().ToInt64()
@{ fg = $fg; x = $p.X; y = $p.Y } | ConvertTo-Json -Compress
`;
function probe() {
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', PS_PROBE], { encoding: 'utf8' }).trim();
  return JSON.parse(out);
}
async function waitVisible(app) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const st = await app.state();
    if (st.window && st.window.visible === true) return st;
    await sleep(50);
  }
  return await app.state();
}

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-focus-media-'));
const videoPath = path.join(fixtureRoot, 'focus-test.mkv');
fs.writeFileSync(videoPath, '');

async function main() {
  const before = probe();
  console.log('启动前采样:', JSON.stringify(before));
  const app = await startTestApp({});
  try {
    await waitVisible(app);
    const st0 = await app.state();
    check('非隐藏模式 uiReady', (await app.health()).uiReady === true);
    check('非隐藏模式窗口 visible=true', st0.window.visible === true, st0.window);
    check('非隐藏模式 focused=false', st0.window.focused === false, st0.window);
    check('非隐藏模式 foreground=false（未成为系统前台）', st0.window.foreground === false, st0.window);
    const p0 = probe();
    check('启动后系统前台窗口句柄仍等于启动前', p0.fg === before.fg, { before: before.fg, after: p0.fg });
    check('启动后光标坐标不变', p0.x === before.x && p0.y === before.y, { before, after: p0 });

    const opened = await app.rpc('openVideo', { path: videoPath });
    check('非隐藏模式 openVideo 成功', /^m_[0-9a-f]{12}$/.test(opened.mediaId), opened);
    await sleep(250);
    const st1 = await app.state();
    check('openVideo 后 focused=false foreground=false', st1.window.focused === false && st1.window.foreground === false, st1.window);
    const p1 = probe();
    check('openVideo 后前台句柄/光标不变', p1.fg === before.fg && p1.x === before.x && p1.y === before.y, { before, after: p1 });

    await app.rpc('click', { testId: 'toolbar.settings' });
    await sleep(200);
    const st2 = await app.state();
    check('点击 settings 后 focused=false foreground=false', st2.window.focused === false && st2.window.foreground === false, st2.window);
    const p2 = probe();
    check('点击 settings 后前台句柄/光标不变', p2.fg === before.fg && p2.x === before.x && p2.y === before.y, { before, after: p2 });
    await app.rpc('click', { testId: 'settings.close' });

    const exit = await app.shutdown();
    check('非隐藏模式优雅退出 code 0', exit && exit.code === 0, exit);
    const p3 = probe();
    check('退出后前台句柄/光标不变', p3.fg === before.fg && p3.x === before.x && p3.y === before.y, { before, after: p3 });
  } finally {
    await app.cleanup();
  }

  // hidden 模式：始终不显示但 RPC 可用
  const hidden = await startTestApp({ hidden: true });
  try {
    const h = await hidden.health();
    check('hidden 模式 uiReady=true', h.uiReady === true, h);
    const st = await hidden.state();
    check('hidden 模式 visible=false', st.window.visible === false, st.window);
    const opened = await hidden.rpc('openVideo', { path: videoPath });
    check('hidden 模式 openVideo 成功', /^m_[0-9a-f]{12}$/.test(opened.mediaId), opened);
    await sleep(300);
    const st2 = await hidden.state();
    check('hidden 模式 openVideo 后仍 visible=false', st2.window.visible === false, st2.window);
    const exit = await hidden.shutdown();
    check('hidden 模式优雅退出 code 0', exit && exit.code === 0, exit);
  } finally {
    await hidden.cleanup();
  }

  const after = probe();
  check('全程结束后光标坐标不变', after.x === before.x && after.y === before.y, { before, after });

  try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log(failed ? `\n${failed} FAILED test-mode-focus` : '\nPASS test-mode-focus');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('test-mode-focus 异常:', e && e.stack ? e.stack : e);
  try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
