# RAI-14 证据说明

测的是 `main` `7de007e28e03d440d7501639c52e69a8bb0013dc` 打出的 `RainbowTV-0.1.3-win-x64-setup.exe`（未签名，147,940,916 字节，SHA-256 `11caee5b…de0d24`，完整值见 `release-manifest.json`）。结论和复现步骤见 [../../M1.md](../../M1.md)。安装包本身不放进仓库。截图已裁掉无关内容，并遮盖了 Windows 用户名和官方账号名。

| 内容 | 文件 |
|---|---|
| 发布清单与哈希 | `release-manifest.json`、`SHA256SUMS.txt`、`get-filehash.txt`（PowerShell 原始输出）、`verify.txt`（`release-manifest.mjs --verify` 退出码 0） |
| 完整客户流程自动记录（登录页→错误账号→登录→设置各页→模拟上游生成→退出） | `flow-results.json`、`shots/06`–`13` |
| 中途强关再打开恢复 | `shots/14`–`16`、`network/resume-run-output.txt` |
| 安装、快捷方式、任务栏、首次启动 | `shots/01`–`05`、`install/inspect-after-install.txt` |
| 共存与卸载 | `shots/20`、`21`、`30`–`32`、`install/inspect-both-installed.txt`、`install/inspect-after-rainbow-uninstall.txt` |
| 字样检查（中英文） | `shots/17`–`19b` |
| SmartScreen | `shots/40`–`42` |
| 网络检查（每次运行一份） | `network/`：`A`=普通启动采样、`B`=完整流程、`C0/C1/C2`=强关恢复的三段、`D`=对照巡游；`*-proxy.jsonl` 是被拦截的原始记录 |

数据文件夹快照（只记文件名、大小、修改时间，不读内容）含有本机目录清单，未入库。
