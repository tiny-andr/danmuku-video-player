import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGithubInstallerName } from '../scripts/installer-name.mjs';
import {
  buildManifest,
  installerNameFor,
  releaseAssetUrl,
  writeLatestManifestForInstaller,
} from '../scripts/release-manifest.mjs';
import {
  NUMERIC_VERSION,
  assertNumericVersion,
  readCargoVersion,
  syncVersionCopies,
} from '../scripts/version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha256File = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');

// ---- 旧命名工具仍保持 GitHub 安全文件名规则（仅工具函数，不再用于正式安装包） ----
assert.equal(toGithubInstallerName('Danmuku Video Player_2.0.0_x64-setup.exe'), 'Danmuku.Video.Player_2.0.0_x64-setup.exe');
assert.throws(() => toGithubInstallerName('bad/name.exe'));
assert.throws(() => toGithubInstallerName('bad name?.exe'));
console.log('github-safe filename helper: ok');

// ---- 版本号唯一来源与派生副本 ----
{
  const version = assertNumericVersion(readCargoVersion(ROOT), 'Cargo.toml version');
  assert.match(version, NUMERIC_VERSION);
  for (const v of ['v2.0.2', '2.0.2-beta', '2.0', '2.x.0', '', ' 2.0.2']) {
    assert.throws(() => assertNumericVersion(v), `must reject non-numeric version ${JSON.stringify(v)}`);
  }
  // 当前工作树应已同步；若刚改 Cargo.toml，构建脚本会同步派生副本。
  assert.deepEqual(syncVersionCopies(ROOT, version), [], '派生版本副本必须与 Cargo.toml 一致');
  assert.equal(JSON.parse(read('package.json')).version, version);
  assert.equal(JSON.parse(read('src-tauri/tauri.conf.json')).version, version);
  assert.equal(JSON.parse(read('package-lock.json')).version, version);
  const iss = read('installer/DanmukuVideoPlayer.iss');
  assert.match(iss, new RegExp(`#define AppVersion "${version.replace(/\./g, '\\.')}"`), 'iss 回退默认值也要与唯一版本源一致');
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.build, /^pwsh -NoProfile -File installer\/build\.ps1$/);
  assert.ok(!pkg.scripts.build.includes('scripts/tauri.mjs'), 'npm run build 不能再走旧 Tauri NSIS 包装器');
  assert.equal(pkg.scripts['build:app'], 'node scripts/tauri.mjs build --no-bundle');
  console.log('single-source version: ok');
}

// ---- Tauri 只编应用；旧 NSIS/危险关联配置已退出正式路径 ----
{
  const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
  assert.equal(conf.bundle.active, false, 'Tauri 批量打包必须关闭，唯一正式安装器是 Inno');
  assert.deepEqual(conf.bundle.targets, [], 'Tauri 不再生成 NSIS/MSI');
  assert.equal(conf.bundle.windows, undefined);
  assert.equal(conf.bundle.fileAssociations, undefined, '不得再声明使用通用 ProgID 的文件关联');
  assert.equal(fs.existsSync(path.join(ROOT, 'src-tauri', 'nsis-hooks.nsh')), false, '旧全局 taskkill hook 已删除');
  const resources = conf.bundle.resources;
  const vcrt = {
    'resources/vcrt/msvcp140.dll': 'MSVCP140.dll',
    'resources/vcrt/vcruntime140.dll': 'VCRUNTIME140.dll',
    'resources/vcrt/vcruntime140_1.dll': 'VCRUNTIME140_1.dll',
  };
  for (const [source, target] of Object.entries(vcrt)) {
    assert.equal(resources[source], target, `${source} 必须随安装包放到安装根目录（exe 同目录）`);
    const stat = fs.statSync(path.join(ROOT, 'src-tauri', source));
    assert.ok(stat.size > 10000 && stat.size < 2 * 1024 * 1024, `${source} 体量异常`);
  }
  assert.equal(resources['resources/mpv/'], 'mpv/');
  assert.equal(resources['resources/licenses/'], 'licenses/');
  const tauriWrapper = read('scripts/tauri.mjs');
  assert.ok(tauriWrapper.includes("args.push('--no-bundle')"), '误调用 tauri build 也必须强制 --no-bundle');
  assert.ok(!tauriWrapper.includes('publishFreshInstallers') && !tauriWrapper.includes('writeLatestManifestForInstaller'));
  console.log('tauri app-only + payload resources: ok');
}

