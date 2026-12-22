#!/usr/bin/env node
// 可选 DOM 层冒烟（T8）：Playwright connectOverCDP 连测试启动器按次开启的 WebView2 调试端口。
// 只按 data-testid / role 点击，不移动 OS 鼠标、不使用坐标点击；不下载任何浏览器。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startTestApp } from './helpers/test-app.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(label, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  if (!cond) failed++;
}

// 静态自检：源码里不能出现鼠标坐标点击 API（用拼接避开自检字面量本身）。
{
  const selfPath = fileURLToPath(import.meta.url);
  const self = fs.readFileSync(selfPath, 'utf8');
  const forbidden = ['page' + '.mouse', 'mouse' + '.', 'posi' + 'tion:'];
  const hit = forbidden.filter((t) => self.includes(t));
  check('冒烟脚本源码不含鼠标坐标点击', hit.length === 0, hit);
}

async function waitCdp(endpoint, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(endpoint + '/json/version');
      if (res.ok) return await res.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(100);
  }
  throw new Error('CDP /json/version 握手超时: ' + endpoint);
}

async function main() {
  const app = await startTestApp({ cdp: true });
  let browser = null;
  try {
    const endpoint = `http://127.0.0.1:${app.cdpPort}`;
    const version = await waitCdp(endpoint);
    check('WebView2 CDP 端点可用', !!(version && version.webSocketDebuggerUrl), version);
    browser = await chromium.connectOverCDP(endpoint);
    const contexts = browser.contexts();
    check('connectOverCDP 拿到 context', contexts.length >= 1, contexts.length);
    let page = null;
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        try {
          if (await p.evaluate(() => !!(window.Bplayer && window.Bplayer.test))) { page = p; break; }
        } catch (e) { /* 跳过不可用页面 */ }
      }
      if (page) break;
    }
    if (!page) {
      for (const ctx of contexts) {
        for (const p of ctx.pages()) {
          try {
            await p.waitForFunction(() => !!(window.Bplayer && window.Bplayer.test), null, { timeout: 3000 });
            page = p; break;
          } catch (e) { /* 继续找 */ }
        }
        if (page) break;
      }
    }
    check('找到已安装 window.Bplayer.test 的页面', !!page);
    if (!page) throw new Error('找不到测试页面');
    await page.waitForFunction(() => !!(window.Bplayer && window.Bplayer.test && window.Bplayer.test.snapshot), null, { timeout: 8000 });
    const snap = await page.evaluate(() => window.Bplayer.test.snapshot());
    check('页内 snapshot protocol=1 ready=true', snap && snap.protocol === 1 && snap.ready === true, snap && snap.protocol);

    // 设置弹窗：getByTestId + getByRole
    await page.getByTestId('toolbar.settings').click();
    await page.getByTestId('settings.mask').waitFor({ state: 'visible', timeout: 5000 });
    check('getByTestId toolbar.settings 打开 settings.mask', true);
    await page.getByRole('dialog', { name: '设置' }).waitFor({ state: 'visible', timeout: 3000 });
    check('getByRole dialog 设置 可见', true);
    await page.getByTestId('settings.close').click();
    await page.getByTestId('settings.mask').waitFor({ state: 'hidden', timeout: 5000 });
    check('getByTestId settings.close 关闭 settings.mask', true);

    // 播放列表面板 + aria-label
    await page.getByTestId('toolbar.playlist').click();
    await page.getByTestId('playlist.panel').waitFor({ state: 'visible', timeout: 5000 });
    const label = await page.getByTestId('playlist.panel').getAttribute('aria-label');
    check('播放列表面板 aria-label=剧集播放列表', label === '剧集播放列表', label);
    await page.getByTestId('playlist.close').click();
    await page.waitForFunction(() => window.Bplayer.test.snapshot().panels.playlist === false, null, { timeout: 5000 });
    check('getByTestId playlist.close 关闭播放列表面板', true);

    // OS 光标与前台窗口未被 Playwright 改动（只做 DOM 点击）
    const st = await app.state();
    check('DOM 点击后窗口仍 focused=false foreground=false', st.window.focused === false && st.window.foreground === false, st.window);
  } finally {
    if (browser) { try { await browser.close(); } catch (e) { /* ignore */ } }
    try { await app.shutdown(); } catch (e) { /* ignore */ }
    await app.cleanup();
  }
  console.log(failed ? `\n${failed} FAILED playwright-smoke` : '\nPASS playwright-smoke');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('playwright-smoke 异常:', e && e.stack ? e.stack : e);
  process.exit(1);
});
