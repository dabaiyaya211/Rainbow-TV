# Rainbow-TV: one-shot Windows build of the desktop client from a clean machine.
#
# Prerequisites (see docs/rainbow/BUILD_WINDOWS.md): Windows 10/11 x64, Node.js 24 LTS
# (>= 22.19, npm >= 11.10), internet access. No admin rights, Visual Studio or Git needed.
# The script downloads a portable MSYS2 (pinned, SHA-256 checked) for gcc/make, which the
# upstream build needs for desktop-tools.dll and the FFmpeg media tools.
#
# Usage (from the repository root, in PowerShell):
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1            # installer
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1 -DirOnly   # unpacked app only
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1 -DevRun    # build + start from source
#
# This file is a Rainbow-TV addition (not upstream). Listed in docs/rainbow/CUSTOMIZATION_LIST.md.

[CmdletBinding()]
param(
  [string]$Msys2Dir = (Join-Path $env:LOCALAPPDATA 'RainbowTV-build\msys64'),
  [switch]$DirOnly,
  [switch]$DevRun,
  [switch]$SkipMedia,
  [switch]$LocalUpdateTest,
  [string]$NextInstallerSha512,
  [int]$Jobs = [Math]::Max(2, [Environment]::ProcessorCount - 2)
)

$ErrorActionPreference = 'Stop'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# Pinned MSYS2 base archive (https://github.com/msys2/msys2-installer/releases/tag/2026-12-16)
$Msys2Url = 'https://github.com/msys2/msys2-installer/releases/download/2026-12-16/msys2-base-x86_64-20261216.sfx.exe'
$Msys2Sha256 = 'a05733f07e50a41649316ed7d850f50ecaf1750b2a1bfba3fd31f9d9dfe41024'
$Msys2Packages = 'make diffutils patch tar gzip xz curl perl mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-pkgconf'

function Step([string]$Name) { Write-Host "`n==== $Name ====" -ForegroundColor Cyan }

