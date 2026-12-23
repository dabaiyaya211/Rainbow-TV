# Rainbow-TV 文档

Rainbow-TV（品牌名暂定 RainbowTV）是基于开源项目 [OpenTV](https://github.com/nexu-io/opentv)（Apache-2.0）的自有品牌 AI 短视频创作桌面客户端。本目录存放我方新增的文档。仓库里其他文件目前基本都是 OpenTV 官方原样代码。

| 文档 | 内容 |
|---|---|
| [BUILD_WINDOWS.md](BUILD_WINDOWS.md) | 在 Windows 上构建和运行客户端：环境版本、一键脚本、实测记录 |
| [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md) | 如何同步 OpenTV 官方新版本 |
| [CUSTOMIZATION_LIST.md](CUSTOMIZATION_LIST.md) | 《定制清单》：品牌、云端地址、账户通道、私有登录程序、统计/错误报告/更新、本地 CLI、模板素材版权，每项都写了文件位置和建议改法 |
| [BRAND_AUDIT.md](BRAND_AUDIT.md) | 品牌残留全面排查（RAI-35）：每条位置/原文/处理、文字 AI 网关未接的功能清单、待 CEO 决定的事、自动检查和复查脚本 |

当前状态（M0-A 完成后）：

- 代码为官方 v0.1.4 原样，界面仍显示 "OpenTV"，并且仍然连接 OpenDesign 云端、包含其私有登录程序。
- **只用于内部构建验证，不能对外发布。**
- 品牌化和去 OpenDesign 化在 M1 完成，依据《定制清单》进行。
