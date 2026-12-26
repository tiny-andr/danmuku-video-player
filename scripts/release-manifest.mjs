// 生成随 GitHub Release 一起上传的静态更新清单 latest.json。
// 客户端固定从 releases/latest/download/latest.json 读取（普通文件下载，不走 REST API），
// 清单里的 SHA-256 是安装包的完整性锚：发版时必须与安装包同批上传。
// 摘要不是发布者身份；Authenticode 签名由外部证书/发布流水线负责。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNumericVersion } from './version.mjs';

export const RELEASE_REPO = 'tiny-andr/danmuku-video-player';
export const WINDOWS_PLATFORM = 'windows-x64';
// 固定命名规则：<产品名称>-v<版本号>-<平台>-<架构>.exe
// （例如 Danmuku.Video.Player-v2.0.2-win-x64.exe、ClaudeSwitch-v1.2.3-win-x64.exe）。
// 文件名里的 v 是固定前缀，版本号本身仍是唯一版本源里的数值 x.y.z，不写进 version 字段。
export const INSTALLER_PRODUCT = 'Danmuku.Video.Player';
export const INSTALLER_VERSION_PREFIX = 'v';
export const INSTALLER_PLATFORM = 'win';
export const INSTALLER_ARCH = 'x64';
export const INSTALLER_SUFFIX = '.exe';

export function installerNameFor(version) {
  const numeric = assertNumericVersion(version, 'manifest version');
  return `${INSTALLER_PRODUCT}-${INSTALLER_VERSION_PREFIX}${numeric}-${INSTALLER_PLATFORM}-${INSTALLER_ARCH}${INSTALLER_SUFFIX}`;
}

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
  const v = assertNumericVersion(String(version || '').replace(/^v/i, '').trim(), 'manifest version');
  return `https://github.com/${repo}/releases/download/v${v}/${installerName}`;
}

export function buildManifest({ version, notes = '', installerName, size, sha256, repo = RELEASE_REPO }) {
  const v = assertNumericVersion(String(version || '').replace(/^v/i, '').trim(), 'manifest version');
  const expectedName = installerNameFor(v);
  if (installerName !== expectedName) {
    throw new Error(`installer name must be ${expectedName}, got: ${installerName}`);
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
  const v = assertNumericVersion(String(version || '').replace(/^v/i, '').trim(), 'manifest version');
  if (installerName !== installerNameFor(v)) {
    throw new Error(`installer ${installerName} is not the expected Inno asset for version ${version}`);
  }
  const installerPath = path.join(bundleDir, installerName);
  if (!fs.existsSync(installerPath)) {
    throw new Error(`installer not found: ${installerPath}`);
  }
  const stat = fs.statSync(installerPath);
  if (!stat.isFile()) throw new Error(`installer is not a regular file: ${installerPath}`);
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

// build.ps1 调用：node release-manifest.mjs <distDir> <installerName> <version>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [bundleDir, installerName, version] = process.argv.slice(2);
    if (!bundleDir || !installerName || !version) {
      throw new Error('usage: node scripts/release-manifest.mjs <distDir> <installerName> <version>');
    }
    const notes = process.env.BPLAYER_RELEASE_NOTES || '';
    const written = writeLatestManifestForInstaller({ bundleDir, installerName, version, notes });
    console.log(`[manifest] ${written.manifestPath}`);
    console.log(`[manifest] version=${written.manifest.version} size=${written.manifest.platforms[WINDOWS_PLATFORM].size} sha256=${written.manifest.platforms[WINDOWS_PLATFORM].sha256} url=${written.manifest.platforms[WINDOWS_PLATFORM].url}`);
  } catch (error) {
    console.error(`[manifest] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