function Invoke-Checked([string]$Exe, [string[]]$Arguments, [string]$Cwd = $Repo) {
  Push-Location $Cwd
  try {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
}

function Invoke-Msys([string]$Command) {
  $env:MSYSTEM = 'UCRT64'; $env:CHERE_INVOKING = '1'; $env:MSYS2_PATH_TYPE = 'inherit'
  Invoke-Checked (Join-Path $Msys2Dir 'usr\bin\bash.exe') @('-lc', $Command)
}

Step 'Check prerequisites'
if ($NextInstallerSha512 -and (-not $LocalUpdateTest -or $NextInstallerSha512 -cnotmatch '^[A-Za-z0-9+/]{86}==$')) {
  throw 'Expected -LocalUpdateTest and the base64 SHA-512 of the next installer'
}
if ($LocalUpdateTest -and ($DirOnly -or $DevRun)) { throw 'Local updates require NSIS' }
if ($Repo -match '\s') { throw "Repository path must not contain spaces: $Repo (upstream media build requirement)" }
if ($Msys2Dir -match '\s') { throw "MSYS2 path must not contain spaces: $Msys2Dir. Pass -Msys2Dir C:\rtv-msys64" }
$nodeVersion = [Version]((& node -v).TrimStart('v'))
$npmVersion = [Version](& npm.cmd -v)
Write-Host "node $nodeVersion, npm $npmVersion, repo $Repo"
if ($nodeVersion -lt [Version]'22.19.0') { throw 'Node.js >= 22.19.0 is required (Node 24 LTS recommended)' }
if ($npmVersion -lt [Version]'11.10.0') { throw 'npm >= 11.10.0 is required (run: npm install -g npm@11)' }

Step 'Portable MSYS2 (gcc, make, pkgconf)'
if (-not (Test-Path (Join-Path $Msys2Dir 'usr\bin\bash.exe'))) {
  $parent = Split-Path $Msys2Dir -Parent
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  $sfx = Join-Path $parent 'msys2-base.sfx.exe'
  Write-Host "Downloading $Msys2Url"
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -UseBasicParsing -Uri $Msys2Url -OutFile $sfx
  $hash = (Get-FileHash -Algorithm SHA256 $sfx).Hash.ToLower()
  if ($hash -ne $Msys2Sha256) { Remove-Item $sfx; throw "MSYS2 checksum mismatch: $hash" }
  & $sfx -y "-o$parent" | Out-Null
  if ((Split-Path $Msys2Dir -Leaf) -ne 'msys64') { Move-Item (Join-Path $parent 'msys64') $Msys2Dir }
  Remove-Item $sfx
}
Invoke-Msys "pacman -Sy --noconfirm --needed $Msys2Packages && gcc --version | head -n 1"
$env:PATH = (Join-Path $Msys2Dir 'ucrt64\bin') + ';' + $env:PATH

Step 'Install npm dependencies (root + desktop)'
Invoke-Checked 'npm.cmd' @('ci', '--include=optional')
Invoke-Checked 'npm.cmd' @('--prefix', 'desktop', 'ci')
# npm >= 11.19 skips unapproved install scripts, so fetch the Electron runtime explicitly.
Invoke-Checked 'node' @('node_modules/electron/install.js') (Join-Path $Repo 'desktop')

if ($DevRun) {
  Step 'Build and start from source'
  Invoke-Checked 'npm.cmd' @('--prefix', 'desktop', 'run', 'build')
  $electron = Join-Path $Repo 'desktop\node_modules\electron\dist\electron.exe'
  Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory (Join-Path $Repo 'desktop')
  Write-Host 'Client started. Close its window to stop it.'
  return
}

Step 'FFmpeg media tools (first build takes 10-30 minutes)'
if ($SkipMedia -or (Test-Path (Join-Path $Repo 'desktop\.media\ffmpeg.exe'))) {
  Write-Host 'desktop\.media already present - skipping'
} else {
  Invoke-Msys "cd desktop && MEDIA_JOBS=$Jobs bash scripts/media.sh"
}

Step 'Package the Windows client'
if ($DirOnly) {
  Invoke-Checked 'npm.cmd' @('--prefix', 'desktop', 'run', 'pack:dir')
} else {
  if ($LocalUpdateTest) {
    $channel = $env:OPENTV_UPDATE_CHANNEL
    $pin = $env:RAINBOW_TEST_SHA512
    $config = Join-Path $Repo 'desktop\electron-builder.yml'
    $package = Join-Path $Repo 'desktop\package.json'
    $originalConfig = [IO.File]::ReadAllBytes($config)
    $originalPackage = [IO.File]::ReadAllBytes($package)
    try {
      $env:OPENTV_UPDATE_CHANNEL = 'test'
      $env:RAINBOW_TEST_SHA512 = $NextInstallerSha512
      Invoke-Checked 'node' @('desktop/scripts/update-channel.mjs')
      Invoke-Checked 'npm.cmd' @('--prefix', 'desktop', 'run', 'pack:win')
    } finally {
      [IO.File]::WriteAllBytes($config, $originalConfig)
      [IO.File]::WriteAllBytes($package, $originalPackage)
      $env:OPENTV_UPDATE_CHANNEL = $channel
      $env:RAINBOW_TEST_SHA512 = $pin
    }
  } else {
    Invoke-Checked 'npm.cmd' @('--prefix', 'desktop', 'run', 'pack:win')
  }
  Step 'Generate and verify release files'
  $prefix = (Get-Content -Raw -Encoding UTF8 (Join-Path $Repo 'shared\brand.json') | ConvertFrom-Json).brand.artifactPrefix
  $version = (Get-Content -Raw -Encoding UTF8 (Join-Path $Repo 'desktop\package.json') | ConvertFrom-Json).version
  $installer = Join-Path $Repo "desktop\release\$prefix-$version-win-x64-setup.exe"
  $status = (Get-AuthenticodeSignature -LiteralPath $installer).Status.ToString()
  Invoke-Checked 'node' @('scripts/rainbow/release-manifest.mjs', $installer, $status)
  if ($LocalUpdateTest) { Invoke-Checked 'node' @('scripts/rainbow/update-feed.mjs', (Split-Path $installer)) }
}

Step 'Done'
Get-ChildItem (Join-Path $Repo 'desktop\release') -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -in '.exe', '.blockmap', '.yml' } |
  ForEach-Object { '{0,-60} {1,10:N1} MB' -f $_.Name, ($_.Length / 1MB) }
Write-Host 'Unpacked app: desktop\release\win-unpacked\RainbowTV.exe'
