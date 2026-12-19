#!/usr/bin/env bash
# One-shot "real supplier window" for a single paid test generation submitted by the real client.
# Used for the M0-C Windows-client run (CEO decision RAI-8: one muse-video-2.0, cap 3.90 + 0.15 = $4.05).
#
#   RTV_TESTENV=<test env folder> RTV_WINDOW_CAP_USD=<already spent + this run> VIDEO_KEY=<from secret store> \
#     setsid nohup cloud/task-service/scripts/real-window.sh &
#
#   1. Waits (up to 24 h) for $W/GO (the person running the client creates it when ready).
#   2. Rotates RTV_RELAY_SECRET, opens a fresh Cloudflare quick tunnel to the relay port 3311 ONLY,
#      checks it from outside, then restarts the task service on :3310 against the REAL supplier with
#      the real-run ledger (task-service-data-real) and RTV_SPEND_CAP_USD=$RTV_WINDOW_CAP_USD, so only
#      the planned run fits under the cap.
#   3. Writes $W/READY. Closes the tunnel as soon as that one generation finishes (or 30 min after READY
#      at the latest; 20 min if nothing was submitted), keeps the real service until the client has
#      downloaded the video (or 15 min), snapshots wallet / ledger / reconcile, then switches :3310
#      back to the simulated supplier. State is in $W/STATE, log in $W/window.log.
#   The supplier key lives only in this process's environment; it is never written to disk.
#   NOTE: processes started from an agent run are stopped when that run ends. Start this from the
#   session that will stay alive until GO (2026-12-19 the first copy died with the starting run).
set -uo pipefail
ENV="${RTV_TESTENV:?set RTV_TESTENV to the test environment folder}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
W="${RTV_WINDOW_DIR:-$ENV/m0c-real2}"; mkdir -p "$W"
CF=$ENV/bin/cloudflared-2026.12.2
CAP="${RTV_WINDOW_CAP_USD:?set RTV_WINDOW_CAP_USD (already spent + this run)}"
API=http://127.0.0.1:3310
umask 077
log() { echo "$(date -u +%FT%TZ) $*" >> "$W/window.log"; }
state() { echo "$1" > "$W/STATE"; log "STATE=$1"; }
admin() { curl -sS --noproxy '*' --max-time 30 -H "Authorization: Bearer $RTV_ADMIN_KEY" "$API$1"; }
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=new Function("d","return "+process.argv[1])(JSON.parse(s));console.log(v===undefined||v===null?"":typeof v==="object"?JSON.stringify(v):v)}catch(e){console.log("")}})' "$1"; }

: "${VIDEO_KEY:?VIDEO_KEY missing}"
set -a; source "$ENV/task-service.secret.env"; set +a

stop_service() {
  for f in "$ENV/task-service.pid" "$ENV/mock-tokenfree.pid"; do
    [ -f "$f" ] || continue
    p=$(cat "$f"); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then kill "$p"; log "stopped pid $p ($(basename "$f"))"; fi
  done
  for i in $(seq 1 30); do ss -ltn | grep -qE '127\.0\.0\.1:33(10|11|20|21)\b' || return 0; sleep 1; done
  log "WARN ports still busy after stop"; return 1
}
start_mock() {
  ( cd "$REPO" && env -u TOKENFREE_API_KEY -u VIDEO_KEY -u IMAGE_KEY RTV_TESTENV="$ENV" RTV_PRICING_FILE="$ENV/pricing.json" \
      setsid nohup cloud/task-service/scripts/start-local.sh >> "$ENV/start-task-service.out" 2>&1 < /dev/null & )
}
wait_health() { for i in $(seq 1 60); do curl -sf --noproxy '*' "$API/healthz" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
close_tunnel() {
  if [ -f "$W/tunnel.pid" ] && kill -0 "$(cat "$W/tunnel.pid")" 2>/dev/null; then
    kill "$(cat "$W/tunnel.pid")"; date -u +%FT%TZ > "$W/tunnel-closed-at.txt"; log "tunnel closed"
    sleep 20
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$HOST/healthz"); echo "$(date -u +%FT%TZ) after close: https://$HOST/healthz -> $code" >> "$W/tunnel-checks.txt"
  fi
}
back_to_mock() {
  stop_service; start_mock
  if wait_health; then state "${1:-done}"; log "3310 back on the simulated supplier"; else state "failed_restart_mock"; fi
}

# ---- 1. wait for GO ----
state waiting_for_go
deadline=$(( $(date +%s) + 24*3600 ))
while [ ! -e "$W/GO" ]; do
  [ "$(date +%s)" -gt "$deadline" ] && { state expired_no_go; exit 0; }
  sleep 3
done
log "GO received"; state opening

# ---- 2a. rotate the relay secret (CEO condition) ----
new=$(head -c 32 /dev/urandom | base64 | tr -d '=+/\n')
sed -i "s|^RTV_RELAY_SECRET=.*|RTV_RELAY_SECRET=$new|" "$ENV/task-service.secret.env"; unset new
date -u +%FT%TZ > "$W/relay-secret-rotated-at.txt"; log "RTV_RELAY_SECRET rotated (value not printed)"

# ---- 2b. fresh quick tunnel -> relay port 3311 only ----
if ! curl -sS --max-time 40 -X POST https://api.trycloudflare.com/tunnel -o "$W/quick-tunnel.secret.json"; then
  log "quick tunnel request failed"; back_to_mock failed_tunnel_request; exit 1
fi
node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1])).result;fs.writeFileSync(process.argv[2],JSON.stringify({AccountTag:r.account_tag,TunnelSecret:r.secret,TunnelID:r.id}),{mode:0o600});fs.writeFileSync(process.argv[3],r.hostname+"\n");fs.writeFileSync(process.argv[4],r.id+"\n")' \
  "$W/quick-tunnel.secret.json" "$W/tunnel-creds.secret.json" "$W/tunnel-host.txt" "$W/tunnel-id.txt" || { log "bad quick tunnel answer"; back_to_mock failed_tunnel_request; exit 1; }
