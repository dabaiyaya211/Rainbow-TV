# 在 Windows 上构建和运行 Rainbow-TV 客户端

> 适用基线：OpenTV v0.1.4；以下操作步骤按 M1-A 更新，历史实测记录不代表新版已验收。
> 2026-12-19 在一台 Windows 11 实机上，从干净目录按本文步骤实测通过（见文末"实测记录"）。

## 一、需要准备什么

| 项目 | 要求 | 实测版本 |
|---|---|---|
| 操作系统 | Windows 10/11 64 位 | Windows 11 家庭中文版 10.0.26300，x64 |
| Node.js | ≥ 22.19（推荐 24 LTS），npm ≥ 11.10 | Node v24.22.3，npm 11.19.1 |
| 磁盘 | 约 6 GB 空闲空间 | — |
| 网络 | 能访问 npmjs.org、GitHub、ffmpeg.org（首次构建要下载依赖和源码） | — |
| 编译工具 | **不用自己装**。脚本会自动下载免安装版 MSYS2（固定版本 2026-12-16，会校验 SHA-256），里面有 gcc 16.2.0、make 4.4.1、pkgconf、patch、perl | MSYS2 base 2026-12-16 |

**不需要**：管理员权限、Visual Studio、Python。获取源码可以用 Git，也可以在 GitHub 页面上 "Download ZIP"。

> 路径里**不能有空格**（这是官方 FFmpeg 构建的要求）。建议把源码放在 `C:\work\Rainbow-TV` 这样的位置。

## 二、一键构建（推荐）

1. 获取源码，二选一：
   - `git clone https://github.com/dabaiyaya211/Rainbow-TV.git C:\work\Rainbow-TV`
   - 或者在 GitHub 页面点 **Code → Download ZIP**，解压到 `C:\work\Rainbow-TV`
2. 打开 PowerShell，进入源码目录：
   ```powershell
   cd C:\work\Rainbow-TV
   ```
3. 选择要做的事：
   ```powershell
   # A. 打出 Windows 安装包（.exe），首次约 15–30 分钟
   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1

   # B. 只打出免安装版文件夹（不生成安装程序）
   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1 -DirOnly

   # C. 从源码直接启动客户端（开发调试用，最快，不需要编译 FFmpeg）
   powershell -ExecutionPolicy Bypass -File scripts\rainbow\build-windows.ps1 -DevRun
   ```
4. 产物位置：
   - 安装包：`desktop\release\RainbowTV-<版本>-win-x64-setup.exe`
   - 免安装版：`desktop\release\win-unpacked\RainbowTV.exe`，双击就能运行

MSYS2 默认放在 `%LOCALAPPDATA%\RainbowTV-build\msys64`。如果你的 Windows 用户名里有空格，请加参数 `-Msys2Dir C:\rtv-msys64`。

## 三、脚本做了什么（手动等价步骤）

如果想手动排查问题，按这个顺序执行，效果和脚本一样：

```powershell
# 1. 准备 MSYS2（下载 msys2-base-x86_64-20261216.sfx.exe 并解压），然后在 UCRT64 环境里安装工具：
#    pacman -Sy --needed make diffutils patch tar gzip xz curl perl mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-pkgconf
$env:PATH = "<msys64>\ucrt64\bin;" + $env:PATH      # 让 npm 构建能找到 gcc

# 2. 安装依赖（必须保留可选依赖）
npm ci --include=optional
npm --prefix desktop ci
node desktop\node_modules\electron\install.js      # 新版 npm 默认不运行安装脚本，需要手动下载 Electron

# 3a. 从源码启动
npm --prefix desktop run build
cd desktop; .\node_modules\electron\dist\electron.exe .

# 3b. 或者打包：先在 MSYS2 UCRT64 里编译 FFmpeg（约 6–10 分钟）
#     cd desktop && MEDIA_JOBS=8 bash scripts/media.sh
npm --prefix desktop run pack:win                   # 安装包
npm --prefix desktop run pack:dir                   # 免安装版
```

## 四、注意事项

1. **先验证免安装版，不要覆盖已有安装。** 记下官方 `%APPDATA%\OpenTV` 和 `%USERPROFILE%\.opentv` 的状态，再启动 `RainbowTV.exe`。确认新建 `%APPDATA%\RainbowTV`、`%USERPROFILE%\.rainbowtv`，不继承官方登录，退出后核对原目录未被修改。截图记录标题、图标、任务栏、关于页和目录，注意隐去用户名。
2. **安装包没有签名**，Windows 会弹出 SmartScreen 提示。签名证书属于 M1 的事项，需要 CEO 批准。
3. 当前构建**仍然包含 OpenDesign 的私有登录程序 vela**，也会访问 OpenDesign 云端（登录、模板库、价格、远程开关），和官方行为一致。**只能用于内部验证，不能对外发布。** 怎么去掉见《定制清单》第 2、4、5 节。
4. 本地构建默认**不会**自动更新，**不会**上报错误（`OPENTV_UPDATE_CHANNEL` 默认为 `none`，没有设置 Sentry DSN）。但使用统计默认开启，可以在"设置 → 隐私"里关闭，或者启动前设置环境变量 `OPENTV_TELEMETRY=0`。
5. 版本号：官方 v0.1.4 标签里的 `package.json` 版本仍是 `0.1.3`，所以安装包文件名是 `RainbowTV-0.1.3-…`。这是官方的情况，不是构建出错。
6. 如果构建时提示 `spawnSync gcc ENOENT`，说明没找到 gcc。确认 `<msys64>\ucrt64\bin` 已加入 PATH，或者直接用脚本构建。

## 五、实测记录（2026-12-19，M0-A）

| 步骤 | 结果 | 用时 |
|---|---|---|
| `npm ci --include=optional`（根目录，605 个包） | ✅ | 52 秒 |
| `npm --prefix desktop ci` | ✅ | 14 秒 |
| MSYS2 工具链安装（gcc 16.2.0 等） | ✅ | 约 2 分钟 |
| `npm --prefix desktop run build`（前端 + 服务 + 主进程，带官方启动冒烟检查） | ✅ | 约 30 秒 |
| 从源码启动客户端 | ✅ 首页正常，本地服务 `127.0.0.1` 正常监听 | — |
| FFmpeg 8.1.4 / OpenH264 2.7.0 / zlib 1.4 从源码编译（14 线程） | ✅ | 6.5 分钟 |
| `pack:win` 打包 NSIS 安装包 | ✅ 打包过程中官方冒烟检查全部通过（服务、MCP、Pi 离线会话、视频合成、WebM 转 H.264） | 约 1.5 分钟 |
| 运行打包好的 `win-unpacked\OpenTV.exe` | ✅ 首页正常 | — |

**干净环境复验**：从 GitHub 下载本分支的 ZIP，解压到一个新文件夹，只运行 `scripts\rainbow\build-windows.ps1`（使用全新的 MSYS2 目录）。从下载工具链到生成安装包一共用时 **10 分 26 秒**，退出码 0，打包版能正常启动。

产物：`OpenTV-0.1.3-win-x64-setup.exe`，164 MB（171,791,368 字节），未签名，SHA-256 `2cb06af3715c3c58e7c7c776e0957dbf2c40d1c5b32fb94572d483c39bee0492`（每次构建都会变）。

启动截图和构建日志附在任务 RAI-1 里。截图里本机 OpenDesign 账户信息已遮掉。安装包不放进仓库，也没有对外发布。