// ---- Inno 脚本静态契约 ----
{
  const iss = read('installer/DanmukuVideoPlayer.iss');
  const define = (name) => {
    const m = new RegExp(`^#define\\s+${name}\\s+"([^"]+)"`, 'm').exec(iss);
    assert.ok(m, `missing define ${name}`);
    return m[1];
  };
  assert.match(define('AppId'), /^\{\{[0-9A-F-]{36}\}$/, 'AppId 必须是稳定的双左花括号 GUID（Inno 字符串内只写一个右花括号）');
  assert.ok(!/00000000-0000-4000-8000-000000000000/.test(iss), '不得留示例 GUID');
  assert.equal(define('AppName'), 'Danmuku Video Player');
  assert.equal(define('AppExeName'), 'danmuku-video-player.exe');
  assert.equal(define('AppPublisher'), 'tiny-andr');
  assert.equal(define('AppUrl'), 'https://github.com/tiny-andr/danmuku-video-player');
  assert.ok(!/AcmeApp|example\.com\/acmeapp/i.test(iss), '无模板占位符残留');

  for (const required of [
    'PrivilegesRequired=lowest',
    'DefaultDirName={localappdata}\\Programs\\{#AppName}',
    'UsedUserAreasWarning=no',
    'AllowUNCPath=no',
    'ArchitecturesAllowed=x64compatible',
    'ArchitecturesInstallIn64BitMode=x64compatible',
    'MinVersion=10.0.17763',
    'DisableProgramGroupPage=yes',
    'DisableWelcomePage=no',
    'CloseApplications=no',
    'RestartApplications=no',
    'WizardStyle=modern',
    'Compression=lzma2/max',
    'SolidCompression=yes',
    'SetupIconFile={#SetupIcon}',
    'UninstallDisplayIcon={app}\\{#AppExeName}',
    'UninstallDisplayName={#AppName}',
    'OutputBaseFilename=Danmuku.Video.Player-v{#AppVersion}-win-x64',
    'VersionInfoVersion={#AppVersion}.0',
    'VersionInfoProductVersion={#AppVersion}.0',
  ]) {
    assert.ok(iss.includes(required), `[Setup] missing: ${required}`);
  }
  assert.ok(!/^\s*AppMutex\s*=/m.test(iss), '卸载清理不能靠 AppMutex');
  assert.ok(!/Root:\s*HKLM/i.test(iss), '安装/卸载只写 HKCU');
  assert.ok(!/\btaskkill\b|Stop-Process/i.test(iss), 'iss 中不得出现全局强杀命令');
  assert.ok(!/Software\\Classes\\Video|Video_backup|"Video"/i.test(iss), '不得再碰旧通用 Video ProgID/备份');

  // Languages + CustomMessages：应用只支持简体中文，每条列出的语言都要有完整模板文案。
  const langs = [...iss.matchAll(/^Name:\s*"([^"]+)";\s*MessagesFile:/gm)].map((m) => m[1]);
  assert.deepEqual(langs, ['chinesesimplified']);
  for (const key of ['AutostartTask', 'WaitForExitFailed', 'AppMustExit', 'UninstallKillFailed', 'WebView2InstallFailed', 'LegacyMigrationFailed']) {
    assert.match(iss, new RegExp(`^${langs[0]}\\.${key}=.+$`, 'm'), `缺少本地化文案 ${key}`);
  }
  assert.ok(!/LegacyAppRunning|检测到旧版.*仍在运行|请先正常退出旧版/.test(iss), '旧版运行中不得再用“请先退出旧版”文案中止安装');

  const section = (name) => {
    const m = new RegExp(`^\\[${name}\\]\\s*$([\\s\\S]*?)(?=^\\[[A-Za-z]+\\]\\s*$|$(?![\\s\\S]))`, 'm').exec(iss);
    assert.ok(m, `missing section ${name}`);
    return m[1];
  };
  const activeLines = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));

  // Tasks
  const tasks = activeLines(section('Tasks'));
  const desktop = tasks.find((l) => /^Name:\s*"desktopicon"/.test(l));
  assert.ok(desktop && !/Flags:.*unchecked/.test(desktop), 'desktopicon 必须默认勾选');
  const autostart = tasks.find((l) => /^Name:\s*"autostart"/.test(l));
  assert.ok(autostart && /Flags:\s*unchecked/.test(autostart), 'autostart 必须默认不勾选');
  assert.match(autostart, /Description:\s*"\{cm:AutostartTask\}"/);

  // Icons
  const icons = activeLines(section('Icons'));
  const startMenu = icons.find((l) => l.includes('{autoprograms}'));
  const desktopIcon = icons.find((l) => l.includes('{autodesktop}'));
  assert.ok(startMenu && !/Tasks:/.test(startMenu), '开始菜单快捷方式必须无条件创建');
  assert.ok(desktopIcon && /Tasks:\s*desktopicon/.test(desktopIcon), '桌面图标只能由 desktopicon 任务控制');

  // Registry：只有 HKCU Run 的自启值，选中才写，uninsdeletevalue
  const registry = activeLines(section('Registry'));
  assert.equal(registry.length, 1, '只注册本应用 HKCU Run 自启值');
  assert.match(registry[0], /^Root:\s*HKCU;/);
  assert.ok(registry[0].includes('Software\\Microsoft\\Windows\\CurrentVersion\\Run'));
  assert.ok(registry[0].includes('ValueName: "{#AutostartValueName}"'));
  assert.ok(registry[0].includes('Tasks: autostart'));
  assert.ok(registry[0].includes('Flags: uninsdeletevalue'));
  assert.equal(define('AutostartValueName'), 'Danmuku Video Player');

  // Run：完成页立即运行（默认勾选） + 仅显式 /RELAUNCH=1 的静默重启
  const run = activeLines(section('Run'));
  assert.equal(run.length, 2);
  assert.ok(run[0].includes('Flags: nowait postinstall skipifsilent') && !/unchecked/.test(run[0]));
  assert.ok(run[1].includes('Check: RelaunchRequested') && run[1].includes('Flags: nowait'));
  assert.ok(run.every((l) => l.includes('WorkingDir: "{app}"')));

  // Files：严格白名单，无通配、无调试符号/缓存/旧 NSIS 产物
  const files = activeLines(section('Files'));
  assert.equal(files.length, 12, '11 个程序随包文件 + 1 个嵌入的官方 WebView2 bootstrapper');
  const expectedPayload = [
    '{#RepoFilesDir}\\{#AppExeName}',
    '{#ResourcesDir}\\mpv\\mpv.exe',
    '{#ResourcesDir}\\mpv\\mpv.com',
    '{#ResourcesDir}\\mpv\\vulkan-1.dll',
    '{#ResourcesDir}\\mpv\\VulkanRT-License.txt',
    '{#ResourcesDir}\\mpv\\mpv\\fonts.conf',
    '{#ResourcesDir}\\licenses\\GPL-3.0.txt',
    '{#ResourcesDir}\\licenses\\THIRD-PARTY.md',
    '{#ResourcesDir}\\vcrt\\msvcp140.dll',
    '{#ResourcesDir}\\vcrt\\vcruntime140.dll',
    '{#ResourcesDir}\\vcrt\\vcruntime140_1.dll',
  ];
  for (const src of expectedPayload) {
    const line = files.find((l) => l.startsWith(`Source: "${src}"`));
    assert.ok(line, `[Files] 缺少白名单文件 ${src}`);
    assert.ok(!line.includes('*') && !line.includes('?'), '不得用通配符打包');
    assert.ok(line.includes('Flags: ignoreversion'));
  }
  for (const [src, dest] of [['msvcp140.dll', 'MSVCP140.dll'], ['vcruntime140.dll', 'VCRUNTIME140.dll'], ['vcruntime140_1.dll', 'VCRUNTIME140_1.dll']]) {
    const line = files.find((l) => l.includes(`vcrt\\${src}"`));
    assert.ok(line.includes('DestDir: "{app}"') && line.includes(`DestName: "${dest}"`), `${src} 必须与主 exe 同目录`);
  }
  const bootLine = files.find((l) => l.includes('redist\\{#BootstrapName}"'));
  assert.ok(bootLine && /Flags:\s*dontcopy/.test(bootLine) && !bootLine.includes('DestDir: "{app}"'), 'WebView2 bootstrapper 只嵌入安装器临时目录，不随程序安装');
  assert.equal(files.some((l) => /\.(pdb|zip|log|cache)\\?/i.test(l)), false);
  assert.ok(!/src-tauri\\(src|native|target\\debug|target\\release\\bundle)/i.test(section('Files').replace(/^;.*$/gm, '')));

  // 三路径退出策略：同一新版安装只温和请求；旧版迁移和卸载共用目录强杀，但只在各自调用前检查进程已退出
  const code = iss.slice(iss.indexOf('[Code]'));
  for (const fn of ['function WaitForPidToExit', 'function AskAppToExit', 'function IsImageInDir', 'function TerminateProcessesInDir', 'function TerminateInstalledProcesses', 'function PrepareToInstall', 'function InitializeUninstall', 'function RelaunchRequested', 'procedure CurUninstallStepChanged', 'function EnsureWebView2', 'function MigrateLegacyInstall']) {
    assert.ok(code.includes(fn), `[Code] missing ${fn}`);
  }
  // 排除 external 声明行，真正调用只允许一处，且在共享目录强杀函数体内。
  const terminateCalls = [...code.matchAll(/^\s*(?:if not\s+)?WinTerminateProcess\(/gm)];
  assert.equal(terminateCalls.length, 1, 'TerminateProcess 只能出现在共享目录强杀函数里一次');
  const helperStart = code.indexOf('function TerminateProcessesInDir');
  const helperEnd = code.indexOf('\nfunction ', helperStart + 1);
  assert.ok(helperStart > 0 && helperEnd > helperStart, '无法定位 TerminateProcessesInDir 函数体');
  assert.ok(terminateCalls[0].index > helperStart && terminateCalls[0].index < helperEnd, '强杀调用只能在 TerminateProcessesInDir 函数体内');
  const bodyOf = (name) => {
    const start = code.indexOf(`function ${name}`);
    assert.ok(start >= 0, `missing function ${name}`);
    const end = code.indexOf('\nfunction ', start + 1);
    return code.slice(start, end > 0 ? end : undefined);
  };
  assert.ok(!/WinTerminateProcess|TerminateProcessesInDir/.test(bodyOf('WaitForPidToExit')), '等待进程的函数不能强杀');
  assert.ok(!/WinTerminateProcess|TerminateProcessesInDir/.test(bodyOf('AskAppToExit')), '同一新版安装只温和请求退出');
  assert.match(bodyOf('TerminateInstalledProcesses'), /Result := TerminateProcessesInDir\(ExpandConstant\('\{app\}'\)\);/);
  assert.match(code, /CurUninstallStepChanged[\s\S]*?if not TerminateInstalledProcesses then[\s\S]*?RaiseException\(CustomMessage\('UninstallKillFailed'\)\)/);
  const initUn = /function InitializeUninstall\(\): Boolean;\s*begin\s*Result := True;\s*end;/.exec(code);
  assert.ok(initUn, 'InitializeUninstall 只能返回 True');
  const prepare = bodyOf('PrepareToInstall');
  assert.ok(prepare.includes("StrToIntDef(ExpandConstant('{param:WAITPID|}'), 0)"));
  assert.ok(prepare.includes('SELF_UPDATE_WAIT_MS') && prepare.includes('INTERACTIVE_EXIT_WAIT_MS'));
  assert.ok(prepare.includes('AskAppToExit(INTERACTIVE_EXIT_WAIT_MS)'));
  assert.match(prepare, /if not MigrateLegacyInstall\(ErrorMsg\) then\s*Result := ErrorMsg;/);
  assert.match(code, /RegDeleteValue\(HKCU, RUN_KEY, '\{#AutostartValueName\}'\)/);
  assert.match(code, /RegDeleteValue\(HKCU, STARTUP_APPROVED_RUN_KEY, '\{#AutostartValueName\}'\)/);
  // 旧版运行中：先按旧安装目录强杀进程树并等 signaled，再静默调用旧卸载器；不得提示用户先退出。
  assert.ok(!/IsLegacyInstallBusy|LegacyAppRunning/.test(iss), '旧版迁移已改为直接结束旧版进程，不得保留请用户退出的中止分支');
  const migrate = bodyOf('MigrateLegacyInstall');
  const migrateKillAt = migrate.indexOf('TerminateProcessesInDir(Dir)');
  const migrateExecAt = migrate.indexOf("Exec(Uninstaller, '/S'");
  assert.ok(migrateKillAt > 0, 'MigrateLegacyInstall 必须先强杀旧安装目录的进程树');
  assert.ok(migrateExecAt > migrateKillAt, '强杀旧版进程必须在调用旧卸载器之前');
  assert.match(migrate, /if not TerminateProcessesInDir\(Dir\) then\s*begin[\s\S]*?LegacyMigrationFailed[\s\S]*?Result := False;[\s\S]*?Exit;\s*end;/);
  assert.ok(migrate.includes("Exec(Uninstaller, '/S'"), '旧 NSIS 自有卸载器在旧进程退出后静默调用');
  assert.ok(iss.includes('Source: "redist\\{#BootstrapName}"'));
  // UTF-8 BOM：原始中文字面量在 Inno 编译器中保持正确编码
  assert.deepEqual([...fs.readFileSync(path.join(ROOT, 'installer', 'DanmukuVideoPlayer.iss')).subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'iss 必须 UTF-8 with BOM');
  console.log('Inno template static contract: ok');
}

// ---- Rust 应用侧与安装器共享契约 ----
{
  const exitRs = read('src-tauri/src/installer_exit.rs');
  const iss = read('installer/DanmukuVideoPlayer.iss');
  const exitConst = (name) => {
    const m = new RegExp(`const ${name}: &str = r?\"([^\"]+)\"`).exec(exitRs);
    assert.ok(m, `missing Rust const ${name}`);
    return m[1];
  };
  const define = (name) => new RegExp(`^#define\\s+${name}\\s+"([^"]+)"`, 'm').exec(iss)[1];
  assert.equal(define('AppWindowClass'), exitConst('ANCHOR_CLASS'));
  assert.equal(define('AppLivenessMutex'), exitConst('LIFETIME_MUTEX'));
  assert.match(exitRs, /pub const WM_GRACEFUL_EXIT: u32 = 0x8040;/);
  assert.equal(define('AppExitMessage'), '$8040');
  assert.ok(exitRs.includes('CreateWindowExW') && exitRs.includes('WS_POPUP') && !exitRs.includes('HWND_MESSAGE'));
  assert.ok(exitRs.includes('CreateMutexW') && exitRs.includes('WS_EX_TOOLWINDOW'));
  assert.ok(exitRs.includes('app.exit(0)') && exitRs.includes('FRONTEND_FLUSH_GRACE'));
  const exitCodeOnly = exitRs.split(/\r?\n/).filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/TerminateProcess|std::process::exit|libc::_exit/.test(exitCodeOnly), '收到退出请求后必须走正常 Tauri 退出');
  const lib = read('src-tauri/src/lib.rs');
  assert.ok(lib.includes('installer_exit::install(app.handle().clone())'));
  assert.ok(lib.includes('installer_shutdown_ack'));
  const html = read('src/index.html');
  assert.ok(html.includes("T.event.listen('bplayer://graceful-exit'"));
  assert.ok(html.includes('saveResumePosition();') && html.includes("invoke('installer_shutdown_ack')"));

  const autoRs = read('src-tauri/src/autostart.rs');
  assert.ok(autoRs.includes('const VALUE_NAME: &str = "Danmuku Video Player"'));
  assert.ok(autoRs.includes('StartupApproved\\Run') && autoRs.includes('clear_startup_approved()?'));
  console.log('installer <-> Rust lifecycle/autostart contract: ok');
}

