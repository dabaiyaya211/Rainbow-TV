# 如何同步 OpenTV 官方新版本

## 仓库关系

| 名称 | 地址 | 用途 |
|---|---|---|
| `origin` | https://github.com/dabaiyaya211/Rainbow-TV | 我方仓库，所有 Rainbow 改动都在这里 |
| `upstream` | https://github.com/nexu-io/opentv | OpenTV 官方仓库（Apache-2.0），只读，用来拉取新版本 |

当前基线：官方正式版 **v0.1.4**（提交 `26d8969d`）。这个版本是**连同完整的官方提交历史**一起合并进来的，不是复制文件，所以 Git 知道我们和官方的共同祖先。以后合并新版本时，Git 只会让我们处理双方都改过的地方。

## 一次性设置（每台开发机做一次）

```sh
git clone https://github.com/dabaiyaya211/Rainbow-TV.git
cd Rainbow-TV
git remote add upstream https://github.com/nexu-io/opentv.git
git fetch upstream --tags
```

## 每次同步的步骤

1. **只跟正式版**。用正式版标签 `vX.Y.Z`，不要用 `-test.N` 预发布标签，也不要直接用官方 `main`。查看有哪些新版本：
   ```sh
   git fetch upstream --tags
   git tag --list 'v*' --sort=-v:refname | grep -v -- '-test' | head
   ```
2. **合并前先看官方改了哪些"热点文件"**，也就是《定制清单》第 8 节列出的、我方也改过的文件：
   ```sh
   git diff v0.1.4 vX.Y.Z --stat -- shared/brand.json shared/api-environment.ts shared/prism-templates.ts \
     desktop/electron-builder.yml desktop/package.json desktop/scripts/build.mjs desktop/src/main.ts \
     desktop/src/updateFeed.ts server/providers/opendesign.ts server/providers/store.ts package.json
   ```
   （`v0.1.4` 换成上一次同步的版本，见文末"同步记录"。）
3. **在新分支上合并**：
   ```sh
   git switch main && git pull
   git switch -c sync/vX.Y.Z
   git merge --no-ff vX.Y.Z -m "Sync OpenTV vX.Y.Z from upstream"
   ```
4. **解决冲突**。原则如下：
   - 我方定制只保留《定制清单》里登记过的部分，其余以官方新代码为准。
   - 清单里的行号可能已经变了，以文件和符号名为准。
   - `package-lock.json` 冲突时，先采用官方版本（`git checkout --theirs package-lock.json`），再重新执行 `npm install` 生成。
5. **检查私有组件和外部地址有没有"复活"**。官方新版本可能又加回 OpenDesign 的地址或私有依赖：
   ```sh
   git grep -n "open-design.ai\|tracert-analytics\|@powerformer/vela-cli\|@powerformer/prism-client" -- ':!docs' ':!*.test.*'
   ```
   找到的结果逐条对照清单处理。
6. **按 [BUILD_WINDOWS.md](BUILD_WINDOWS.md) 重新构建**，并启动客户端检查一遍。
7. **提交 PR 到 `main`**。合并时**必须选 "Create a merge commit"**，不要选 Squash 或 Rebase，否则和官方历史的关联会断掉，下次同步会出现大量冲突。
8. 在下面的"同步记录"里加一行，并更新《定制清单》顶部写的基线版本。

## 注意

- 不要把官方的标签推到我方仓库（不要执行 `git push --tags`）。我方发布时用自己的标签前缀，例如 `rainbow-v1.0.0`，避免和官方 `vX.Y.Z` 混淆。
- 官方的 `.github/workflows/` 会随合并一起进来，处理方式见《定制清单》5.8。
- Apache-2.0 要求保留 `LICENSE` 和 `NOTICE`，同步时不要删除。

## 同步记录

| 日期 | 官方版本 | 官方提交 | PR | 备注 |
|---|---|---|---|---|
| 2026-12-19 | v0.1.4 | `26d8969d` | M0-A（RAI-1） | 首次引入，保留完整历史 |
