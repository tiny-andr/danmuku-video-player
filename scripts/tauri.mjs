#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGithubInstallerName } from './installer-name.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NSIS_DIR = path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const FRESH_SKEW_MS = 2000;

export function normalizeFreshInstallers(bundleDir, startedAt) {
  if (!fs.existsSync(bundleDir)) return [];
  const renamed = [];
  for (const entry of fs.readdirSync(bundleDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.exe$/i.test(entry.name)) continue;
    const source = path.join(bundleDir, entry.name);
    const stat = fs.statSync(source);
    // --no-bundle 或 --bundles 不含 nsis 时不会生成新安装包；旧文件不能动。
    if (stat.mtimeMs < startedAt - FRESH_SKEW_MS) continue;
    const targetName = toGithubInstallerName(entry.name);
    if (targetName === entry.name) continue;
    const target = path.join(bundleDir, targetName);
    fs.renameSync(source, target);
    renamed.push({ from: entry.name, to: targetName });
  }
  return renamed;
}

function main() {
  const args = process.argv.slice(2);
  const isBuild = args[0] === 'build';
  const startedAt = Date.now();
  const cli = require.resolve('@tauri-apps/cli/tauri.js');
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  if (!isBuild) return;
  try {
    const renamed = normalizeFreshInstallers(NSIS_DIR, startedAt);
    for (const item of renamed) {
      console.log(`[build] GitHub 资产名: ${item.to}（由 ${item.from} 改名）`);
    }
  } catch (error) {
    console.error(`[build] 安装包改名失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
