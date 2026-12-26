import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGithubInstallerName } from '../scripts/installer-name.mjs';
import { publishFreshInstallers } from '../scripts/tauri.mjs';
import {
  buildManifest,
  releaseAssetUrl,
  writeLatestManifestForInstaller,
} from '../scripts/release-manifest.mjs';

assert.equal(
  toGithubInstallerName('Danmuku Video Player_2.0.0_x64-setup.exe'),
  'Danmuku.Video.Player_2.0.0_x64-setup.exe'
);
assert.equal(
  toGithubInstallerName('Danmuku Video Player_1.3.6_x64-setup.exe'),
  'Danmuku.Video.Player_1.3.6_x64-setup.exe'
);
assert.equal(toGithubInstallerName('Already.Normalized_1.0.0_x64-setup.exe'), 'Already.Normalized_1.0.0_x64-setup.exe');
assert.throws(() => toGithubInstallerName('bad/name.exe'));
assert.throws(() => toGithubInstallerName('bad name?.exe'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-installer-name-'));
try {
  const bundleDir = path.join(dir, 'bundle', 'nsis');
  const distDir = path.join(dir, 'dist');
  fs.mkdirSync(bundleDir, { recursive: true });
  const old = path.join(bundleDir, 'Danmuku Video Player_1.3.6_x64-setup.exe');
  const fresh = path.join(bundleDir, 'Danmuku Video Player_2.0.0_x64-setup.exe');
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(fresh, 'new');
  const startedAt = Date.now();
  fs.utimesSync(old, new Date(startedAt - 60000), new Date(startedAt - 60000));
  fs.utimesSync(fresh, new Date(startedAt), new Date(startedAt));
  // 同版本重打：dist 里已有同名包时，新包必须覆盖它。
  fs.mkdirSync(distDir, { recursive: true });
  const published = path.join(distDir, 'Danmuku.Video.Player_2.0.0_x64-setup.exe');
  fs.writeFileSync(published, 'previous-build');

  const renamed = publishFreshInstallers(bundleDir, distDir, startedAt);
  assert.deepEqual(renamed, [
    {
      from: 'Danmuku Video Player_2.0.0_x64-setup.exe',
      to: 'Danmuku.Video.Player_2.0.0_x64-setup.exe',
    },
  ]);
  assert.equal(fs.existsSync(fresh), false, 'Tauri 中间目录里的新包应被移走');
  assert.equal(fs.existsSync(old), true, '非本次构建的旧包不能被包装器误挪');
  assert.equal(fs.readFileSync(published, 'utf8'), 'new', 'dist 中同名旧包应被本次新包替换');
  assert.equal(fs.existsSync(path.join(bundleDir, 'Danmuku.Video.Player_2.0.0_x64-setup.exe')), false, '改名后也不留在中间目录');

  // 已经合规的文件名也要搬进 dist，不能因为无需改名就留在中间目录。
  const normalized = path.join(bundleDir, 'Already.Normalized_2.0.1_x64-setup.exe');
  fs.writeFileSync(normalized, 'normalized-new');
  fs.utimesSync(normalized, new Date(), new Date());
  assert.deepEqual(publishFreshInstallers(bundleDir, distDir, startedAt), [
    { from: 'Already.Normalized_2.0.1_x64-setup.exe', to: 'Already.Normalized_2.0.1_x64-setup.exe' },
  ]);
  assert.equal(fs.existsSync(normalized), false);
  assert.equal(fs.readFileSync(path.join(distDir, 'Already.Normalized_2.0.1_x64-setup.exe'), 'utf8'), 'normalized-new');

  // --no-bundle：没有新文件，不动 dist，也不把中间目录里残留的旧文件当成本次产物。
  const previousMtime = fs.statSync(published).mtimeMs;
  assert.deepEqual(publishFreshInstallers(bundleDir, distDir, Date.now() + 60000), []);
  assert.equal(fs.statSync(published).mtimeMs, previousMtime);
  console.log('installer-filename: ok');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---- 随包 VC 运行库：干净 Windows 不能依赖系统已装 MSVCP140.dll ----
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const resources = conf.bundle.resources;
  const vcrt = {
    'resources/vcrt/msvcp140.dll': 'MSVCP140.dll',
    'resources/vcrt/vcruntime140.dll': 'VCRUNTIME140.dll',
    'resources/vcrt/vcruntime140_1.dll': 'VCRUNTIME140_1.dll',
  };
  for (const [source, target] of Object.entries(vcrt)) {
    assert.equal(resources[source], target, `${source} 必须随安装包放到 $INSTDIR 根（exe 同目录）`);
    const stat = fs.statSync(path.join(root, 'src-tauri', source));
    assert.ok(stat.size > 10000, `${source} 不能是空占位文件`);
    assert.ok(stat.size < 2 * 1024 * 1024, `${source} 超出 x64 CRT 单文件体量，可能拿错了架构`);
  }
  console.log('vcrt resources: ok');

  // 卸载/覆盖安装时必须在 Tauri 的 Restart Manager 检查之前结束播放器进程树，
  // 否则 RmShutdown 要等约 30 秒超时；taskkill /T 同时结束 mpv 子进程。
  const hookRel = conf.bundle.windows && conf.bundle.windows.nsis && conf.bundle.windows.nsis.installerHooks;
  assert.equal(hookRel, 'nsis-hooks.nsh');
  const hooks = fs.readFileSync(path.join(root, 'src-tauri', hookRel), 'utf8');
  for (const name of ['NSIS_HOOK_PREINSTALL', 'NSIS_HOOK_PREUNINSTALL']) {
    assert.match(hooks, new RegExp(`!macro ${name}[\\s\\S]*?!insertmacro BplayerStopRunningProcess[\\s\\S]*?!macroend`), `${name} 必须先结束运行中的播放器`);
  }
  assert.match(hooks, /taskkill\.exe" \/F \/T \/IM "danmuku-video-player\.exe/);
  console.log('nsis hooks: ok');
}

// ---- 静态更新清单 latest.json ----
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-manifest-'));
try {
  const version = '2.1.0';
  const installerName = 'Danmuku.Video.Player_2.1.0_x64-setup.exe';
  const installer = path.join(manifestDir, installerName);
  const body = Buffer.from('fake-installer-bytes');
  fs.writeFileSync(installer, body);
  const written = writeLatestManifestForInstaller({
    bundleDir: manifestDir,
    installerName,
    version,
    notes: '修复问题\n优化体验',
  });
  assert.equal(written.manifestPath, path.join(manifestDir, 'latest.json'));
  const text = fs.readFileSync(written.manifestPath, 'utf8');
  assert.equal(text.charCodeAt(0), '{'.charCodeAt(0), 'no BOM');
  const manifest = JSON.parse(text);
  assert.equal(manifest.version, version);
  assert.equal(manifest.notes, '修复问题\n优化体验');
  const asset = manifest.platforms['windows-x64'];
  assert.equal(asset.name, installerName);
  assert.equal(asset.size, body.length);
  assert.equal(asset.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(
    asset.url,
    'https://github.com/tiny-andr/danmuku-video-player/releases/download/v2.1.0/Danmuku.Video.Player_2.1.0_x64-setup.exe'
  );
  assert.equal(releaseAssetUrl('tiny-andr/danmuku-video-player', 'v2.1.0', installerName), asset.url);

  // 安装包名与版本不一致 / 摘要非法都要直接失败，不产出错清单。
  assert.throws(() =>
    writeLatestManifestForInstaller({
      bundleDir: manifestDir,
      installerName,
      version: '2.2.0',
      notes: '',
    })
  );
  assert.throws(() =>
    buildManifest({
      version,
      installerName,
      size: body.length,
      sha256: 'not-a-sha',
    })
  );
  assert.throws(() =>
    buildManifest({
      version,
      installerName: '../evil.exe',
      size: body.length,
      sha256: 'a'.repeat(64),
    })
  );
  console.log('release-manifest: ok');
} finally {
  fs.rmSync(manifestDir, { recursive: true, force: true });
}
