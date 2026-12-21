// 生成随 GitHub Release 一起上传的静态更新清单 latest.json。
// 客户端固定从 releases/latest/download/latest.json 读取（普通文件下载，不走 REST API），
// 清单里的 SHA-256 是安装包的唯一信任锚：发版时必须与安装包同批上传。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RELEASE_REPO = 'tiny-andr/danmuku-video-player';
export const WINDOWS_PLATFORM = 'windows-x64';
export const INSTALLER_PREFIX = 'Danmuku.Video.Player_';
export const INSTALLER_SUFFIX = '_x64-setup.exe';

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function releaseAssetUrl(repo, version, installerName) {
  const v = String(version || '').replace(/^v/i, '').trim();
  return `https://github.com/${repo}/releases/download/v${v}/${installerName}`;
}

export function buildManifest({ version, notes = '', installerName, size, sha256, repo = RELEASE_REPO }) {
  const v = String(version || '').replace(/^v/i, '').trim();
  if (!v) throw new Error('manifest version is required');
  if (typeof installerName !== 'string' || !installerName || /[\\/]/.test(installerName)) {
    throw new Error(`invalid installer name: ${installerName}`);
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`invalid installer size: ${size}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(String(sha256 || ''))) {
    throw new Error('sha256 must be 64 hex digits');
  }
  return {
    version: v,
    notes: String(notes || ''),
    platforms: {
      [WINDOWS_PLATFORM]: {
        name: installerName,
        size,
        sha256: String(sha256).toLowerCase(),
        url: releaseAssetUrl(repo, v, installerName),
      },
    },
  };
}

export function writeLatestManifestForInstaller({
  bundleDir,
  installerName,
  version,
  notes = '',
  repo = RELEASE_REPO,
}) {
  const v = String(version || '').replace(/^v/i, '').trim();
  if (!installerName.includes(`_${v}_`)) {
    throw new Error(`installer ${installerName} does not match version ${version}`);
  }
  const installerPath = path.join(bundleDir, installerName);
  if (!fs.existsSync(installerPath)) {
    throw new Error(`installer not found: ${installerPath}`);
  }
  const stat = fs.statSync(installerPath);
  const sha256 = sha256FileSync(installerPath);
  const manifest = buildManifest({
    version: v,
    notes,
    installerName,
    size: stat.size,
    sha256,
    repo,
  });
  const manifestPath = path.join(bundleDir, 'latest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifestPath, manifest };
}
