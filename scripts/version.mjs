// 版本号唯一真相是 src-tauri/Cargo.toml 的 [package] version。
// package.json / tauri.conf.json / package-lock.json 是 Tauri/Node 工具要求的派生副本，
// 由 scripts/sync-version.mjs 在每次正式构建前覆盖；安装器/清单/产物名也全部从同一值派生。
import fs from 'node:fs';
import path from 'node:path';

export const NUMERIC_VERSION = /^\d+\.\d+\.\d+$/;

export function readCargoVersion(root) {
  const text = fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  const pkg = /^\[package\]\s*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text);
  if (!pkg) throw new Error('src-tauri/Cargo.toml 缺少 [package] 段');
  const match = /^version\s*=\s*"([^"]+)"/m.exec(pkg[1]);
  if (!match) throw new Error('src-tauri/Cargo.toml [package] 缺少 version');
  return match[1];
}

export function assertNumericVersion(version, source = 'version') {
  if (typeof version !== 'string' || !NUMERIC_VERSION.test(version)) {
    throw new Error(`${source} 必须为严格数值 x.y.z（不能带 v 前缀或预发布后缀）：${version}`);
  }
  return version;
}

function writeJson(file, obj) {
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

/** 将派生副本同步到唯一版本源，返回实际改动过的文件（相对仓库根）。 */
export function syncVersionCopies(root, version = assertNumericVersion(readCargoVersion(root), 'Cargo.toml version')) {
  const changed = [];
  const pkgFile = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  if (pkg.version !== version) {
    pkg.version = version;
    writeJson(pkgFile, pkg);
    changed.push('package.json');
  }
  const confFile = path.join(root, 'src-tauri', 'tauri.conf.json');
  const conf = JSON.parse(fs.readFileSync(confFile, 'utf8'));
  if (conf.version !== version) {
    conf.version = version;
    writeJson(confFile, conf);
    changed.push('src-tauri/tauri.conf.json');
  }
  const lockFile = path.join(root, 'package-lock.json');
  if (fs.existsSync(lockFile)) {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    let dirty = false;
    if (lock.version !== version) {
      lock.version = version;
      dirty = true;
    }
    if (lock.packages && lock.packages[''] && lock.packages[''].version !== version) {
      lock.packages[''].version = version;
      dirty = true;
    }
    if (dirty) {
      writeJson(lockFile, lock);
      changed.push('package-lock.json');
    }
  }
  return changed;
}
