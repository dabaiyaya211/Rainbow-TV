#!/usr/bin/env bash
# One-time (and repeatable) setup of the Rainbow-TV local web preview on the owner's Windows + WSL computer.
#   bash scripts/rainbow/preview/install.sh [--no-windows]
# Creates ~/rainbow-preview (checkout of GitHub main, data, test backend, scripts), a systemd user service that
# starts at every WSL boot, and (unless --no-windows) the Windows shortcuts. Safe to run again.
# It never touches an installed RainbowTV / OpenTV, its Jimeng component or logins: all data lives in ~/rainbow-preview/data.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_HOME="$(getent passwd "$(id -un)" | cut -d: -f6)"
BASE="${PREVIEW_HOME:-$REAL_HOME/rainbow-preview}"
REPO_URL="${PREVIEW_REPO_URL:-https://github.com/dabaiyaya211/Rainbow-TV}"
WIN_USER="${WIN_USER:-$(id -un)}"
WIN_DIR="/mnt/c/Users/$WIN_USER/RainbowTV-Preview"
DISTRO="${WSL_DISTRO_NAME:-Ubuntu}"
if (echo > /dev/tcp/127.0.0.1/7897) 2>/dev/null; then export https_proxy=http://127.0.0.1:7897; fi

command -v node >/dev/null || { echo "node (>=22.19) not found on PATH"; exit 1; }
mkdir -p "$BASE"/{bin,logs,run,data/home,data/opentv-home,data/projects,testenv/bin,testenv/logs}
# Services run without the login shell PATH (nvm), so pin the folder of the node used now.
ln -sfn "$(dirname "$(readlink -f "$(command -v node)")")" "$BASE/nodebin"
export PATH="$BASE/nodebin:$PATH"
[[ -d "$BASE/app/.git" ]] || git clone --depth 1 --branch main "$REPO_URL" "$BASE/app"
(cd "$BASE/app" && npm ci --include=optional --ignore-scripts > "$BASE/logs/npm-ci.log" 2>&1)
# The test backend (sub2api) needs PostgreSQL and Redis; cloud/sub2api/start-local.sh downloads sub2api itself.
have_pg() { command -v pg_ctl >/dev/null || ls /usr/lib/postgresql/*/bin/pg_ctl >/dev/null 2>&1; }
if ! have_pg || ! command -v redis-server >/dev/null; then
  echo "PostgreSQL and Redis are needed for the test backend. Install them once, then run this script again:"
  echo "  sudo apt install postgresql redis-server"
  echo "  sudo systemctl disable --now postgresql redis-server   # optional: the preview runs its own private copies"
  exit 1
fi
for f in run-server.sh run-backend.sh supervisor.sh update.sh write-info.sh preview-server.ts; do install -m 755 "$SRC/$f" "$BASE/bin/$f"; done
"$BASE/bin/update.sh" --force

mkdir -p "$REAL_HOME/.config/systemd/user"
cat > "$REAL_HOME/.config/systemd/user/rainbow-tv-preview.service" <<UNIT
[Unit]
Description=Rainbow-TV local web preview (RAI-48)
After=network.target

[Service]
ExecStart=$BASE/bin/supervisor.sh
Restart=always
RestartSec=10
KillMode=control-group

[Install]
WantedBy=default.target
UNIT
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user daemon-reload
systemctl --user enable rainbow-tv-preview.service
systemctl --user restart rainbow-tv-preview.service

if [[ "${1:-}" != "--no-windows" && -d "/mnt/c/Users/$WIN_USER" ]]; then
  mkdir -p "$WIN_DIR"
  sed "s/@DISTRO@/$DISTRO/;s/@USER@/$(id -un)/;s/@UID@/$(id -u)/;s|@BASE@|$BASE|" "$SRC/windows/open-preview.cmd" | sed 's/\r$//;s/$/\r/' > "$WIN_DIR/open-preview.cmd"
  sed "s/@DISTRO@/$DISTRO/;s/@USER@/$(id -un)/;s/@UID@/$(id -u)/;s|@BASE@|$BASE|" "$SRC/windows/update-preview.cmd" | sed 's/\r$//;s/$/\r/' > "$WIN_DIR/update-preview.cmd"
  cp "$SRC/windows/make-shortcuts.ps1" "$WIN_DIR/make-shortcuts.ps1"
  "$(command -v powershell.exe || echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$WIN_DIR/make-shortcuts.ps1")" || echo "Could not create shortcuts (security software may have blocked it); double-click $WIN_DIR/open-preview.cmd instead."
fi
echo "Preview ready: http://localhost:41780/"
