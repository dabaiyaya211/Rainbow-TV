# Windows QA helper for the Rainbow-TV client (RAI-19). Three actions:
#
#   Package : build the installer from an already extracted source folder and write its SHA-256
#   Start   : start proxy + connection sampler + the client (customer-like, isolated data folders)
#   Stop    : stop everything and print the network verdict (PASS / FAIL)
#
# Typical run (see docs/rainbow/QA_WINDOWS.md for the full walk-through):
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Start -Exe C:\path\to\RainbowTV.exe -RunDir C:\work\qa\run1
#   ... click through the client (or drive it with scripts\rainbow\qa\cdp.mjs, port 9444) ...
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Stop  -RunDir C:\work\qa\run1
#
# Safety: all data folders live under -RunDir; the real user profile (%APPDATA%, %USERPROFILE%\.opentv,
# %USERPROFILE%\.amr) is never read or written. -SeedLegacy writes only SYNTHETIC old-account files.
param(
  [Parameter(Mandatory)][ValidateSet('Package', 'Start', 'Stop')][string]$Action,
  [string]$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$Exe,
  [string]$RunDir = 'C:\work\qa\run',
  [string]$Backend = 'http://127.0.0.1:3310',   # the (test) Rainbow backend the client is allowed to reach
  [int]$ProxyPort = 18888,
  [int]$DebugPort = 9444,
  [switch]$SeedLegacy                              # put SYNTHETIC old OpenDesign account state in the fake home first
)
$ErrorActionPreference = 'Stop'
$qa = Join-Path $PSScriptRoot 'qa'

if ($Action -eq 'Package') {
  # Run this with stdout redirected by the caller (cmd: ... > build.log 2>&1), NOT with PowerShell's *> :
  # build-windows.ps1 uses $ErrorActionPreference='Stop' and PowerShell turns pacman/npm progress text on
  # stderr into a fatal error when it is redirected inside PowerShell.
  & (Join-Path $RepoDir 'scripts\rainbow\build-windows.ps1')
  $setup = Get-ChildItem (Join-Path $RepoDir 'desktop\release') -Filter '*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $setup) { throw 'No *-setup.exe found in desktop\release' }
  $hash = (Get-FileHash -Algorithm SHA256 $setup.FullName).Hash.ToLower()
  $line = "{0}  {1}  {2:N1} MB  (unsigned)" -f $hash, $setup.FullName, ($setup.Length / 1MB)
  $line | Tee-Object -FilePath (Join-Path $RepoDir 'desktop\release\SHA256.txt')
  return
}

New-Item -ItemType Directory -Force -Path $RunDir | Out-Null
$pidFile = Join-Path $RunDir 'pids.json'

