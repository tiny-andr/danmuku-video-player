// 纯 C++ 算法测试的 MSVC 编译/运行小工具：产物只写系统临时目录，用完由下一次运行清理。
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function findVcvars() {
  if (process.env.BPLAYER_VCVARS && existsSync(process.env.BPLAYER_VCVARS)) return process.env.BPLAYER_VCVARS;
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  if (existsSync(vswhere)) {
    try {
      const install = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], {
        encoding: 'utf8',
      }).trim().split(/\r?\n/)[0];
      const candidate = join(install, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
      if (existsSync(candidate)) return candidate;
    } catch {}
  }
  throw new Error('找不到 MSVC vcvars64.bat；可设置 BPLAYER_VCVARS 指向它');
}

/**
 * @param {string} name 临时目录与 exe 名（仅字母数字-）
 * @param {string[]} sources 相对项目根目录的 .cpp
 * @param {{runArgs?: string[], include?: string[], quiet?: boolean}} opts
 */
export function compileAndRun(name, sources, opts = {}) {
  const outDir = join(tmpdir(), 'bplayer-native-' + name);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const vcvars = findVcvars();
  const includes = (opts.include || ['src-tauri/native']).map((p) => `/I "${join(PROJECT_ROOT, p)}"`).join(' ');
  const files = sources.map((p) => `"${join(PROJECT_ROOT, p)}"`).join(' ');
  const exe = join(outDir, name + '.exe');
  const bat = join(outDir, 'build.cmd');
  writeFileSync(bat, [
    '@echo off',
    `call "${vcvars}" >nul`,
    `cl /nologo /utf-8 /std:c++17 /EHsc /W4 /O2 ${includes} ${files} /Fe:"${exe}" /Fo:"${outDir}\\\\"`,
    'if errorlevel 1 exit /b %errorlevel%',
    `"${exe}"${opts.runArgs && opts.runArgs.length ? ' ' + opts.runArgs.join(' ') : ''}`,
  ].join('\r\n'));
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${bat}"`], { encoding: 'utf8', windowsVerbatimArguments: true });
  if (!opts.quiet) {
    process.stdout.write(r.stdout || '');
    process.stderr.write(r.stderr || '');
  }
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${name} C++ 测试失败，exit=${r.status}`);
  return r.stdout || '';
}
