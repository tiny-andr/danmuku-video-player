# Fetches the pinned mpv runtime that ships with the desktop app under
# src-tauri/resources/mpv: mpv.exe + mpv.com + mpv/fonts.conf from the zhongfly
# build, plus vulkan-1.dll (mpv.exe hard-imports it) and its license text from
# the official LunarG Vulkan Runtime package.
#
# The payload is not committed (~120 MiB of binaries); run this once before the
# first build. Later runs are a no-op while every pinned file is present and
# `mpv.exe --version` succeeds. Both archives are verified against pinned
# SHA256 digests, unpacked in tmp/, and moved into place with a directory swap,
# so a failed run never leaves a half-populated runtime directory behind.
#
#   pwsh -NoProfile -File scripts/fetch-mpv.ps1
#   pwsh -NoProfile -File scripts/fetch-mpv.ps1 -DryRun
#   pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Force
#   pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Dest tmp/mpv-runtime
#
# GitHub may be unreachable directly; pass a proxy when needed (the script also
# picks up $env:https_proxy / $env:http_proxy if set):
#   $env:https_proxy = "http://127.0.0.1:7897"; pwsh -NoProfile -File scripts/fetch-mpv.ps1
#   pwsh -NoProfile -File scripts/fetch-mpv.ps1 -Proxy http://127.0.0.1:7897
#
# Artifact provenance (version, upstream URLs, SHA256, sizes, license): research/mpv-bundle.md

[CmdletBinding()]
param(
    # Pinned zhongfly release asset. Tag and asset name both carry the upstream
    # mpv commit; zhongfly keeps only the last 30 days of builds, so never use
    # "latest" here.
    [string]$Url = "https://github.com/zhongfly/mpv-winbuild/releases/download/2026-11-18-f92afa75cd/mpv-x86_64-20261118-git-f92afa75cd.7z",
    # SHA256 of the downloaded .7z archive (GitHub release asset digest).
    [string]$Sha256 = "6C99E301D8FD858DEEDA6EBE3328A74C6A9D76AC69AE63CBCC80EA634D00CB38",
    # Expected archive size in bytes; 0 disables the size check.
    [long]$Bytes = 34005295,
    # Pinned LunarG "Vulkan Runtime components" zip (the official Windows
    # distribution of the Khronos Vulkan loader). Only x64/vulkan-1.dll and its
    # license text are taken from it. mpv.exe imports vulkan-1.dll at load time
    # (plain import, not delay-load), so bundling it is what makes mpv start on
    # machines without a GPU driver / Vulkan runtime installed.
    [string]$VulkanUrl = "https://sdk.lunarg.com/sdk/download/1.4.341.0/windows/VulkanRT-X64-1.4.341.0-Components.zip",
    [string]$VulkanSha256 = "20571DCC8292B80A47D68BBBFA4094D87044041F50F4E2E1F326A01E3732B226",
    [long]$VulkanBytes = 20000413,
    # Target directory, resolved against the repository root when relative.
    [string]$Dest = "src-tauri/resources/mpv",
    # Explicit proxy URL, e.g. http://127.0.0.1:7897
    [string]$Proxy,
    # Re-download and replace the runtime even if the current one is usable.
    [switch]$Force,
    # Print the resolved configuration and exit without touching the network.
    [switch]$DryRun,
    # Keep the verified .7z in tmp/mpv-fetch after a successful install.
    [switch]$KeepArchive
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not [System.IO.Path]::IsPathRooted($Dest)) {
    $Dest = Join-Path $repoRoot $Dest
}
$Dest = [System.IO.Path]::GetFullPath($Dest)