// ---- 自升级：Inno 参数、直接启动、下载校验与应用自升级源码 ----
{
  const updater = read('src-tauri/src/updater.rs').split('#[cfg(test)]')[0];
  for (const token of ['"/SILENT"', '"/NORESTART"', 'format!("/WAITPID={pid}")', '"/RELAUNCH=1"']) {
    assert.ok(updater.includes(token), `updater missing ${token}`);
  }
  assert.ok(!/timeout \/t|\/S \/R|install_command_line/.test(updater), '自升级不能再走 cmd timeout 或 NSIS /S /R');
  assert.ok(updater.includes('std::process::Command::new(installer)') && updater.includes('.spawn()'));
  assert.ok(updater.includes('request_graceful_exit(app)'), '只有安装器成功启动后才发起正常退出');
  assert.ok(updater.indexOf('install_and_restart(&verified.path)') < updater.indexOf('request_graceful_exit(app)'));
  assert.ok(updater.includes('verify_before_launch(&verified)'), '执行前必须复核已校验文件的大小和摘要');
  assert.ok(updater.includes('.part') && updater.includes('fs::rename(&part, &target)'), '流式写 .part，校验通过后才改名');
  assert.ok(updater.includes('cleanup_stale_updates') && updater.includes('APP_DATA') === false);
  assert.ok(updater.includes('app_data_dir()') && updater.includes('UPDATE_STAGE_DIR'));
  assert.ok(updater.includes('const ASSET_PREFIX: &str = "Danmuku.Video.Player-v";'), 'Rust 更新校验必须使用新命名产品前缀');
  assert.ok(updater.includes('const ASSET_TARGET_SUFFIX: &str = "-win-x64.exe";'), 'Rust 更新校验必须显式校验平台/架构后缀 win-x64.exe');
  const html = read('src/index.html');
  assert.ok(html.includes('/^Danmuku\\.Video\\.Player-v\\d+\\.\\d+(?:\\.\\d+)*-win-x64\\.exe$/'), '前端更新校验必须匹配 <产品名称>-v<版本号>-<平台>-<架构>.exe');
  const e2e = read('tests/test-mode-e2e.mjs');
  assert.ok(e2e.includes('Danmuku.Video.Player-v2.0.1-win-x64.exe'));
  console.log('updater handoff/integrity static contract: ok');
}

