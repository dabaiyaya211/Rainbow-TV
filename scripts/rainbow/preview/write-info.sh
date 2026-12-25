#!/usr/bin/env bash
# Writes web/dist/preview-info.html (what version is the preview showing). Argument: ok | fetch-failed | update-failed
BASE="$(cd "$(dirname "$0")/.." && pwd)"
APP="$BASE/app"
STATE="${1:-ok}"
[[ -d "$APP/web/dist" ]] || exit 0
SHA=$(git -C "$APP" rev-parse --short=8 HEAD); FULL=$(git -C "$APP" rev-parse HEAD)
SUBJ=$(git -C "$APP" log -1 --format=%s | sed 's/&/\&amp;/g;s/</\&lt;/g')
CDATE=$(TZ=Asia/Shanghai date -d "$(git -C "$APP" log -1 --format=%cI)" '+%Y-%m-%d %H:%M')
NOW=$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M')
case "$STATE" in
  ok) MSG="这是 GitHub 主线（main）上的最新版本。" ;;
  fetch-failed) MSG="上次检查更新失败（可能是网络或代理没开）。当前显示的是上一次成功更新的版本。" ;;
  *) MSG="上次更新失败，当前仍显示上一个能用的版本。请把这个页面截图给 CEO。" ;;
esac
cat > "$APP/web/dist/preview-info.html" <<HTML
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>RainbowTV 预览版本信息</title>
<style>body{font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif;background:#161616;color:#eee;max-width:640px;margin:48px auto;padding:0 20px}
code{background:#2a2a2a;padding:2px 6px;border-radius:4px}a{color:#8ab4ff}td{padding:4px 14px 4px 0;vertical-align:top}</style></head><body>
<h1>RainbowTV 网页预览 · 版本信息</h1>
<table>
<tr><td>当前提交</td><td><code>$SHA</code></td></tr>
<tr><td>提交说明</td><td>$SUBJ</td></tr>
<tr><td>提交时间（北京）</td><td>$CDATE</td></tr>
<tr><td>最近一次检查更新（北京）</td><td>$NOW</td></tr>
<tr><td>结论</td><td>$MSG</td></tr>
</table>
<p>完整提交号：<code>$FULL</code>。对照 <a href="https://github.com/dabaiyaya211/Rainbow-TV/commits/main">GitHub 主线提交列表</a> 最上面一条的前 8 位即可。</p>
<p><a href="/">回到 RainbowTV</a></p></body></html>
HTML
