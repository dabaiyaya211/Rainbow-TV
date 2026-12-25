#!/usr/bin/env bash
# Bring the preview up to date with GitHub main (build first, swap after, so the page never breaks).
#   update.sh                  check now; update + restart the web server if there is a new commit
#   update.sh --force          rebuild even when already on the latest commit
# Exit code 0 = up to date or updated; 1 = could not update (the old version keeps running).
BASE="$(cd "$(dirname "$0")/.." && pwd)"
APP="$BASE/app"
FORCE=0; [[ "${1:-}" == "--force" ]] && FORCE=1
FROM_SUP=0; [[ "${1:-}" == "--from-supervisor" ]] && FROM_SUP=1
export PATH="$BASE/nodebin:/usr/local/bin:/usr/bin:/bin"
exec 9>"$BASE/run/update.lock"; flock -n 9 || { echo "another update is running"; exit 0; }
cd "$APP"
log() { echo "$(date -Is) $*"; }

# GitHub is reached through the system proxy when it is up (this computer's proxy is 127.0.0.1:7897).
if (echo > /dev/tcp/127.0.0.1/7897) 2>/dev/null; then export https_proxy=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897; fi
export GIT_TERMINAL_PROMPT=0
git -c credential.helper= fetch --quiet --depth 1 origin main 2>/tmp/rtv-preview-fetch.err || { log "fetch failed: $(tail -n1 /tmp/rtv-preview-fetch.err)"; "$BASE/bin/write-info.sh" "fetch-failed"; exit 1; }
OLD=$(git rev-parse HEAD); NEW=$(git rev-parse FETCH_HEAD)
if [[ "$OLD" == "$NEW" && $FORCE == 0 && -f web/dist/index.html ]]; then
  "$BASE/bin/write-info.sh" "ok"; exit 0
fi
log "updating $OLD -> $NEW"
LOCK_CHANGED=0; git diff --quiet "$OLD" "$NEW" -- package-lock.json || LOCK_CHANGED=1
git reset --quiet --hard "$NEW" || { log "reset failed"; exit 1; }
if [[ $LOCK_CHANGED == 1 || ! -d node_modules ]]; then
  log "dependencies changed: npm ci"
  npm ci --include=optional --ignore-scripts >> "$BASE/logs/npm-ci.log" 2>&1 || { log "npm ci failed; rolling back"; git reset --quiet --hard "$OLD"; "$BASE/bin/write-info.sh" "update-failed"; exit 1; }
fi
rm -rf web/dist-next
if ! npx --no-install vite build --config web/vite.config.ts --outDir "$APP/web/dist-next" --emptyOutDir >> "$BASE/logs/build.log" 2>&1; then
  log "build failed; keeping the old version"; git reset --quiet --hard "$OLD"; rm -rf web/dist-next; "$BASE/bin/write-info.sh" "update-failed"; exit 1
fi
rm -rf web/dist-old; [[ -d web/dist ]] && mv web/dist web/dist-old; mv web/dist-next web/dist; rm -rf web/dist-old
"$BASE/bin/write-info.sh" "ok"
# The server code may have changed too: restart it (the supervisor starts it again within seconds).
if [[ -f "$BASE/run/server.pid" ]]; then kill "$(cat "$BASE/run/server.pid")" 2>/dev/null; fi
if git diff --name-only "$OLD" "$NEW" | grep -q '^cloud/'; then
  log "cloud/ changed: restarting the test backend"
  for port in 3360 3370; do pid=$(ss -ltnp "sport = :$port" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2); [[ -n "$pid" ]] && kill "$pid"; done
fi
log "update done: $(git log -1 --format='%h %s')"
