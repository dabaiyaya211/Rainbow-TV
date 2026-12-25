#!/usr/bin/env bash
# Long-running keeper of the web preview (run by the systemd user service rainbow-tv-preview).
#  - keeps the preview's test backend and the web server running (restarts them if they die)
#  - every UPDATE_EVERY seconds checks GitHub main and updates the preview when there is a new commit
BASE="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$BASE/bin"
UPDATE_EVERY="${UPDATE_EVERY:-600}"
mkdir -p "$BASE/logs" "$BASE/run"
echo $$ > "$BASE/run/supervisor.pid"
last_update=0
server_pid=""
trap 'kill $server_pid 2>/dev/null; exit 0' TERM INT
while true; do
  "$BIN/run-backend.sh" >> "$BASE/logs/backend-start.log" 2>&1
  if [[ -z "$server_pid" ]] || ! kill -0 "$server_pid" 2>/dev/null; then
    "$BIN/run-server.sh" >> "$BASE/logs/server.log" 2>&1 &
    server_pid=$!
    echo "$server_pid" > "$BASE/run/server.pid"
    echo "$(date -Is) web server started (pid $server_pid)" >> "$BASE/logs/supervisor.log"
  fi
  now=$(date +%s)
  if (( now - last_update >= UPDATE_EVERY )); then
    last_update=$now
    "$BIN/update.sh" --from-supervisor >> "$BASE/logs/update.log" 2>&1
  fi
  sleep 15
done
