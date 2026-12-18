// GitHub Release 上传资产时会把文件名里的空白替换成点号；本地打包直接产出同名文件，
// 这样 npm run build 的产物名与 GitHub 上的资产名一致，发布脚本不用再改名。
export function toGithubInstallerName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('installer filename must be a non-empty string');
  }
  if (/[\\/]/.test(name)) {
    throw new Error(`installer filename must not contain path separators: ${name}`);
  }
  const normalized = name.trim().replace(/\s+/g, '.');
  // 我们的安装包名只包含 ASCII 字母数字与 . _ -；GitHub 会保留这些字符。
  // 其它字符如果来自未来改动的 productName，宁可让构建失败也不要发布一个会被 GitHub 改名的包。
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(normalized) || normalized.endsWith('.')) {
    throw new Error(`installer filename is not a GitHub-safe asset name: ${normalized}`);
  }
  return normalized;
}
