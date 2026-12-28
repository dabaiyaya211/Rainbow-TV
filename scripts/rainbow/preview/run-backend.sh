#!/usr/bin/env bash
# Starts the preview's OWN test backend (idempotent: only starts what is not running)
# (separate database, simulated upstream, no real keys, no cost).
# Ports: sub2api 3350 (PostgreSQL 55432, Redis 56379), task service 3360 (relay 3361), simulated upstream 3370/3371.
BASE="$(cd "$(dirname "$0")/.." && pwd)"   # preview home (bin/ lives inside it)
APP="$BASE/app"
export RTV_TESTENV="$BASE/testenv"
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY NODE_USE_ENV_PROXY TOKENFREE_API_KEY
export SUB2API_PORT=3350 SUB2API_URL=http://127.0.0.1:3350
export RTV_PORT=3360 RTV_RELAY_PORT=3361
export PATH="$BASE/nodebin:/usr/local/bin:/usr/bin:/bin"
LOGS="$RTV_TESTENV/logs"; mkdir -p "$LOGS"
NODE="node --disable-warning=ExperimentalWarning"

if ! (ss -ltn | grep -q ':3350 '); then
  setsid "$APP/cloud/sub2api/start-local.sh" >> "$LOGS/sub2api.out" 2>&1 &
  for i in $(seq 1 30); do curl -s --noproxy '*' -o /dev/null http://127.0.0.1:3350/health && break; sleep 1; done
fi
(cd "$APP" && $NODE cloud/sub2api/bootstrap.ts >> "$LOGS/bootstrap.out" 2>&1)

SECRETS="$RTV_TESTENV/task-service.secret.env"
add_secret() { grep -q "^$1=" "$SECRETS" || echo "$1=$(head -c 24 /dev/urandom | base64 | tr -d '=+/\n')" >> "$SECRETS"; }
for k in RTV_SERVICE_KEY RTV_ADMIN_KEY MOCK_TOKENFREE_KEY RTV_RELAY_SECRET; do add_secret $k; done
chmod 600 "$SECRETS"

if ! (ss -ltn | grep -q ':3370 '); then
  set -a; source "$RTV_TESTENV/task-service.secret.env"; set +a
  setsid $NODE "$APP/cloud/task-service/mock/tokenfree-mock.ts" --port 3370 --cdn-port 3371 --key "$MOCK_TOKENFREE_KEY" >> "$LOGS/mock.log" 2>&1 &
  sleep 1
fi
if ! grep -q '^SUB2API_ADMIN_KEY=' "$SECRETS"; then
  # bootstrap needs the owner to accept sub2api's compliance notice once (docs/rainbow/WEB_PREVIEW.md); retried at the next start
  echo "task service not started: no SUB2API_ADMIN_KEY yet (see $LOGS/bootstrap.out)" >> "$LOGS/task-service.log"
elif ! (ss -ltn | grep -q ':3360 '); then
  set -a; source "$RTV_TESTENV/task-service.secret.env"; set +a
  export RTV_WALLET=sub2api RTV_DATA_DIR="$RTV_TESTENV/task-service-data"
  export TOKENFREE_BASE_URL=http://127.0.0.1:3370 TOKENFREE_API_KEY="$MOCK_TOKENFREE_KEY" RTV_RELAY_ALLOW_HTTP=1
  setsid $NODE "$APP/cloud/task-service/src/main.ts" >> "$LOGS/task-service.log" 2>&1 &
fi
