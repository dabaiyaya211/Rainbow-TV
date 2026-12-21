# RainbowTV Windows 发布流程

目前只在本地预览，不上传。按 [Windows 构建说明](BUILD_WINDOWS.md) 准备环境，在仓库根目录用 PowerShell 执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
node scripts/rainbow/release-manifest.mjs --verify desktop/release
if ($LASTEXITCODE -ne 0) { throw 'Verification failed' }
Set-Location desktop\release
$manifest = Get-Content -Raw -Encoding UTF8 release-manifest.json | ConvertFrom-Json
foreach ($file in $manifest.files) {
  $hash = (Get-FileHash -LiteralPath $file.name -Algorithm SHA256).Hash
  "{0}  {1}" -f $hash, $file.name
  if ($hash -ne $file.sha256) { throw 'SHA-256 mismatch' }
}
Start-Process .\index.html
```

默认构建在 `pack:win` 后读取安装包的 Authenticode 状态。`-DirOnly` 和 `-DevRun` 不生成发布材料。`desktop/release/` 下的 `release-manifest.json` 记录桌面包版本、生成日（北京时间）、文件名、字节数、十进制 MB、SHA-256 和 `signed`。`SHA256SUMS.txt` 每行是摘要、两个空格和文件名。静态 `index.html` 和校验值列表均从落盘清单生成。脚本重新读取文件复核；任何失败都停止发布，不得使用残留页面或清单。逐项比对页面与 PowerShell 输出并截图留档。校验值不能证明发布者身份。

官网准备好且获准发布后，在 `shared/brand.json` 的 `download.websiteUrl`、`download.supportUrl` 填入 HTTPS 地址，空值隐藏。重新构建，复核后只把清单列出的文件与上述三个文件放在同一版本目录，保持原名，整批切换下载入口。不要上传整个构建目录。下载后再核对一次。若以后同时打免安装包，在 `build-windows.ps1` 的 Node 参数末尾追加当次 `-portable.exe` 路径及其独立签名状态，不要扫描旧包或单发 `win-unpacked` 内的程序。

拿到证书后，在受控 Windows 构建环境配置 electron-builder 代码签名，核对签发对象，确保最终安装包在生成清单前已签名，证书和密码不得入库。`Valid` 自动写入 `signed: true` 并隐藏对应提示，`NotSigned` 显示未签名；其他状态报错。切换到强制签名发行时还应让构建拒绝 `NotSigned`。签名或改动文件后必须重新生成全部材料，不能手改清单。

离线回归：`node --experimental-strip-types --test tests/rainbow-release.test.ts`。
