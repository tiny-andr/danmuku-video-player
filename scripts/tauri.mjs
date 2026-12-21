#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGithubInstallerName } from './installer-name.mjs';
import { writeLatestManifestForInstaller } from './release-manifest.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NSIS_DIR = path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const FRESH_SKEW_MS = 2000;

export function freshInstallers(bundleDir, startedAt) {
  if (!fs.existsSync(bundleDir)) return [];
  return fs
    .readdirSync(bundleDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.exe$/i.test(entry.name))
    .filter((entry) => {
      const stat = fs.statSync(path.join(bundleDir, entry.name));
      // --no-bundle 或 --bundles 不含 nsis 时不会生成新安装包；旧文件不能动。
      return stat.mtimeMs >= startedAt - FRESH_SKEW_MS;
    })
    .map((entry) => entry.name);
}

export function normalizeFreshInstallers(bundleDir, startedAt) {
  const renamed = [];
  for (const name of freshInstallers(bundleDir, startedAt)) {
    const targetName = toGithubInstallerName(name);
    if (targetName === name) continue;
    const source = path.join(bundleDir, name);
    const target = path.join(bundleDir, targetName);
    fs.renameSync(source, target);
    renamed.push({ from: name, to: targetName });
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
    const fresh = freshInstallers(NSIS_DIR, startedAt);
    if (fresh.length) {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const installerName =
        fresh.find((name) => name.includes(`_${pkg.version}_`)) || fresh[0];
      const notes = process.env.BPLAYER_RELEASE_NOTES || '';
      const written = writeLatestManifestForInstaller({
        bundleDir: NSIS_DIR,
        installerName,
        version: pkg.version,
        notes,
      });
      console.log(`[build] 更新清单: ${written.manifestPath}`);
    }
  } catch (error) {
    console.error(`[build] 安装包/更新清单处理失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