// ---- 官方 WebView2 bootstrapper ----
{
  const rel = 'installer/redist/MicrosoftEdgeWebview2Setup.exe';
  const stat = fs.statSync(path.join(ROOT, rel));
  assert.equal(stat.size, 1997576);
  assert.equal(sha256File(rel), '63e5bf691a7ef836950a28ab98dca63a0572bdadabe15a69588e61cf7f1812a1');
  const build = read('installer/build.ps1');
  assert.ok(build.includes("#requires -Version 7"));
  assert.ok(build.includes('Get-AuthenticodeSignature') && build.includes("$bootSig.Status -ne 'Valid'"));
  assert.ok(build.includes('Microsoft Corporation'));
  assert.ok(build.includes("'build', '--no-bundle'"));
  assert.ok(build.includes('--no-bundle') && build.includes('build') && !build.includes("Invoke-Checked 'Tauri build' 'node' @($tauriCli, 'build')"));
  assert.ok(build.includes('"/DAppVersion=$version"'));
  assert.ok(build.includes('$installerName = "Danmuku.Video.Player-v$version-win-x64.exe"'), '构建脚本必须按 <产品名称>-v<版本号>-<平台>-<架构>.exe 命名');
  assert.ok(build.includes('Get-FileHash') && build.includes('release-manifest.mjs'));
  assert.ok(build.includes("$manifest.version -ne $version"));
  console.log('official WebView2 bootstrapper + build script: ok');
}

