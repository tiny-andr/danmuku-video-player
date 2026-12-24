import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
