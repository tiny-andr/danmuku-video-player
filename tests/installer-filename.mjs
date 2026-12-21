import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toGithubInstallerName } from '../scripts/installer-name.mjs';
import { normalizeFreshInstallers } from '../scripts/tauri.mjs';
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
  const old = path.join(dir, 'Danmuku Video Player_1.3.6_x64-setup.exe');
  const fresh = path.join(dir, 'Danmuku Video Player_2.0.0_x64-setup.exe');
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(fresh, 'new');
  const startedAt = Date.now();
  fs.utimesSync(old, new Date(startedAt - 60000), new Date(startedAt - 60000));
  fs.utimesSync(fresh, new Date(startedAt), new Date(startedAt));

  const renamed = normalizeFreshInstallers(dir, startedAt);
  assert.deepEqual(renamed, [
    {
      from: 'Danmuku Video Player_2.0.0_x64-setup.exe',
      to: 'Danmuku.Video.Player_2.0.0_x64-setup.exe',
    },
  ]);
  assert.equal(fs.existsSync(fresh), false);
  assert.equal(fs.readFileSync(path.join(dir, 'Danmuku.Video.Player_2.0.0_x64-setup.exe'), 'utf8'), 'new');
  // --no-bundle：没有新文件，旧的带空格产物必须原样保留。
  assert.equal(fs.existsSync(old), true);
  assert.deepEqual(normalizeFreshInstallers(dir, Date.now() + 60000), []);
  assert.equal(fs.existsSync(old), true);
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
