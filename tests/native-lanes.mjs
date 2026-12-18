#!/usr/bin/env node
// 车道稳定性回归：直接从 overlay_lanes.h 编译纯 C++ 算法测试，不需要启动播放器。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(tmpdir(), 'bplayer-native-lanes');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

function findVcvars() {
  if (process.env.BPLAYER_VCVARS && existsSync(process.env.BPLAYER_VCVARS)) {
    return process.env.BPLAYER_VCVARS;
  }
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

const vcvars = findVcvars();
const clDir = join(root, 'src-tauri', 'native');
const src = join(root, 'tests', 'native-lanes.cpp');
const exe = join(outDir, 'native-lanes.exe');
const bat = join(outDir, 'build.cmd');
writeFileSync(
  bat,
  [
    '@echo off',
    `call "${vcvars}" >nul`,
    `cl /nologo /utf-8 /std:c++17 /EHsc /W4 /I "${clDir}" "${src}" /Fe:"${exe}" /Fo:"${outDir}\\\\"`,
    'if errorlevel 1 exit /b %errorlevel%',
    `"${exe}"`,
  ].join('\r\n'),
);
const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${bat}"`], { encoding: 'utf8', windowsVerbatimArguments: true });
process.stdout.write(r.stdout || '');
process.stderr.write(r.stderr || '');
assert.equal(r.status, 0, 'native lane test failed');
