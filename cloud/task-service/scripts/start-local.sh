#!/usr/bin/env bash
# Start the Rainbow-TV test task service next to the test sub2api.
#
#   RTV_TESTENV=/path/to/rainbow-tv-testenv cloud/task-service/scripts/start-local.sh
#
# - Secrets come from $RTV_TESTENV/*.secret.env (mode 600, outside the repo).
# - If TOKENFREE_API_KEY is NOT set, the simulated 造片工厂 is started on
#   127.0.0.1:3320 (+ fake CDN on :3321) and used as the upstream: no cost.
# - If TOKENFREE_API_KEY IS set (from the secret store), the real supplier is
#   used. Then RTV_SPEND_CAP_USD is required (approved test spend cap, M0-C):
#   the service refuses any generation that would push purchase cost over it.
# - Reference uploads are served to the supplier by the relay listener
#   (127.0.0.1:${RTV_RELAY_PORT:-3311}). A real supplier needs it reachable as public HTTPS:
#   set RTV_RELAY_PUBLIC_URL to that address (reverse proxy / tunnel to the relay port ONLY).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TESTENV="${RTV_TESTENV:?set RTV_TESTENV}"
mkdir -p "$TESTENV"; TESTENV="$(cd "$TESTENV" && pwd)"
SECRETS="$TESTENV/task-service.secret.env"
LOGS="$TESTENV/logs"
mkdir -p "$LOGS"

touch "$SECRETS"; chmod 600 "$SECRETS"
add_secret() { grep -q "^$1=" "$SECRETS" || echo "$1=$(head -c 24 /dev/urandom | base64 | tr -d '=+/\n')" >> "$SECRETS"; }
add_secret RTV_SERVICE_KEY
add_secret RTV_ADMIN_KEY
add_secret MOCK_TOKENFREE_KEY
add_secret RTV_RELAY_SECRET
set -a; source "$SECRETS"; set +a
: "${SUB2API_ADMIN_KEY:?run cloud/sub2api/bootstrap.ts first}"

export RTV_WALLET=sub2api
export SUB2API_URL="${SUB2API_URL:-http://127.0.0.1:3400}"
export RTV_DATA_DIR="${RTV_DATA_DIR:-$TESTENV/task-service-data}"
export RTV_PORT="${RTV_PORT:-3310}"
# Outbound proxy: by default honour HTTPS_PROXY. RTV_SUPPLIER_DIRECT=1 connects to the supplier
# directly instead (2026-12-19: this machine's local proxy cut supplier POSTs after 5 s, GETs were fine).
if [[ "${RTV_SUPPLIER_DIRECT:-0}" == "1" ]]; then unset NODE_USE_ENV_PROXY; else export NODE_USE_ENV_PROXY=1; fi

NODE="node --disable-warning=ExperimentalWarning"
if [[ -z "${TOKENFREE_API_KEY:-}" ]]; then
  echo "TOKENFREE_API_KEY not set -> using the simulated supplier"
  $NODE "$HERE/mock/tokenfree-mock.ts" --port 3320 --cdn-port 3321 --key "$MOCK_TOKENFREE_KEY" >> "$LOGS/mock-tokenfree.log" 2>&1 &
  echo $! > "$TESTENV/mock-tokenfree.pid"
  export TOKENFREE_BASE_URL=http://127.0.0.1:3320
  export TOKENFREE_API_KEY="$MOCK_TOKENFREE_KEY"
  export RTV_RELAY_ALLOW_HTTP=1   # the mock runs on this machine and can fetch plain-http relay links
  sleep 1
else
  : "${RTV_SPEND_CAP_USD:?real supplier: set RTV_SPEND_CAP_USD to the approved test spend cap}"
  echo "real supplier; spend cap \$${RTV_SPEND_CAP_USD}; relay public URL: ${RTV_RELAY_PUBLIC_URL:-<none: reference uploads disabled>}"
fi
# PID file so stop scripts kill exactly this process (other people may run their own copies).
echo $$ > "$TESTENV/task-service.pid"
exec $NODE "$HERE/src/main.ts" >> "$LOGS/task-service.log" 2>&1
