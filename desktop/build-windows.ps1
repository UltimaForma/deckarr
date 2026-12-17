<#
.SYNOPSIS
  Build Deckarr Desktop Player (Windows .exe) automatically locating Cargo, MSVC BuildTools, and Windows SDK.
#>
$ErrorActionPreference = "Stop"

$cargo = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
if (-not (Test-Path $cargo)) {
    throw "Cargo not found at $cargo. Install Rust via: winget install -e --id Rustlang.Rustup"
}

$vsRoots = @(
    "C:\Program Files (x86)\Microsoft Visual Studio",
    "C:\Program Files\Microsoft Visual Studio"
)
$msvcDir = $null
foreach ($root in $vsRoots) {
    if (Test-Path $root) {
        $found = Get-ChildItem $root -Recurse -Filter "link.exe" -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "Hostx64\\x64\\link\.exe$" } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($found) {
            $msvcDir = Split-Path (Split-Path (Split-Path $found.DirectoryName -Parent) -Parent) -Parent
            break
        }
    }
}

$sdkRoot = "C:\Program Files (x86)\Windows Kits\10"
$sdkVer = $null
if (Test-Path "$sdkRoot\Lib") {
    $sdkVer = Get-ChildItem "$sdkRoot\Lib" -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty Name
}

$env:PATH = "$(Join-Path $env:USERPROFILE '.cargo\bin');" + $env:PATH
if ($msvcDir -and $sdkVer) {
    $env:PATH = "$msvcDir\bin\Hostx64\x64;$sdkRoot\bin\$sdkVer\x64;" + $env:PATH
    $env:LIB = "$msvcDir\lib\x64;$sdkRoot\Lib\$sdkVer\um\x64;$sdkRoot\Lib\$sdkVer\ucrt\x64"
    $env:INCLUDE = "$msvcDir\include;$sdkRoot\Include\$sdkVer\um;$sdkRoot\Include\$sdkVer\ucrt;$sdkRoot\Include\$sdkVer\shared"
}

$manifest = Join-Path $PSScriptRoot "src-tauri\Cargo.toml"
Write-Host "Building Deckarr Desktop Player (release)..." -ForegroundColor Cyan
& $cargo build --release --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$exe = Join-Path $PSScriptRoot "src-tauri\target\release\deckarr-desktop.exe"
Write-Host "`nBuild geslaagd: $exe" -ForegroundColor Green
