; ============================================================================
; Danmuku Video Player — standard per-user Windows installer (Inno Setup 6.x)
;
; Formal Windows packaging is owned here. Tauri only builds the application
; executable/resources; `installer/build.ps1` reads the single version source,
; runs `tauri build --no-bundle`, passes /DAppVersion and compiles this script.
; ============================================================================

#ifndef AppVersion
  #define AppVersion "2.0.2"
#endif

; ---- PRODUCT FACTS ---------------------------------------------------------
#define AppId "{{C2408FED-57A2-4CB7-AFFD-77244BED150B}"
#define AppName "Danmuku Video Player"
#define AppExeName "danmuku-video-player.exe"
#define AppPublisher "tiny-andr"
#define AppUrl "https://github.com/tiny-andr/danmuku-video-player"
#define RepoFilesDir "..\src-tauri\target\release"
#define ResourcesDir "..\src-tauri\resources"
#define SetupIcon "..\src-tauri\icons\icon.ico"
#define OutputDir "..\dist"
#define BootstrapName "MicrosoftEdgeWebview2Setup.exe"
; Must match src-tauri/src/autostart.rs VALUE_NAME.
#define AutostartValueName "Danmuku Video Player"
; Must match src-tauri/src/installer_exit.rs and tests/installer-filename.mjs.
#define AppWindowClass "DanmukuVideoPlayer.InstallerAnchor"
#define AppLivenessMutex "Local\DanmukuVideoPlayer.InstallerLifecycle"
#define AppExitMessage "$8040"
; ---------------------------------------------------------------------------

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
AppUpdatesURL={#AppUrl}
VersionInfoVersion={#AppVersion}.0
VersionInfoProductVersion={#AppVersion}.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppName} Setup
VersionInfoProductName={#AppName}
VersionInfoCopyright=GPL-3.0-or-later
; Per-user install: no elevation, user-writable directory, HKCU uninstall entry.
DefaultDirName={localappdata}\Programs\{#AppName}
PrivilegesRequired=lowest
UsedUserAreasWarning=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableWelcomePage=no
AllowUNCPath=no
OutputDir={#OutputDir}
; Fixed naming rule: <ProductName>-v<version>-<platform>-<arch>.exe, e.g. Danmuku.Video.Player-v2.0.2-win-x64.exe.
; The version gets a literal "v" prefix; win-x64 is the explicit lowercase platform/arch.
; Must match build.ps1, scripts/release-manifest.mjs, updater.rs and index.html.
OutputBaseFilename=Danmuku.Video.Player-v{#AppVersion}-win-x64
SetupIconFile={#SetupIcon}
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; [Code] owns Setup's graceful exit handshake. Restart Manager must not race it.
CloseApplications=no
RestartApplications=no

[Languages]
; The application UI and documentation are Simplified Chinese only.
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[CustomMessages]
chinesesimplified.AutostartTask=随 Windows 启动 {#AppName}
chinesesimplified.WaitForExitFailed=正在运行的旧版本没有在时限内正常退出，安装已取消，尚未修改任何程序文件。请正常退出程序（包括托盘图标及 mpv 子进程）后重新运行安装程序。
chinesesimplified.AppMustExit=程序仍在运行且未能及时正常退出，安装已取消，尚未修改任何程序文件。请正常关闭程序（包括托盘图标）后重新运行安装程序。
chinesesimplified.UninstallKillFailed=无法结束正在从安装目录运行的程序，卸载已取消，尚未删除任何程序文件。
chinesesimplified.WebView2InstallFailed=无法安装或检测到 Microsoft Edge WebView2 运行时。首次安装需要联网下载运行时，请检查网络后重新运行安装程序。
chinesesimplified.LegacyMigrationFailed=无法结束旧版正在运行的程序或安全清理旧版 NSIS 安装（%1）。安装已取消，未改动新版文件；请确认当前用户有权结束旧版进程（例如旧版未以管理员身份运行）后重新运行安装程序。

[Tasks]
; Desktop shortcut: checked by default; user may opt out.
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
; Start with Windows: opt-in only, unchecked by default. For a legacy upgrade that
; previously enabled autostart, [Code] preselects this task so the choice survives.
Name: "autostart"; Description: "{cm:AutostartTask}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Release payload whitelist. Main exe and app-local VC runtime DLLs must sit together.
Source: "{#RepoFilesDir}\{#AppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#ResourcesDir}\mpv\mpv.exe"; DestDir: "{app}\mpv"; Flags: ignoreversion
Source: "{#ResourcesDir}\mpv\mpv.com"; DestDir: "{app}\mpv"; Flags: ignoreversion
Source: "{#ResourcesDir}\mpv\vulkan-1.dll"; DestDir: "{app}\mpv"; Flags: ignoreversion
Source: "{#ResourcesDir}\mpv\VulkanRT-License.txt"; DestDir: "{app}\mpv"; Flags: ignoreversion
Source: "{#ResourcesDir}\mpv\mpv\fonts.conf"; DestDir: "{app}\mpv\mpv"; Flags: ignoreversion
Source: "{#ResourcesDir}\licenses\GPL-3.0.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "{#ResourcesDir}\licenses\THIRD-PARTY.md"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "{#ResourcesDir}\vcrt\msvcp140.dll"; DestDir: "{app}"; DestName: "MSVCP140.dll"; Flags: ignoreversion
Source: "{#ResourcesDir}\vcrt\vcruntime140.dll"; DestDir: "{app}"; DestName: "VCRUNTIME140.dll"; Flags: ignoreversion
Source: "{#ResourcesDir}\vcrt\vcruntime140_1.dll"; DestDir: "{app}"; DestName: "VCRUNTIME140_1.dll"; Flags: ignoreversion
; Official Microsoft-signed Evergreen bootstrapper, embedded in Setup and extracted to
; {tmp} only when WebView2 is missing. It is installer machinery, not app payload.
Source: "redist\{#BootstrapName}"; Flags: dontcopy

[InstallDelete]
; Earlier Inno builds installed only the same current payload; retired files, if any
; are listed here explicitly. Legacy NSIS installs are migrated in [Code] instead.

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Registry]
; Written only when the user ticks autostart (unchecked by default for fresh install).
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "{#AutostartValueName}"; ValueData: """{app}\{#AppExeName}"""; Tasks: autostart; Flags: uninsdeletevalue

[Run]
; Finish-page checkbox in interactive wizard, checked by default; skipped when silent.
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent
; Silent self-upgrade relaunch: only when the caller explicitly passed /RELAUNCH=1.
Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; Flags: nowait; Check: RelaunchRequested

[Code]
type
  TProcessEntry32W = record
    dwSize: DWORD;
    cntUsage: DWORD;
    th32ProcessID: DWORD;
    th32DefaultHeapID: DWORD;
    th32ModuleID: DWORD;
    cntThreads: DWORD;
    th32ParentProcessID: DWORD;
    pcPriClassBase: Longint;
    dwFlags: DWORD;
    szExeFile: array[0..259] of Char;
  end;

const
  WM_GRACEFUL_EXIT = {#AppExitMessage};
  PROCESS_SYNCHRONIZE = $00100000;
  PROCESS_TERMINATE = $0001;
  PROCESS_QUERY_LIMITED_INFORMATION = $1000;
  TH32CS_SNAPPROCESS = $00000002;
  INVALID_HANDLE_VALUE = $FFFFFFFF;
  MAX_EXE_PATH = 1024;
  WAIT_SIGNALED = 0;
  ERROR_INVALID_PARAMETER = 87;
  ERROR_FILE_NOT_FOUND = 2;
  SELF_UPDATE_WAIT_MS = 120000;
  INTERACTIVE_EXIT_WAIT_MS = 30000;
  KILL_WAIT_MS = 10000;
  RUN_KEY = 'Software\Microsoft\Windows\CurrentVersion\Run';
  STARTUP_APPROVED_RUN_KEY = 'Software\Microsoft\Windows\Explorer\StartupApproved\Run';
  LEGACY_UNINSTALL_KEY = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\Danmuku Video Player';
  LEGACY_VENDOR_KEY = 'Software\danmuku\Danmuku Video Player';
  LEGACY_OLD_VENDOR_KEY = 'Software\danmuku';
  WEBVIEW2_CLIENT_KEY = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

var
  LegacyMigrationDir: String;
  LegacyAutostartWasEnabled: Boolean;
  LegacyAutostartOffered: Boolean;

function WinOpenProcess(DesiredAccess: DWORD; InheritHandle: BOOL; ProcessId: DWORD): THandle;
  external 'OpenProcess@kernel32.dll stdcall';
function WinTerminateProcess(Process: THandle; ExitCode: DWORD): BOOL;
  external 'TerminateProcess@kernel32.dll stdcall';
function WinGetCurrentProcessId: DWORD;
  external 'GetCurrentProcessId@kernel32.dll stdcall';
function WinCreateToolhelp32Snapshot(Flags, ProcessId: DWORD): DWORD;
  external 'CreateToolhelp32Snapshot@kernel32.dll stdcall';
function WinProcess32First(Snapshot: DWORD; var Entry: TProcessEntry32W): BOOL;
  external 'Process32FirstW@kernel32.dll stdcall';
function WinProcess32Next(Snapshot: DWORD; var Entry: TProcessEntry32W): BOOL;
  external 'Process32NextW@kernel32.dll stdcall';
function WinQueryFullProcessImageName(Process: THandle; Flags: DWORD; ExeName: String; var Size: DWORD): BOOL;
  external 'QueryFullProcessImageNameW@kernel32.dll stdcall';
function WinWaitForSingleObject(Handle: THandle; Milliseconds: DWORD): DWORD;
  external 'WaitForSingleObject@kernel32.dll stdcall';
function WinCloseHandle(Handle: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';
function WinPostMessage(Window: HWND; Msg: UINT; WParam: Longint; LParam: Longint): BOOL;
  external 'PostMessageW@user32.dll stdcall';
function WinThreadProcessId(Window: HWND; var ProcessId: DWORD): DWORD;
  external 'GetWindowThreadProcessId@user32.dll stdcall';
function WinGetLastError: DWORD;
  external 'GetLastError@kernel32.dll stdcall';

{ True only once the process object is signaled. OpenProcess failure is not success:
  only "no such process" counts as gone. }
function WaitForPidToExit(ProcessId: DWORD; TimeoutMs: DWORD): Boolean;
var
  ProcessHandle: THandle;
  WaitResult: DWORD;
  LastError: DWORD;
begin
  Result := False;
  if ProcessId = 0 then
  begin
    Result := True;
    Exit;
  end;
  ProcessHandle := WinOpenProcess(PROCESS_SYNCHRONIZE, False, ProcessId);
  if ProcessHandle = 0 then
  begin
    LastError := WinGetLastError;
    Result := LastError = ERROR_INVALID_PARAMETER;
    Exit;
  end;
  WaitResult := WinWaitForSingleObject(ProcessHandle, TimeoutMs);
  WinCloseHandle(ProcessHandle);
  Result := WaitResult = WAIT_SIGNALED;
end;

{ Ask the running app to leave gracefully, then wait for its process to end.
  Returns False on timeout OR when the app is alive but cannot be signalled. }
function AskAppToExit(TimeoutMs: DWORD): Boolean;
var
  Window: HWND;
  ProcessId: DWORD;
begin
  Window := FindWindowByClassName('{#AppWindowClass}');
  if Window = 0 then
  begin
    { No anchor window. The lifetime mutex tells "genuinely not running" apart
      from "running without a top-level anchor": the latter is refused. }
    Result := not CheckForMutexes('{#AppLivenessMutex}');
    Exit;
  end;
  ProcessId := 0;
  WinThreadProcessId(Window, ProcessId);
  if ProcessId = 0 then
  begin
    Result := not CheckForMutexes('{#AppLivenessMutex}');
    Exit;
  end;
  if not WinPostMessage(Window, WM_GRACEFUL_EXIT, 0, 0) then
  begin
    Result := False;
    Exit;
  end;
  Result := WaitForPidToExit(ProcessId, TimeoutMs);
end;

{ True when ImagePath is an executable living inside Dir. }
function IsImageInDir(const ImagePath, Dir: String): Boolean;
var
  BaseDir: String;
begin
  BaseDir := AddBackslash(Dir);
  Result := Pos(Lowercase(BaseDir), Lowercase(ImagePath)) = 1;
end;

{ SHARED FORCE-CLEANUP POLICY: terminate, do not ask. Used by both the
  uninstaller (current app directory) and legacy migration (old install
  directory). Enumerates every process, keeps those whose executable image is
  under Dir, calls TerminateProcess on each and waits until its process object
  is signaled. Returns False if anything could not be proven dead, so the
  caller aborts before touching files. }
function TerminateProcessesInDir(const Dir: String): Boolean;
var
  Snapshot: DWORD;
  Entry: TProcessEntry32W;
  CurrentPid: DWORD;
  ProcessHandle: THandle;
  ImagePath: String;
  ImageSize: DWORD;
  EntryName: String;
  FileName: String;
  WaitResult: DWORD;
  LastError: DWORD;
  I: Integer;
begin
  Result := True;
  if Trim(Dir) = '' then
  begin
    Log('Process cleanup: target directory is empty.');
    Result := False;
    Exit;
  end;
  Snapshot := WinCreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if Snapshot = INVALID_HANDLE_VALUE then
  begin
    Log('Process cleanup: CreateToolhelp32Snapshot failed.');
    Result := False;
    Exit;
  end;
  CurrentPid := WinGetCurrentProcessId;
  Entry.dwSize := SizeOf(Entry);
  if WinProcess32First(Snapshot, Entry) then
  begin
    repeat
      if (Entry.th32ProcessID <> 0) and (Entry.th32ProcessID <> CurrentPid) then
      begin
        EntryName := '';
        for I := 0 to 259 do
          if Entry.szExeFile[I] <> #0 then
            EntryName := EntryName + Entry.szExeFile[I];
        ProcessHandle := WinOpenProcess(PROCESS_TERMINATE or PROCESS_SYNCHRONIZE or PROCESS_QUERY_LIMITED_INFORMATION, False, Entry.th32ProcessID);
        if ProcessHandle <> 0 then
        begin
          ImagePath := '';
          ImageSize := MAX_EXE_PATH;
          SetLength(ImagePath, MAX_EXE_PATH);
          if WinQueryFullProcessImageName(ProcessHandle, 0, ImagePath, ImageSize) then
          begin
            SetLength(ImagePath, ImageSize);
            FileName := Lowercase(ExtractFileName(ImagePath));
            if (Copy(FileName, 1, 5) <> 'unins') and IsImageInDir(ImagePath, Dir) then
            begin
              Log('Process cleanup: terminating ' + ImagePath);
              if not WinTerminateProcess(ProcessHandle, 1) then
                Log('Process cleanup: TerminateProcess returned false; verifying exit.');
              WaitResult := WinWaitForSingleObject(ProcessHandle, KILL_WAIT_MS);
              if WaitResult <> WAIT_SIGNALED then
              begin
                Log('Process cleanup: process still alive after termination.');
                Result := False;
              end;
            end;
          end
          else if Lowercase(EntryName) = Lowercase('{#AppExeName}') then
          begin
            Log('Process cleanup: cannot query image path of ' + EntryName);
            Result := False;
          end;
          WinCloseHandle(ProcessHandle);
        end
        else if Lowercase(EntryName) = Lowercase('{#AppExeName}') then
        begin
          LastError := WinGetLastError;
          if LastError <> ERROR_INVALID_PARAMETER then
          begin
            Log('Process cleanup: cannot open ' + EntryName + ' for termination.');
            Result := False;
          end;
        end;
      end;
    until not WinProcess32Next(Snapshot, Entry);
  end;
  WinCloseHandle(Snapshot);
end;

{ UNINSTALL: clear every process started from this installation before Inno
  removes any program file. User data lives outside the app directory and is
  untouched. }
function TerminateInstalledProcesses: Boolean;
begin
  Result := TerminateProcessesInDir(ExpandConstant('{app}'));
end;

{ ---- WebView2 runtime prerequisite ----------------------------------------

  Tauri's WebView2 loader needs the Evergreen runtime. A clean Windows machine
  may not have it; we embed Microsoft's signed official bootstrapper and run it
  silently only when the runtime is absent. It needs network for first install. }
function HasWebView2Value(const Root: Integer; const SubKey: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(Root, SubKey, 'pv', Version)
    and (Trim(Version) <> '') and (Trim(Version) <> '0.0.0.0');
end;

function IsWebView2Installed: Boolean;
begin
  Result := HasWebView2Value(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\' + WEBVIEW2_CLIENT_KEY)
    or HasWebView2Value(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\' + WEBVIEW2_CLIENT_KEY)
    or HasWebView2Value(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WEBVIEW2_CLIENT_KEY);
end;

function EnsureWebView2: String;
var
  ResultCode: Integer;
begin
  Result := '';
  if IsWebView2Installed then
    Exit;
  Log('WebView2 runtime missing; installing official Evergreen bootstrapper silently.');
  ExtractTemporaryFile('{#BootstrapName}');
  if not Exec(ExpandConstant('{tmp}\{#BootstrapName}'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    Result := CustomMessage('WebView2InstallFailed');
    Exit;
  end;
  if (ResultCode <> 0) or not IsWebView2Installed then
  begin
    Log('WebView2 bootstrapper failed, exit code ' + IntToStr(ResultCode));
    Result := CustomMessage('WebView2InstallFailed');
  end;
end;

{ ---- Legacy Tauri/NSIS -> Inno one-time migration -------------------------

  Old releases installed per-user to %LOCALAPPDATA%\Danmuku Video Player and
  registered under the product-name uninstall key. The old updater only speaks
  NSIS /S /R, so this migration is deliberately performed by the first manual
  Inno install. User data (%APPDATA%/%LOCALAPPDATA%\com.danmuku.video.player)
  is never touched. The old app does not know our private exit handshake, so
  before running its uninstaller we terminate every process under the legacy
  directory and wait until all are signaled; we never stop here to ask the
  user to close the old version first. If any target cannot be proven dead,
  migration aborts before touching files. }
function StripOuterQuotes(const Value: String): String;
var
  S: String;
begin
  S := Trim(Value);
  if (Length(S) >= 2) and (S[1] = '"') and (S[Length(S)] = '"') then
    S := Copy(S, 2, Length(S) - 2);
  Result := S;
end;

function GetLegacyInstallDir(var Dir: String): Boolean;
var
  Location: String;
  Uninstaller: String;
  MainExe: String;
begin
  Result := False;
  Dir := '';
  if RegQueryStringValue(HKCU, LEGACY_VENDOR_KEY, '', Location) then
  begin
    Location := StripOuterQuotes(Location);
    if (Trim(Location) <> '') and (Pos(':', Location) > 1) then
      Dir := Location;
  end;
  if (Dir = '') and RegQueryStringValue(HKCU, LEGACY_UNINSTALL_KEY, 'InstallLocation', Location) then
  begin
    Location := StripOuterQuotes(Location);
    if (Trim(Location) <> '') and (Pos(':', Location) > 1) then
      Dir := Location;
  end;
  if Dir = '' then
    Dir := AddBackslash(GetEnv('LOCALAPPDATA')) + '{#AppName}';
  Uninstaller := AddBackslash(Dir) + 'uninstall.exe';
  MainExe := AddBackslash(Dir) + '{#AppExeName}';
  Result := RegKeyExists(HKCU, LEGACY_UNINSTALL_KEY)
    or FileExists(Uninstaller) or FileExists(MainExe);
end;

function MigrateLegacyInstall(var ErrorMsg: String): Boolean;
var
  Dir: String;
  Uninstaller: String;
  MainExe: String;
  ResultCode: Integer;
  I: Integer;
  Gone: Boolean;
begin
  Result := True;
  ErrorMsg := '';
  Dir := LegacyMigrationDir;
  if Dir = '' then
    Exit;
  { The old NSIS app predates our anchor window/mutex handshake, so AskAppToExit
    left it running. Terminate the legacy directory's whole process tree (main
    app, mpv/helpers) and wait until each is signaled before the old uninstaller
    touches files. Never stop here with a "please exit the old version" page. }
  if not TerminateProcessesInDir(Dir) then
  begin
    Log('Legacy migration: could not prove every legacy process exited.');
    ErrorMsg := FmtMessage(CustomMessage('LegacyMigrationFailed'), [Dir]);
    Result := False;
    Exit;
  end;
  Uninstaller := AddBackslash(Dir) + 'uninstall.exe';
  MainExe := AddBackslash(Dir) + '{#AppExeName}';
  if FileExists(Uninstaller) then
  begin
    Log('Migrating legacy NSIS install at ' + Dir + ' using its own silent uninstaller.');
    { Safe: TerminateProcessesInDir proved every legacy process already exited. }
    if not Exec(Uninstaller, '/S', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      ErrorMsg := FmtMessage(CustomMessage('LegacyMigrationFailed'), [Dir]);
      Result := False;
      Exit;
    end;
    { NSIS may hand off to a temp copy and return early; wait until its own
      uninstall registration, main exe and directory are actually gone. }
    Gone := False;
    for I := 0 to 599 do
    begin
      if not RegKeyExists(HKCU, LEGACY_UNINSTALL_KEY)
        and not FileExists(MainExe) and not FileExists(Uninstaller)
        and not DirExists(Dir) then
      begin
        Gone := True;
        Break;
      end;
      Sleep(100);
    end;
    if not Gone then
    begin
      Log('Legacy NSIS uninstall did not finish cleanly.');
      ErrorMsg := FmtMessage(CustomMessage('LegacyMigrationFailed'), [Dir]);
      Result := False;
      Exit;
    end;
  end
  else if FileExists(MainExe) then
  begin
    { Broken legacy install with executable but no uninstaller: do not guess. }
    ErrorMsg := FmtMessage(CustomMessage('LegacyMigrationFailed'), [Dir]);
    Result := False;
    Exit;
  end
  else
  begin
    { Only stale registration/leftover metadata remain. }
    if RegKeyExists(HKCU, LEGACY_UNINSTALL_KEY) then
      RegDeleteKeyIncludingSubkeys(HKCU, LEGACY_UNINSTALL_KEY);
    if FileExists(Uninstaller) then
      DeleteFile(Uninstaller);
  end;
  { Old uninstaller leaves vendor install-location metadata on normal uninstall. }
  if RegKeyExists(HKCU, LEGACY_VENDOR_KEY) then
    RegDeleteKeyIncludingSubkeys(HKCU, LEGACY_VENDOR_KEY);
  RegDeleteKeyIfEmpty(HKCU, LEGACY_OLD_VENDOR_KEY);
  LegacyMigrationDir := '';
end;

{ ---- Setup lifecycle ------------------------------------------------------ }

function InitializeSetup: Boolean;
var
  Dir: String;
  RunValue: String;
begin
  LegacyMigrationDir := '';
  LegacyAutostartWasEnabled := False;
  LegacyAutostartOffered := False;
  if GetLegacyInstallDir(Dir) then
  begin
    LegacyMigrationDir := Dir;
    LegacyAutostartWasEnabled := RegQueryStringValue(HKCU, RUN_KEY, '{#AutostartValueName}', RunValue)
      and (Trim(RunValue) <> '');
    Log('Legacy NSIS install detected at ' + Dir + '; legacy autostart=' + IntToStr(Ord(LegacyAutostartWasEnabled)));
  end;
  Result := True;
end;

{ Pre-select autostart only for a migrating user who already had it enabled.
  Fresh installs keep the template default: unchecked and opt-in. }
procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpSelectTasks) and LegacyAutostartWasEnabled and not LegacyAutostartOffered then
  begin
    LegacyAutostartOffered := True;
    WizardSelectTasks('autostart');
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  RunValue: String;
begin
  if CurStep = ssPostInstall then
  begin
    { Silent migration has no task page interaction. Preserve a legacy opt-in
      explicitly if the task was not already offered/selected above. }
    if LegacyAutostartWasEnabled and not LegacyAutostartOffered then
    begin
      RunValue := '"' + ExpandConstant('{app}\{#AppExeName}') + '"';
      RegWriteStringValue(HKCU, RUN_KEY, '{#AutostartValueName}', RunValue);
    end;
  end;
end;

{ Called by Setup before any file is installed. Returning non-empty aborts. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  LauncherPid: DWORD;
  ErrorMsg: String;
begin
  Result := '';
  NeedsRestart := False;
  Result := EnsureWebView2;
  if Result <> '' then
    Exit;
  { Self-upgrade path: the updater passed /WAITPID=<its own pid>, launched us,
    and is now exiting through its normal shutdown path. }
  LauncherPid := StrToIntDef(ExpandConstant('{param:WAITPID|}'), 0);
  if LauncherPid <> 0 then
  begin
    if not WaitForPidToExit(LauncherPid, SELF_UPDATE_WAIT_MS) then
    begin
      Result := CustomMessage('WaitForExitFailed');
      Exit;
    end;
  end;
  { Same new app instance: request a graceful exit and wait. Legacy NSIS apps
    do not know this handshake; MigrateLegacyInstall terminates them instead. }
  if not AskAppToExit(INTERACTIVE_EXIT_WAIT_MS) then
  begin
    Result := CustomMessage('AppMustExit');
    Exit;
  end;
  if not MigrateLegacyInstall(ErrorMsg) then
    Result := ErrorMsg;
end;

{ No prompt and no early exit request: runs before the user confirms uninstall. }
function InitializeUninstall(): Boolean;
begin
  Result := True;
end;

function RelaunchRequested: Boolean;
begin
  Result := ExpandConstant('{param:RELAUNCH|0}') = '1';
end;

{ Inno's uninstaller does not use Restart Manager. Stop this app's processes
  first, after user confirmation and before Inno deletes installed files, then
  remove only registrations this app owns. User data directories are untouched. }
procedure CurUninstallStepChanged(UninstallStep: TUninstallStep);
begin
  if UninstallStep = usUninstall then
  begin
    if not TerminateInstalledProcesses then
      RaiseException(CustomMessage('UninstallKillFailed'));
    RegDeleteValue(HKCU, RUN_KEY, '{#AutostartValueName}');
    RegDeleteValue(HKCU, STARTUP_APPROVED_RUN_KEY, '{#AutostartValueName}');
  end;
end;