if ($Action -eq 'Start') {
  if (-not $Exe -or -not (Test-Path $Exe)) { throw "-Exe must point to the client program (win-unpacked\...exe or the installed one). Got: $Exe" }
  if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue) {
    throw 'The client is already running (one copy only). Close it first.'
  }
  $fake = Join-Path $RunDir 'fakehome'
  # Electron resolves %APPDATA% from the home folder, so the fake home needs the usual sub-folders or it fails to start.
  foreach ($d in 'fakehome\AppData\Roaming', 'fakehome\AppData\Local\Temp', 'fakehome\Desktop', 'fakehome\Documents', 'userdata', 'home', 'projects', 'config') { New-Item -ItemType Directory -Force -Path (Join-Path $RunDir $d) | Out-Null }
  if ($SeedLegacy) {
    # SYNTHETIC old-account state in the places the official client reads it (RAI-16 finding). Not real credentials.
    $amr = Join-Path $fake '.amr'; New-Item -ItemType Directory -Force -Path $amr | Out-Null
    $profile = @{ profiles = @{ prod = @{
      controlKey = 'SYNTHETIC-NOT-A-REAL-KEY-control'; controlKeyId = 'synthetic-id'; runtimeKey = 'SYNTHETIC-NOT-A-REAL-KEY-runtime'
      user = @{ id = 'synthetic-user'; email = 'synthetic-old-user@example.invalid'; name = 'Synthetic Old User' } } } }
    ($profile | ConvertTo-Json -Depth 6) | Set-Content -Encoding utf8 (Join-Path $amr 'config.json')
    # The official desktop client also keeps a shared copy here (%LOCALAPPDATA%\OpenDesign\account\credentials).
    $shared = Join-Path $fake 'AppData\Local\OpenDesign\account\credentials'; New-Item -ItemType Directory -Force -Path $shared | Out-Null
    ($profile | ConvertTo-Json -Depth 6) | Set-Content -Encoding utf8 (Join-Path $shared 'config.json')
    Write-Host "Seeded SYNTHETIC legacy account in $amr and $shared"
  }

  # Environment of a customer's machine: no RAINBOW_* / OPENTV_* switches. Only data folders are redirected.
  foreach ($v in 'RAINBOW_API_URL', 'RAINBOW_ACCOUNT_TOKEN', 'RAINBOW_MODE', 'OPENTV_TELEMETRY') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
  $env:USERPROFILE = $fake; $env:HOME = $fake
  $env:APPDATA = Join-Path $fake 'AppData\Roaming'; $env:LOCALAPPDATA = Join-Path $fake 'AppData\Local'
  $env:OPENTV_HOME = Join-Path $RunDir 'home'
  $env:OPENTV_CONFIG_PATH = Join-Path $RunDir 'config\config.json'
  $env:OPENTV_PROJECTS_DIR = Join-Path $RunDir 'projects'
  $proxy = "http://127.0.0.1:$ProxyPort"
  $env:HTTP_PROXY = $proxy; $env:HTTPS_PROXY = $proxy; $env:http_proxy = $proxy; $env:https_proxy = $proxy; $env:ALL_PROXY = $proxy; $env:all_proxy = $proxy
  $env:NODE_USE_ENV_PROXY = '1'   # make the Node sidecar honour the proxy variables too (some machines already set this)
  $env:NO_PROXY = '127.0.0.1,localhost,::1'

  $bh = ([Uri]$Backend).Authority
  $px = Start-Process node -PassThru -WindowStyle Hidden -ArgumentList @((Join-Path $qa 'deny-proxy.mjs'), '--port', $ProxyPort, '--log', (Join-Path $RunDir 'proxy.jsonl'), '--allow', $bh)
  Start-Sleep -Seconds 2                                                                # proxy must listen before the client starts
  $app = Start-Process -FilePath $Exe -PassThru -ArgumentList @(
    "--user-data-dir=$(Join-Path $RunDir 'userdata')", "--remote-debugging-port=$DebugPort",
    "--log-net-log=$(Join-Path $RunDir 'netlog.json')", '--net-log-capture-mode=Default', "--proxy-server=$proxy",
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion')
  $sm = Start-Process powershell -PassThru -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $qa 'net-sample.ps1'), '-OutDir', $RunDir, '-RootPid', $app.Id)
  @{ proxy = $px.Id; sampler = $sm.Id; app = $app.Id; exe = $Exe } | ConvertTo-Json | Set-Content $pidFile
  Write-Host "Client started (pid $($app.Id)). Debug port $DebugPort, proxy $proxy, evidence in $RunDir"
  return
}

if ($Action -eq 'Stop') {
  New-Item -ItemType File -Force -Path (Join-Path $RunDir 'stop.flag') | Out-Null     # tells net-sample.ps1 to finish
  $p = Get-Content $pidFile | ConvertFrom-Json
  # Stop only the copy this script started (and its children) - never another copy of the app, e.g. an installed official one.
  & taskkill.exe /T /F /PID $p.app 2>&1 | Out-Null
  Start-Sleep -Seconds 3                                                                # let Chromium flush netlog.json
  Stop-Process -Id $p.proxy -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $p.sampler -Force -ErrorAction SilentlyContinue
  & node (Join-Path $qa 'net-report.mjs') $RunDir
  exit $LASTEXITCODE
}