$workDir = Join-Path $repoRoot "tmp\mpv-fetch"
$archivePart = Join-Path $workDir "mpv.7z.part"
$archive = Join-Path $workDir "mpv.7z"
$staging = Join-Path $workDir "staging"
$payload = Join-Path $workDir "payload"
$vulkanPart = Join-Path $workDir "vulkan-rt.zip.part"
$vulkanArchive = Join-Path $workDir "vulkan-rt.zip"
$vulkanStaging = Join-Path $workDir "vulkan-staging"
$backup = Join-Path $workDir ("backup-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))

$expectedSha = $Sha256.ToUpperInvariant()
if ($expectedSha -notmatch "^[0-9A-F]{64}$") {
    throw "固定的 mpv 压缩包 SHA256 不是 64 位十六进制：$Sha256"
}
$expectedVulkanSha = $VulkanSha256.ToUpperInvariant()
if ($expectedVulkanSha -notmatch "^[0-9A-F]{64}$") {
    throw "固定的 Vulkan Runtime 包 SHA256 不是 64 位十六进制：$VulkanSha256"
}

# Files that ship next to mpv.exe but are not needed at playback time: the PDF
# manual, the updater and the Explorer shell-integration scripts. Everything else
# in the archive is part of the runtime and is copied into $Dest.
$skipDirs = @("doc", "installer")
$skipFiles = @("updater.bat", "mpv-register.bat", "mpv-unregister.bat")

# What a usable runtime directory must contain. vulkan-1.dll is part of the list
# so an older install (mpv only) is repaired on the next run.
$requiredRel = @("mpv.exe", "mpv.com", "mpv\fonts.conf", "vulkan-1.dll")

function Format-Size([long]$b) {
    if ($b -ge 1MB) { return ("{0:N2} MiB" -f ($b / 1MB)) }
    if ($b -ge 1KB) { return ("{0:N1} KiB" -f ($b / 1KB)) }
    return "$b B"
}

function Get-ProxyFromEnvironment {
    foreach ($name in @("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY")) {
        $value = [System.Environment]::GetEnvironmentVariable($name)
        if (-not [string]::IsNullOrWhiteSpace($value)) { return $value }
    }
    return $null
}

# Runs `<exe> --version` with redirected stdio and returns an object with
# ExitCode/StdOut, or $null when the process cannot be started or times out.
# Redirecting is required: mpv.exe is a GUI-subsystem binary, so a plain
# `& mpv.exe --version` from PowerShell prints nothing and returns at once.
function Invoke-MpvVersion([string]$ExePath) {
    if (-not (Test-Path -LiteralPath $ExePath)) { return $null }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = "--version"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    try {
        $process = [System.Diagnostics.Process]::Start($psi)
        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $exited = $process.WaitForExit(15000)
        if (-not $exited) {
            try { $process.Kill() } catch { }
            return $null
        }
        return [pscustomobject]@{ ExitCode = $process.ExitCode; StdOut = $stdout; StdErr = $stderr }
    } catch {
        return $null
    }
}

# Returns the mpv version line when $Dir holds a runnable runtime, otherwise $null.
function Test-MpvRuntime([string]$Dir) {
    foreach ($rel in $requiredRel) {
        if (-not (Test-Path -LiteralPath (Join-Path $Dir $rel))) { return $null }
    }
    $result = Invoke-MpvVersion (Join-Path $Dir "mpv.exe")
    if (-not $result -or $result.ExitCode -ne 0) { return $null }
    $line = ($result.StdOut -split "\r?\n") | Where-Object { $_ -match "^mpv v" } | Select-Object -First 1
    if (-not $line) { return $null }
    return $line.Trim()
}

# Downloads one pinned asset to $PartFile, verifies size + SHA256, then renames
# it to $TargetFile. A rejected or incomplete download is always deleted.
function Save-PinnedAsset {
    param(
        [string]$Label,
        [string]$Uri,
        [string]$PartFile,
        [string]$TargetFile,
        [string]$ExpectedSha,
        [long]$ExpectedBytes = 0,
        [string]$ProxyUrl
    )
    Remove-PathSafe $PartFile
    Write-Host ("       下载 {0} → {1}" -f $Label, $PartFile)
    $request = @{ Uri = $Uri; OutFile = $PartFile; ErrorAction = "Stop" }
    if ($ProxyUrl) { $request["Proxy"] = $ProxyUrl }
    try {
        Invoke-WebRequest @request
    } catch {
        throw ("{0} 下载失败：{1}`n  检查网络；GitHub 直连不通时加 -Proxy http://127.0.0.1:7897 或先 `$env:https_proxy = 'http://127.0.0.1:7897'。" -f $Label, $_.Exception.Message)
    }
    $size = (Get-Item -LiteralPath $PartFile).Length
    if ($ExpectedBytes -gt 0 -and $size -ne $ExpectedBytes) {
        throw ("{0} 体积不对：实际 {1} 字节，预期 {2} 字节。可能是镜像/代理返回了错误页，重跑一次或换 -Proxy。" -f $Label, $size, $ExpectedBytes)
    }
    $actual = (Get-FileHash -LiteralPath $PartFile -Algorithm SHA256).Hash
    if ($actual -ne $ExpectedSha) {
        throw ("{0} SHA256 不匹配：实际 {1}，预期 {2}。文件已丢弃，请重跑；若持续不匹配说明远端资产变了，需要更新脚本里对应的 Url/Sha256。" -f $Label, $actual, $ExpectedSha)
    }
    Write-Host ("       校验通过 {0}（{1}）" -f $Label, (Format-Size $size))
    Move-Item -LiteralPath $PartFile -Destination $TargetFile -Force
}

function Get-RelativePath([string]$BaseDir, [string]$FullPath) {
    return $FullPath.Substring($BaseDir.Length).TrimStart("\", "/")
}

function Test-Skip([string]$RelativePath) {
    $top = ($RelativePath -split "[\\/]")[0]
    if ($skipDirs -contains $top) { return $true }
    return $skipFiles -contains $RelativePath
}

# Finds a tool that can unpack .7z. 7-Zip is preferred (reference implementation
# for the LZMA2+BCJ2 archive); Windows' bundled bsdtar handles it as well and is
# present on Windows 10 1803+.
function Resolve-Extractor {
    $candidates = @(
        (Join-Path $env:ProgramFiles "7-Zip\7z.exe"),
        $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} "7-Zip\7z.exe" }),
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\7-Zip\7z.exe" })
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    $sevenZip = $candidates | Select-Object -First 1
    if (-not $sevenZip) {
        $cmd = Get-Command "7z.exe" -ErrorAction SilentlyContinue
        if ($cmd) { $sevenZip = $cmd.Source }
    }
    if ($sevenZip) { return [pscustomobject]@{ Kind = "7z"; Path = $sevenZip } }
    $tar = Get-Command "tar.exe" -ErrorAction SilentlyContinue
    if ($tar) { return [pscustomobject]@{ Kind = "tar"; Path = $tar.Source } }
    return $null
}

