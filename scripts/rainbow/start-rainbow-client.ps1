# Start the Rainbow-TV client with the prototype "Rainbow account" channel (RAI-4).
#
#   powershell -ExecutionPolicy Bypass -File scripts\rainbow\start-rainbow-client.ps1 -Username demo-customer
#
# - Logs in to the Rainbow backend (POST /api/session) with your Rainbow account and password.
#   The password is sent only to that backend; only the returned session token is passed to the client.
# - A tester may instead set $env:RAINBOW_ACCOUNT_TOKEN to a session issued by the backend admin.
# - Uses separate settings and project folders, so it does not touch an installed OpenTV's projects or OpenDesign login.
# - The client then talks only to the Rainbow backend for account, models and video generation.
param(
  [string]$ApiUrl = 'http://127.0.0.1:3310',
  [string]$Username,
  [string]$Exe,
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'RainbowTV-test'),
  [int]$DebugPort = 0
)
$ErrorActionPreference = 'Stop'
$Repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
if (-not $Exe) { $Exe = Join-Path $Repo 'desktop\release\win-unpacked\OpenTV.exe' }
if (-not (Test-Path $Exe)) { throw "Client not found: $Exe (build it with scripts\rainbow\build-windows.ps1 -DirOnly)" }

$uri = [Uri]$ApiUrl
if ($uri.Scheme -ne 'https' -and $uri.Host -notin @('127.0.0.1', 'localhost')) {
  throw 'The Rainbow backend must use HTTPS (HTTP only for 127.0.0.1/localhost).'
}

# The app allows one running copy. An open OpenTV window would receive this launch instead.
if (Get-Process -Name 'OpenTV' -ErrorAction SilentlyContinue) {
  throw 'OpenTV is already running. Close it first (it would otherwise open instead of the Rainbow test client).'
}

$token = $env:RAINBOW_ACCOUNT_TOKEN
if (-not $token) {
  if (-not $Username) { $Username = Read-Host 'Rainbow 账号' }
  $secure = Read-Host 'Rainbow 密码' -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  try {
    $body = @{ username = $Username; password = $plain } | ConvertTo-Json -Compress
    $session = Invoke-RestMethod -Method Post -Uri ($ApiUrl.TrimEnd('/') + '/api/session') -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
  } catch {
    $code = $null
    try { $code = (($_.ErrorDetails.Message | ConvertFrom-Json).error.code) } catch {}
    switch ($code) {
      'invalid_credentials' { throw '账号或密码错误，或账号已停用。' }
      'login_verification_required' { throw '这个账号开了二次验证，原型客户端暂不支持，请联系客服。' }
      default { throw "登录失败：$($_.Exception.Message)" }
    }
  } finally { $plain = $null }
  $token = $session.token
  Write-Host "已登录 Rainbow 账户 $($session.account_id)。"
}

New-Item -ItemType Directory -Force -Path (Join-Path $DataDir 'config'), (Join-Path $DataDir 'projects'), (Join-Path $DataDir 'no-opendesign-login') | Out-Null
$env:RAINBOW_API_URL = $ApiUrl
$env:RAINBOW_ACCOUNT_TOKEN = $token
# Separate settings, projects and login-program folders (the window profile in %APPDATA% stays shared until M1 renames the app).
$env:OPENTV_CONFIG_PATH = Join-Path $DataDir 'config\config.json'
$env:OPENTV_PROJECTS_DIR = Join-Path $DataDir 'projects'
$env:AMR_HOME = Join-Path $DataDir 'no-opendesign-login'
$env:OPENTV_TELEMETRY = '0'
$env:OPENTV_PRISM_ENV = 'off'
$launchArgs = @()
if ($DebugPort -gt 0) { $launchArgs += "--remote-debugging-port=$DebugPort" }
if ($launchArgs.Count) { Start-Process -FilePath $Exe -ArgumentList $launchArgs } else { Start-Process -FilePath $Exe }
Write-Host "Rainbow 测试客户端已启动。数据目录：$DataDir"
