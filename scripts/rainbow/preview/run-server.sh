#!/usr/bin/env bash
# Web preview server: loopback only, isolated data, no outside network, no telemetry.
BASE="$(cd "$(dirname "$0")/.." && pwd)"   # preview home (bin/ lives inside it)
cd "$BASE/app"
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
export HOME="$BASE/data/home"
export OPENTV_HOME="$BASE/data/opentv-home"
export OPENTV_CONFIG_PATH="$BASE/data/opentv-home/config.json"
export OPENTV_PROJECTS_DIR="$BASE/data/projects"
export OPENTV_TELEMETRY=off DO_NOT_TRACK=1
export RAINBOW_API_URL=http://127.0.0.1:3360   # the preview's own test backend, never the real one
export RAINBOW_PREVIEW_PORT="${RAINBOW_PREVIEW_PORT:-41780}"
export PATH="$BASE/nodebin:/usr/local/bin:/usr/bin:/bin"
mkdir -p "$HOME" "$OPENTV_HOME" "$OPENTV_PROJECTS_DIR"
export RAINBOW_PREVIEW_APP="$BASE/app"
exec node --experimental-strip-types "$BASE/bin/preview-server.ts"