function Expand-Archive7z([string]$ExtractorKind, [string]$ExtractorPath, [string]$ArchivePath, [string]$OutDir) {
    if ($ExtractorKind -eq "7z") {
        & $ExtractorPath x $ArchivePath "-o$OutDir" -y | Out-Null
    } else {
        & $ExtractorPath -xf $ArchivePath -C $OutDir | Out-Null
    }
    if ($LASTEXITCODE -ne 0) {
        throw ("解压失败（{0}，退出码 {1}）。压缩包可能损坏，或该工具不支持此 7z 变体；请重跑 -Force，或安装 7-Zip 后重试。" -f $ExtractorKind, $LASTEXITCODE)
    }
}

function Remove-PathSafe([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# True once this run started touching tmp/; the finally block only cleans up in
# that case, so an idempotent "already installed" run never deletes a kept archive.
$downloaded = $false

$extractor = Resolve-Extractor
$effectiveProxy = if ($Proxy) { $Proxy } else { Get-ProxyFromEnvironment }

Write-Host "== 拉取 mpv 运行时（zhongfly/mpv-winbuild 2026-11-18，v0.42.0-101-gf92afa75c）=="
Write-Host "目标目录 : $Dest"
Write-Host "压缩包   : $Url"
Write-Host "预期 SHA256: $expectedSha"
Write-Host "Vulkan   : $VulkanUrl"
Write-Host "Vulkan SHA: $expectedVulkanSha"
Write-Host "代理     : $(if ($effectiveProxy) { $effectiveProxy } else { '(系统默认)' })"
Write-Host "解压工具 : $(if ($extractor) { "$($extractor.Kind)（$($extractor.Path)）" } else { '(未找到)' })"

if ($DryRun) {
    Write-Host "`n(DryRun) 只显示配置，不下载、不落盘。"
    exit 0
}

try {
    if (-not $Force) {
        Write-Host "`n[1/6] 检查已有运行时 ..."
        $version = Test-MpvRuntime $Dest
        if ($version) {
            Write-Host "已存在可用运行时，跳过下载：$version"
            Write-Host "如需强制重新拉取，加 -Force。"
            exit 0
        }
        if (Test-Path -LiteralPath $Dest) {
            Write-Host "目标目录已存在但不完整（缺文件或 mpv.exe --version 跑不起来），将重新落位。"
        } else {
            Write-Host "目标目录不存在，开始下载。"
        }
    } else {
        Write-Host "`n[1/6] -Force：跳过已有检查。"
    }

    if (-not $extractor) {
        throw "没有可用的解压工具：Windows 自带的 tar.exe 不存在，也没找到 7-Zip。请安装 7-Zip（https://www.7-zip.org/）后重试。"
    }

    New-Item -ItemType Directory -Force -Path $workDir | Out-Null
    Remove-PathSafe $staging
    Remove-PathSafe $payload
    Remove-PathSafe $archivePart
    Remove-PathSafe $vulkanStaging
    Remove-PathSafe $vulkanPart

    if ($PSVersionTable.PSEdition -ne "Core") {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    }

    $downloaded = $true

    Write-Host "`n[2/6] 下载 mpv 运行时压缩包 → $archivePart"
    Save-PinnedAsset -Label "mpv 运行时" -Uri $Url -PartFile $archivePart -TargetFile $archive `
        -ExpectedSha $expectedSha -ExpectedBytes $Bytes -ProxyUrl $effectiveProxy

    Write-Host "`n[3/6] 解压 mpv 运行时 → $staging"
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    Expand-Archive7z $extractor.Kind $extractor.Path $archive $staging
    if (-not (Test-Path -LiteralPath (Join-Path $staging "mpv.exe"))) {
        throw "解压结果里没有 mpv.exe，压缩包结构可能变了，请核对 -Url。"
    }

    Write-Host "`n[4/6] 下载 Vulkan 运行库（mpv.exe 的硬依赖）→ $vulkanPart"
    Save-PinnedAsset -Label "Vulkan Runtime" -Uri $VulkanUrl -PartFile $vulkanPart -TargetFile $vulkanArchive `
        -ExpectedSha $expectedVulkanSha -ExpectedBytes $VulkanBytes -ProxyUrl $effectiveProxy
    New-Item -ItemType Directory -Force -Path $vulkanStaging | Out-Null
    try {
        Expand-Archive -LiteralPath $vulkanArchive -DestinationPath $vulkanStaging -Force
    } catch {
        throw ("解压 Vulkan Runtime 组件包失败：{0}。包结构可能变了，请核对 -VulkanUrl。" -f $_.Exception.Message)
    }
    $vulkanDll = Get-ChildItem -LiteralPath $vulkanStaging -Recurse -File -Filter "vulkan-1.dll" |
        Where-Object { $_.Directory.Name -eq "x64" } | Select-Object -First 1
    if (-not $vulkanDll) {
        $vulkanDll = Get-ChildItem -LiteralPath $vulkanStaging -Recurse -File -Filter "vulkan-1.dll" |
            Select-Object -First 1
    }
    if (-not $vulkanDll) {
        throw "Vulkan Runtime 组件包里没有 vulkan-1.dll（x86/x64 都没找到），请核对 -VulkanUrl。"
    }
    if ($vulkanDll.Directory.Name -ne "x64") {
        throw "Vulkan Runtime 组件包里只找到非 x64 的 vulkan-1.dll（{0}），本应用是 64 位，需要 x64 版本。" -f $vulkanDll.FullName
    }
    $vulkanLicense = Get-ChildItem -LiteralPath $vulkanStaging -Recurse -File -Filter "*License*.txt" |
        Select-Object -First 1
    Write-Host ("       取用 {0}（{1}）" -f $vulkanDll.FullName.Replace($vulkanStaging, "…"), (Format-Size $vulkanDll.Length))

    Write-Host "`n[5/6] 组装运行时（跳过文档 / 更新器 / 资源管理器注册脚本）"
    New-Item -ItemType Directory -Force -Path $payload | Out-Null
    $copied = @()
    $skipped = @()
    foreach ($file in (Get-ChildItem -LiteralPath $staging -Recurse -File)) {
        $rel = Get-RelativePath $staging $file.FullName
        if (Test-Skip $rel) {
            $skipped += [pscustomobject]@{ Rel = $rel; Length = $file.Length }
            continue
        }
        $target = Join-Path $payload $rel
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target
        $copied += [pscustomobject]@{ Rel = $rel; Length = $file.Length }
    }
    foreach ($item in $skipped) {
        Write-Host ("       跳过 {0}（{1}）" -f $item.Rel, (Format-Size $item.Length))
    }
    # vulkan-1.dll must sit in the same directory as mpv.exe: the Windows loader
    # searches the application directory before System32, so the bundled loader
    # wins over whatever the GPU driver installed (verified via process modules).
    Copy-Item -LiteralPath $vulkanDll.FullName -Destination (Join-Path $payload "vulkan-1.dll")
    $copied += [pscustomobject]@{ Rel = "vulkan-1.dll"; Length = $vulkanDll.Length }
    if ($vulkanLicense) {
        Copy-Item -LiteralPath $vulkanLicense.FullName -Destination (Join-Path $payload "VulkanRT-License.txt")
        $copied += [pscustomobject]@{ Rel = "VulkanRT-License.txt"; Length = $vulkanLicense.Length }
    } else {
        Write-Host "       警告：Vulkan Runtime 包里没找到许可文本，需手动补充 Apache-2.0 / MIT 许可说明。"
    }
    foreach ($rel in $requiredRel) {
        if (-not (Test-Path -LiteralPath (Join-Path $payload $rel))) {
            throw "落位前自检失败：运行时缺少必需文件 $rel。"
        }
    }

    Write-Host "`n[6/6] 原子落位 → $Dest"
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Dest) | Out-Null
    # A previous run killed between the two renames can leave an orphaned backup.
    Get-ChildItem -LiteralPath $workDir -Filter "backup-*" -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Remove-PathSafe $_.FullName }
    if (Test-Path -LiteralPath $Dest) {
        Remove-PathSafe $backup
        Move-Item -LiteralPath $Dest -Destination $backup
    }
    try {
        Move-Item -LiteralPath $payload -Destination $Dest
    } catch {
        if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $Dest)) {
            Move-Item -LiteralPath $backup -Destination $Dest -ErrorAction SilentlyContinue
            Write-Host "       落位失败，已回滚到原来的目录。"
        }
        throw ("移动运行时目录失败：{0}" -f $_.Exception.Message)
    }
    Remove-PathSafe $backup

    $version = Test-MpvRuntime $Dest
    if (-not $version) {
        throw "落位完成但 mpv.exe --version 跑不起来（可能被杀软拦截或文件不完整），请检查 $Dest。"
    }

    $totalBytes = ($copied | Measure-Object -Property Length -Sum).Sum
    Write-Host ""
    Write-Host "完成。运行时文件："
    foreach ($item in ($copied | Sort-Object Length -Descending)) {
        Write-Host ("  {0,-20} {1,12}" -f $item.Rel, (Format-Size $item.Length))
    }
    Write-Host ("  合计 {0} 个文件，{1}（{2:N0} 字节）" -f $copied.Count, (Format-Size $totalBytes), $totalBytes)
    Write-Host "mpv 版本：$version"
    Write-Host "Vulkan 加载器：vulkan-1.dll（LunarG Vulkan Runtime 组件包，随包分发，mpv.exe 同目录优先于 System32）"
    Write-Host "如果这次下载的是新版本，记得同步更新 research/mpv-bundle.md 里的版本与 SHA256。"
    exit 0
} catch {
    Write-Host ""
    Write-Host ("× 失败：{0}" -f $_.Exception.Message) -ForegroundColor Red
    exit 1
} finally {
    if ($downloaded) {
        Remove-PathSafe $staging
        Remove-PathSafe $payload
        Remove-PathSafe $vulkanStaging
        Remove-PathSafe $archivePart
        Remove-PathSafe $vulkanPart
        if (-not $KeepArchive) {
            Remove-PathSafe $archive
            Remove-PathSafe $vulkanArchive
        }
        if ((Test-Path -LiteralPath $workDir) -and -not (Get-ChildItem -LiteralPath $workDir -Force)) {
            Remove-Item -LiteralPath $workDir -Force -ErrorAction SilentlyContinue
        }
    }
}