HOST=$(cat "$W/tunnel-host.txt"); TID=$(cat "$W/tunnel-id.txt")
echo "https://$HOST" > "$W/tunnel-url.txt"
setsid nohup "$CF" tunnel --no-autoupdate --protocol http2 --credentials-file "$W/tunnel-creds.secret.json" --url http://127.0.0.1:3311 run "$TID" >> "$W/tunnel.log" 2>&1 < /dev/null &
echo $! > "$W/tunnel.pid"; date -u +%FT%TZ > "$W/tunnel-opened-at.txt"; log "tunnel started host=$HOST pid=$(cat "$W/tunnel.pid")"

# ---- 2c. real-mode task service ----
stop_service
( cd "$REPO" && env -u IMAGE_KEY TOKENFREE_API_KEY="$VIDEO_KEY" RTV_TESTENV="$ENV" RTV_PRICING_FILE="$ENV/pricing.json" \
    RTV_DATA_DIR="$ENV/task-service-data-real" RTV_SPEND_CAP_USD=$CAP RTV_RELAY_PUBLIC_URL="https://$HOST" \
    RTV_RELAY_URL_TTL_MS=3600000 RTV_SUPPLIER_DIRECT=1 \
    setsid nohup cloud/task-service/scripts/start-local.sh >> "$ENV/start-task-service.out" 2>&1 < /dev/null & )
wait_health || { log "real service did not start"; close_tunnel; back_to_mock failed_real_start; exit 1; }
admin /healthz > "$W/healthz.json" 2>/dev/null || true

# outside checks: relay must answer through the tunnel (404 on non-asset paths), API/admin must not be reachable
ok=0
for i in $(seq 1 30); do
  c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$HOST/healthz"); [ "$c" = 404 ] && { ok=1; break; }; sleep 4
done
{ for p in / /healthz /api/models /api/generations /admin/reconcile /admin/spend "/assets/asset_fake?exp=9999999999999&sig=bad"; do
    echo "$(date -u +%FT%TZ) https://$HOST$p -> $(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$HOST$p")"; done; } >> "$W/tunnel-checks.txt"
[ "$ok" = 1 ] || { log "tunnel not reachable from outside"; close_tunnel; back_to_mock failed_tunnel_unreachable; exit 1; }

admin /admin/spend > "$W/spend-before.json"
admin /admin/suppliers/usage > "$W/wallet-before.json"
admin /admin/reconcile > "$W/reconcile-before.json"
READY_MS=$(node -e 'console.log(Date.now())')
date -u +%FT%TZ > "$W/READY"; state open; log "READY (cap \$$CAP, committed $(jget 'd.committed_usd' < "$W/spend-before.json"), wallet $(jget 'd.tokenfree&&d.tokenfree.balanceUsd' < "$W/wallet-before.json"))"

# ---- 3. watch the one generation ----
GEN=""; FIN_AT=0; TUNNEL_OPEN=1
while :; do
  now=$(date +%s); el=$(( now - READY_MS/1000 ))
  list=$(admin /admin/generations 2>/dev/null)
  if [ -z "$GEN" ]; then
    GEN=$(echo "$list" | jget "(d.data||[]).filter(g=>g.created_at>$READY_MS).map(g=>g.id).pop()")
    [ -n "$GEN" ] && log "client generation $GEN"
  fi
  if [ -n "$GEN" ]; then
    g=$(admin "/admin/generations/$GEN" 2>/dev/null); st=$(echo "$g" | jget 'd.status')
    [ "$st" != "${last_st:-}" ] && { log "$GEN status=$st"; last_st=$st; }
    case "$st" in
      succeeded|failed|needs_review|submit_unknown)
        [ "$TUNNEL_OPEN" = 1 ] && { close_tunnel; TUNNEL_OPEN=0; }
        [ "$FIN_AT" = 0 ] && FIN_AT=$now
        del=$(echo "$g" | jget 'd.video_deleted_at||d.content_deleted_at')
        if [ "$st" != succeeded ] || [ -n "$del" ] || [ $(( now - FIN_AT )) -gt 900 ]; then
          sleep 5; echo "$g" > "$W/generation.json"; break
        fi;;
    esac
  fi
  if [ "$TUNNEL_OPEN" = 1 ] && { [ $el -gt 1800 ] || { [ -z "$GEN" ] && [ $el -gt 1200 ]; }; }; then
    log "tunnel time limit reached"; close_tunnel; TUNNEL_OPEN=0
    [ -z "$GEN" ] && { state expired_no_submit; back_to_mock expired_no_submit; exit 0; }
  fi
  [ $el -gt 5400 ] && { log "generation still not final after 90 min"; break; }
  sleep 5
done

# ---- 4. evidence + back to the simulated supplier ----
admin /admin/spend > "$W/spend-after.json"
admin /admin/suppliers/usage > "$W/wallet-after.json"
admin /admin/reconcile > "$W/reconcile-after.json"
admin /admin/assets > "$W/assets-after.json"
admin /admin/generations > "$W/generations-after.json"
st=$(jget 'd.status' < "$W/generation.json" 2>/dev/null)
if [ "$st" = succeeded ] || [ "$st" = failed ]; then back_to_mock done; else state "needs_attention_$st"; log "left real service running for manual review (cap blocks any further run)"; fi
