#!/usr/bin/env bash
# Start the Rainbow-TV *test* sub2api gateway: PostgreSQL + Redis + the official sub2api release.
#
# sub2api (Wei-Shaw/sub2api, LGPL-3.0) is used unmodified: we download the official
# release, verify its checksum and pass configuration. Nothing here patches or rebuilds it.
# All runtime data (databases, logs, secrets) lives in the test-environment directory
# OUTSIDE the repository, see docs/cloud/M0-B-test-backend.md.
#
# Needs PostgreSQL (initdb, pg_ctl) and redis-server installed on the machine, for example
#   sudo apt install postgresql redis-server       (the system services need not run)
# Set PG_BIN=/folder/with/pg_ctl and REDIS_BIN=/path/to/redis-server if they are not on PATH.
#
# Usage:  RTV_TESTENV=/path/to/rainbow-tv-testenv cloud/sub2api/start-local.sh
# Idempotent: starts only what is not running yet; stays in the foreground as sub2api.
set -euo pipefail

SUB2API_VERSION="${SUB2API_VERSION:-0.2.32}"
# sha256 of the linux amd64 archive, from the release's checksums.txt
SUB2API_SHA256="${SUB2API_SHA256:-1b27bf4ace5b41ac80152f5a6e87ca55a176ca7f76c4e83ddbb27016659ceb5d}"
SUB2API_PORT="${SUB2API_PORT:-3400}"
PG_PORT="${RTV_PG_PORT:-55432}"
REDIS_PORT="${RTV_REDIS_PORT:-56379}"
TESTENV="${RTV_TESTENV:?set RTV_TESTENV to the test environment directory (outside the repo)}"
mkdir -p "$TESTENV"
TESTENV="$(cd "$TESTENV" && pwd)"

BIN_DIR="$TESTENV/bin"; PG_DIR="$TESTENV/pg"; REDIS_DIR="$TESTENV/redis"
APP_DIR="$TESTENV/sub2api-data"; LOG_DIR="$TESTENV/logs"
mkdir -p "$BIN_DIR" "$REDIS_DIR" "$APP_DIR" "$LOG_DIR"

# ---- find PostgreSQL and Redis programs ----
find_pg() {   # $1 = program name
  if [[ -n "${PG_BIN:-}" && -x "$PG_BIN/$1" ]]; then echo "$PG_BIN/$1"; return; fi
  command -v "$1" 2>/dev/null && return
  ls -d /usr/lib/postgresql/*/bin/"$1" 2>/dev/null | sort -V | tail -1
}
INITDB="$(find_pg initdb || true)"; PG_CTL="$(find_pg pg_ctl || true)"; PSQL="$(find_pg psql || true)"
REDIS="${REDIS_BIN:-$(command -v redis-server || true)}"
if [[ -z "$INITDB" || -z "$PG_CTL" || -z "$PSQL" || -z "$REDIS" ]]; then
  echo "PostgreSQL (initdb, pg_ctl, psql) and redis-server are required. Install them (sudo apt install postgresql redis-server) or set PG_BIN." >&2
  exit 1
fi

# ---- secrets: generated once, kept in files with mode 600 ----
rand() { head -c 24 /dev/urandom | base64 | tr -d '=+/\n'; }
ENV_FILE="$TESTENV/sub2api.secret.env"
if [[ ! -f "$ENV_FILE" ]]; then
  ( umask 077; printf 'DATABASE_PASSWORD=%s\nJWT_SECRET=%s\n' "$(rand)" "$(rand)$(rand)" > "$ENV_FILE" )
fi
ADMIN_FILE="$TESTENV/admin.secret.env"   # same file cloud/sub2api/bootstrap.ts reads
if ! grep -q '^SUB2API_ADMIN_EMAIL=' "$ADMIN_FILE" 2>/dev/null; then
  ( umask 077; printf 'SUB2API_ADMIN_EMAIL=rtvadmin@example.invalid\nSUB2API_ADMIN_PASSWORD=%s\n' "$(rand)" >> "$ADMIN_FILE" )
fi
set -a; source "$ENV_FILE"; source "$ADMIN_FILE"; set +a

# ---- PostgreSQL ----
if [[ ! -f "$PG_DIR/PG_VERSION" ]]; then
  pwfile="$(mktemp)"; printf '%s' "$DATABASE_PASSWORD" > "$pwfile"
  "$INITDB" -D "$PG_DIR" -U sub2api --auth=scram-sha-256 --pwfile="$pwfile" -E UTF8 --locale=C.UTF-8 > "$LOG_DIR/pg-init.log" 2>&1
  rm -f "$pwfile"
fi
if ! "$PG_CTL" -D "$PG_DIR" status >/dev/null 2>&1; then
  "$PG_CTL" -D "$PG_DIR" -l "$LOG_DIR/pg.log" -w -o "-p $PG_PORT -k $TESTENV -c listen_addresses=127.0.0.1" start
fi
if ! PGPASSWORD="$DATABASE_PASSWORD" "$PSQL" -h 127.0.0.1 -p "$PG_PORT" -U sub2api -d postgres -Atc "select 1 from pg_database where datname='sub2api'" | grep -q 1; then
  PGPASSWORD="$DATABASE_PASSWORD" "$PSQL" -h 127.0.0.1 -p "$PG_PORT" -U sub2api -d postgres -c 'create database sub2api' >/dev/null
fi

# ---- Redis (local only, data in the test directory) ----
if ! (echo > "/dev/tcp/127.0.0.1/$REDIS_PORT") 2>/dev/null; then
  "$REDIS" --bind 127.0.0.1 --port "$REDIS_PORT" --dir "$REDIS_DIR" --daemonize yes --logfile "$LOG_DIR/redis.log" >/dev/null
fi

# ---- sub2api release ----
BIN="$BIN_DIR/sub2api-$SUB2API_VERSION"
if [[ ! -x "$BIN" ]]; then
  work="$(mktemp -d)"   # download and unpack in an empty folder of its own
  archive="sub2api_${SUB2API_VERSION}_linux_amd64.tar.gz"
  echo "Downloading sub2api $SUB2API_VERSION ..."
  curl -fsSL -o "$work/$archive" "https://github.com/Wei-Shaw/sub2api/releases/download/v$SUB2API_VERSION/$archive"
  echo "$SUB2API_SHA256  $work/$archive" | sha256sum -c --quiet - || { echo "checksum mismatch for $archive" >&2; rm -rf "$work"; exit 1; }
  mkdir "$work/x" && tar -xzf "$work/$archive" -C "$work/x"
  install -m 755 "$work/x/sub2api" "$BIN"
  rm -rf "$work"
fi

# ---- run (first start creates the tables and the administrator from the env below) ----
export AUTO_SETUP=true SERVER_HOST=127.0.0.1 SERVER_PORT="$SUB2API_PORT" SERVER_MODE=release RUN_MODE=standard
export DATABASE_HOST=127.0.0.1 DATABASE_PORT="$PG_PORT" DATABASE_USER=sub2api DATABASE_DBNAME=sub2api DATABASE_SSLMODE=disable
export REDIS_HOST=127.0.0.1 REDIS_PORT="$REDIS_PORT"
export ADMIN_EMAIL="$SUB2API_ADMIN_EMAIL" ADMIN_PASSWORD="$SUB2API_ADMIN_PASSWORD"
cd "$APP_DIR"
exec "$BIN"
