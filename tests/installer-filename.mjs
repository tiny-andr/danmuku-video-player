import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toGithubInstallerName } from '../scripts/installer-name.mjs';
import { normalizeFreshInstallers } from '../scripts/tauri.mjs';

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
