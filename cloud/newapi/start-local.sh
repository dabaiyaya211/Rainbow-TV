#!/usr/bin/env bash
# Start the Rainbow-TV *test* New API gateway from the official release binary.
#
# New API (QuantumNous/new-api, AGPLv3) is used unmodified: we only download the
# official release, verify its checksum and pass configuration. Nothing in this
# repository patches or rebuilds it.
#
# Everything that changes at runtime (database, logs, secrets) lives in the
# test-environment directory OUTSIDE the repository, see docs/cloud/M0-B-test-backend.md.
#
# Usage:  RTV_TESTENV=/path/to/rainbow-tv-testenv cloud/newapi/start-local.sh
set -euo pipefail

NEWAPI_VERSION="${NEWAPI_VERSION:-v1.0.0-rc.53}"
# sha256 from the release's checksums-linux.txt (linux amd64 binary)
NEWAPI_SHA256="${NEWAPI_SHA256:-d44f4b89220c9f42363aa763dc085fa381b0fd59938ab0488be6c7a76d534d15}"
NEWAPI_PORT="${NEWAPI_PORT:-3300}"
TESTENV="${RTV_TESTENV:?set RTV_TESTENV to the test environment directory (outside the repo)}"
mkdir -p "$TESTENV"
TESTENV="$(cd "$TESTENV" && pwd)"   # absolute: we cd into the data dir before exec

BIN_DIR="$TESTENV/bin"
DATA_DIR="$TESTENV/newapi-data"
LOG_DIR="$TESTENV/newapi-logs"
ENV_FILE="$TESTENV/newapi.env"
BIN="$BIN_DIR/new-api-$NEWAPI_VERSION"

mkdir -p "$BIN_DIR" "$DATA_DIR" "$LOG_DIR"

if [[ ! -x "$BIN" ]]; then
  echo "Downloading New API $NEWAPI_VERSION ..."
  curl -fsSL -o "$BIN.part" \
    "https://github.com/QuantumNous/new-api/releases/download/$NEWAPI_VERSION/new-api-$NEWAPI_VERSION"
  mv "$BIN.part" "$BIN"
  chmod +x "$BIN"
fi
echo "$NEWAPI_SHA256  $BIN" | sha256sum -c --quiet - || { echo "checksum mismatch for $BIN" >&2; exit 1; }

# Secrets are generated once and kept only in the test-environment env file (mode 600).
if [[ ! -f "$ENV_FILE" ]]; then
  umask 077
  {
    echo "SESSION_SECRET=$(head -c 32 /dev/urandom | base64 | tr -d '=+/\n')"
    echo "CRYPTO_SECRET=$(head -c 32 /dev/urandom | base64 | tr -d '=+/\n')"
  } > "$ENV_FILE"
fi
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

export SQLITE_PATH="$DATA_DIR/new-api.db?_busy_timeout=30000"
export TZ="${TZ:-Asia/Shanghai}"
export GIN_MODE=release
export MEMORY_CACHE_ENABLED=false   # keep balances read straight from the DB (simpler to audit in test)
export DEFAULT_LANGUAGE="${DEFAULT_LANGUAGE:-zh-CN}"

cd "$DATA_DIR"
exec "$BIN" --port "$NEWAPI_PORT" --log-dir "$LOG_DIR"
