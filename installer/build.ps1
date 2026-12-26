#requires -Version 7
<#
.SYNOPSIS
Build Danmuku Video Player with Tauri (application only), compile the single formal
Windows installer with Inno Setup 6, and write the matching update manifest.

.DESCRIPTION
Single version source: src-tauri/Cargo.toml [package] version (strict numeric x.y.z).
Derived copies (package.json, tauri.conf.json, package-lock.json) are synchronized first.
This script never installs, launches, signs, uploads, or commits anything.
#>
[CmdletBinding()]
param(
    [string]$Iscc = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$issPath = Join-Path $PSScriptRoot 'DanmukuVideoPlayer.iss'
$bootstrapPath = Join-Path $PSScriptRoot 'redist\MicrosoftEdgeWebview2Setup.exe'
$expectedBootstrapSha256 = '63e5bf691a7ef836950a28ab98dca63a0572bdadabe15a69588e61cf7f1812a1'
$tauriCli = Join-Path $repoRoot 'node_modules\@tauri-apps\cli\tauri.js'

function Find-Iscc {
    param([string]$Explicit)
    if ($Explicit) {
        if (Test-Path -LiteralPath $Explicit -PathType Leaf) { return (Resolve-Path -LiteralPath $Explicit).Path }
        throw "ISCC not found at -Iscc path: $Explicit"
    }
    if ($env:ISCC_EXE -and (Test-Path -LiteralPath $env:ISCC_EXE -PathType Leaf)) { return $env:ISCC_EXE }
    $onPath = Get-Command iscc.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $candidates = @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:USERPROFILE\InnoSetup6\ISCC.exe"
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    throw 'ISCC.exe (Inno Setup 6) not found. Install Inno Setup, or pass -Iscc / set ISCC_EXE.'
}

function Invoke-Checked {
    param([string]$Label, [string]$Exe, [string[]]$Arguments)
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Label failed with exit code $LASTEXITCODE" }
}

Push-Location -LiteralPath $repoRoot
try {
    # 1) Single numeric version source; synchronize Tauri/Node derived copies.
    $version = (& node --input-type=module -e "import {readCargoVersion,assertNumericVersion} from './scripts/version.mjs'; console.log(assertNumericVersion(readCargoVersion(process.cwd()),'Cargo.toml version'))").Trim()
    if ($LASTEXITCODE -ne 0 -or -not $version) { throw 'Cannot read numeric version from src-tauri/Cargo.toml' }
    Write-Host "[build] version $version (source: src-tauri/Cargo.toml)"
    Invoke-Checked 'sync-version' 'node' @((Join-Path $repoRoot 'scripts\sync-version.mjs'))
    # Re-verify derived copies now match.
    $pkg = Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json
    $conf = Get-Content -LiteralPath (Join-Path $repoRoot 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
    if ($pkg.version -ne $version -or $conf.version -ne $version) { throw 'Version copies did not synchronize to Cargo.toml' }
    if ($conf.bundle.active -ne $false) { throw 'tauri.conf.json must disable Tauri bundling; formal installer is Inno only' }

    # 2) Official WebView2 bootstrapper must be the reviewed Microsoft-signed binary.
    if (-not (Test-Path -LiteralPath $bootstrapPath -PathType Leaf)) {
        throw "Missing official WebView2 bootstrapper: $bootstrapPath (download https://go.microsoft.com/fwlink/?linkid=2124703)"
    }
    $bootFile = Get-Item -LiteralPath $bootstrapPath
    $bootSha = (Get-FileHash -LiteralPath $bootstrapPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($bootFile.Length -ne 1997576 -or $bootSha -ne $expectedBootstrapSha256) {
        throw "WebView2 bootstrapper bytes are not the reviewed official file (size=$($bootFile.Length) sha256=$bootSha)"
    }
    $bootSig = Get-AuthenticodeSignature -LiteralPath $bootstrapPath
    if ($bootSig.Status -ne 'Valid' -or -not ($bootSig.SignerCertificate.Subject -match '^CN=Microsoft Corporation,')) {
        throw "WebView2 bootstrapper signature is not a valid Microsoft Corporation signature: $($bootSig.Status)"
    }
    Write-Host "[build] WebView2 bootstrapper verified: Microsoft Authenticode Valid, $($bootFile.Length) bytes, SHA-256 $bootSha"

    if (-not (Test-Path -LiteralPath $issPath -PathType Leaf)) { throw "Installer script missing: $issPath" }
    if (-not (Test-Path -LiteralPath $tauriCli -PathType Leaf)) { throw "Tauri CLI missing: $tauriCli (run npm install)" }
    $isccPath = Find-Iscc -Explicit $Iscc

    # 3) Build the application only. Tauri must not create NSIS/MSI installers.
    Write-Host '[build] Tauri application build (--no-bundle)...'
    Invoke-Checked 'Tauri build' 'node' @($tauriCli, 'build', '--no-bundle')

    $releaseExe = Join-Path $repoRoot 'src-tauri\target\release\danmuku-video-player.exe'
    if (-not (Test-Path -LiteralPath $releaseExe -PathType Leaf)) { throw "Release application missing: $releaseExe" }
    if ((Get-Item -LiteralPath $releaseExe).Length -lt 1MB) { throw "Release application suspiciously small: $releaseExe" }
    $payload = @(
        $releaseExe,
        'src-tauri\resources\mpv\mpv.exe',
        'src-tauri\resources\mpv\mpv.com',
        'src-tauri\resources\mpv\vulkan-1.dll',
        'src-tauri\resources\mpv\VulkanRT-License.txt',
        'src-tauri\resources\mpv\mpv\fonts.conf',
        'src-tauri\resources\licenses\GPL-3.0.txt',
        'src-tauri\resources\licenses\THIRD-PARTY.md',
        'src-tauri\resources\vcrt\msvcp140.dll',
        'src-tauri\resources\vcrt\vcruntime140.dll',
        'src-tauri\resources\vcrt\vcruntime140_1.dll',
        'src-tauri\icons\icon.ico'
    )
    foreach ($relative in $payload) {
        $full = if ([System.IO.Path]::IsPathRooted($relative)) { $relative } else { Join-Path $repoRoot $relative }
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Installer payload/source missing: $relative" }
        if ((Get-Item -LiteralPath $full).Length -le 0) { throw "Installer payload/source is empty: $relative" }
    }

    # 4) Compile the single Inno installer with the same version.
    Write-Host "[build] Inno Setup compile: $issPath"
    Invoke-Checked 'Inno Setup compile' $isccPath @("/DAppVersion=$version", $issPath)

    # 5) Prove the expected artifact exists, fingerprint final bytes, then write manifest from those bytes.
    # Fixed naming rule: <ProductName>-v<version>-<platform>-<arch>.exe (Windows x64: win-x64).
    # The version in the file name carries a literal "v" prefix; the numeric metadata stays $version.
    $installerName = "Danmuku.Video.Player-v$version-win-x64.exe"
    $installerPath = Join-Path $repoRoot (Join-Path 'dist' $installerName)
    if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) { throw "Expected installer was not produced: $installerPath" }
    $file = Get-Item -LiteralPath $installerPath
    if ($file.Length -lt 1MB) { throw "Produced installer suspiciously small: $installerPath" }
    Invoke-Checked 'release manifest' 'node' @((Join-Path $repoRoot 'scripts\release-manifest.mjs'), (Join-Path $repoRoot 'dist'), $installerName, $version)

    $sha = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifest = Get-Content -LiteralPath (Join-Path $repoRoot 'dist\latest.json') -Raw | ConvertFrom-Json
    $asset = $manifest.platforms.'windows-x64'
    if ($manifest.version -ne $version -or $asset.name -ne $installerName -or [int64]$asset.size -ne $file.Length -or $asset.sha256 -ne $sha) {
        throw 'dist/latest.json does not match the final installer bytes/version'
    }
    [pscustomobject]@{
        Version  = $version
        Path     = $file.FullName
        Size     = $file.Length
        SHA256   = $sha
        Modified = $file.LastWriteTime
        Manifest = (Join-Path $repoRoot 'dist\latest.json')
    } | Format-List
}
finally {
    Pop-Location
}
