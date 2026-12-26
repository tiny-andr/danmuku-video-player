#!/usr/bin/env node
// 仅转发给 Tauri CLI（开发、cargo 构建或显式 --no-bundle）。
// 正式 Windows 安装包不在这里产出：统一由 installer/build.ps1 编译 Inno Setup。
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args[0] === 'build' && !args.includes('--no-bundle') && !args.some((a) => /^(-b|--bundles)(=|$)/.test(a))) {
  // tauri.conf.json 已关闭批量打包；这里仍显式加 --no-bundle，防止任何误调用重新产出旧 NSIS。
  args.push('--no-bundle');
}
const cli = require.resolve('@tauri-apps/cli/tauri.js');
const result = spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