// ---- 静态更新清单 latest.json（固定 Inno 命名：<产品名称>-v<版本号>-<平台>-<架构>.exe） ----
{
  assert.equal(installerNameFor('2.1.0'), 'Danmuku.Video.Player-v2.1.0-win-x64.exe');
  assert.equal(installerNameFor('2.0.2'), 'Danmuku.Video.Player-v2.0.2-win-x64.exe');
  for (const bad of ['2.1.0-beta', 'v2.1.0', '2.1', '2.x.0', '../2.1.0']) {
    assert.throws(() => installerNameFor(bad), '安装包命名不接受非数值版本或自带 v 前缀的版本');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bplayer-manifest-'));
  try {
    const version = '2.1.0';
    const installerName = installerNameFor(version);
    assert.equal(installerName, 'Danmuku.Video.Player-v2.1.0-win-x64.exe');
    const body = Buffer.from('fake-inno-installer-bytes');
    fs.writeFileSync(path.join(dir, installerName), body);
    const written = writeLatestManifestForInstaller({
      bundleDir: dir,
      installerName,
      version,
      notes: '修复问题\n优化体验',
    });
    assert.equal(written.manifestPath, path.join(dir, 'latest.json'));
    const text = fs.readFileSync(written.manifestPath, 'utf8');
    assert.equal(text.charCodeAt(0), '{'.charCodeAt(0), 'no BOM');
    const manifest = JSON.parse(text);
    assert.equal(manifest.version, version);
    assert.equal(manifest.notes, '修复问题\n优化体验');
    const asset = manifest.platforms['windows-x64'];
    assert.equal(asset.name, installerName);
    assert.equal(asset.size, body.length);
    assert.equal(asset.sha256, crypto.createHash('sha256').update(body).digest('hex'));
    assert.equal(asset.url, 'https://github.com/tiny-andr/danmuku-video-player/releases/download/v2.1.0/Danmuku.Video.Player-v2.1.0-win-x64.exe');
    assert.equal(releaseAssetUrl('tiny-andr/danmuku-video-player', 'v2.1.0', installerName), asset.url);

    // 旧 NSIS 名、旧 Inno 的 -Setup-版本号 命名、缺 v/平台/架构的变体、版本不一致、非数值版本、非法摘要全部直接失败。
    assert.throws(() => writeLatestManifestForInstaller({ bundleDir: dir, installerName: 'Danmuku.Video.Player_2.1.0_x64-setup.exe', version, notes: '' }));
    assert.throws(() => writeLatestManifestForInstaller({ bundleDir: dir, installerName: 'DanmukuVideoPlayer-Setup-2.1.0.exe', version, notes: '' }));
    for (const badName of [
      'Danmuku.Video.Player-2.1.0-win-x64.exe',
      'Danmuku.Video.Player-vv2.1.0-win-x64.exe',
      'Danmuku.Video.Player-v2.1.0-win-arm64.exe',
      'Danmuku.Video.Player-v2.1.0-windows-x64.exe',
      'Danmuku.Video.Player-Setup-v2.1.0-win-x64.exe',
    ]) {
      assert.throws(() => writeLatestManifestForInstaller({ bundleDir: dir, installerName: badName, version, notes: '' }), `不得接受变体名: ${badName}`);
    }
    assert.throws(() => writeLatestManifestForInstaller({ bundleDir: dir, installerName, version: '2.2.0', notes: '' }));
    assert.throws(() => writeLatestManifestForInstaller({ bundleDir: dir, installerName: installerNameFor('2.2.0-beta'), version: '2.2.0-beta', notes: '' }));
    assert.throws(() => buildManifest({ version, installerName, size: body.length, sha256: 'not-a-sha' }));
    assert.throws(() => buildManifest({ version, installerName: '../evil.exe', size: body.length, sha256: 'a'.repeat(64) }));
    assert.throws(() => buildManifest({ version: '2.2.0-beta', installerName: installerNameFor('2.2.0-beta'), size: body.length, sha256: 'a'.repeat(64) }));
    console.log('release-manifest (Inno naming): ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log('installer-filename (Inno packaging contract suite): ok');
