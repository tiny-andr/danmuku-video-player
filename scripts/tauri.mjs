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
// Tauri 只能把 NSIS 产物写到 target 的中间目录；构建成功后统一归档到仓库根的 dist/（已 gitignore）。
const DIST_DIR = path.join(ROOT, 'dist');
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

export function publishFreshInstallers(bundleDir, distDir, startedAt) {
  const fresh = freshInstallers(bundleDir, startedAt);
  if (!fresh.length) return [];
  fs.mkdirSync(distDir, { recursive: true });
  const published = [];
  for (const name of fresh) {
    // 每个文件先校验目标名再移动，非法文件名直接抛错。
    const targetName = toGithubInstallerName(name);
    const source = path.join(bundleDir, name);
    const target = path.join(distDir, targetName);
    // rename 在同卷上是原子的，并在目标已存在（同版本重打）时替换旧包。
    fs.renameSync(source, target);
    published.push({ from: name, to: targetName });
  }
  return published;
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
    const published = publishFreshInstallers(NSIS_DIR, DIST_DIR, startedAt);
    for (const item of published) {
      const renamedNote = item.from === item.to ? '' : `（由 ${item.from} 改名）`;
      console.log(`[build] 安装包已归档: ${path.join(DIST_DIR, item.to)}${renamedNote}`);
    }
    if (published.length) {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const installerName =
        (published.find((item) => item.to.includes(`_${pkg.version}_`)) || published[0]).to;
      const notes = process.env.BPLAYER_RELEASE_NOTES || '';
      const written = writeLatestManifestForInstaller({
        bundleDir: DIST_DIR,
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
