#!/usr/bin/env bash
# Rainbow-TV (RAI-18): prove the private, UNLICENSED OpenDesign packages are gone.
#   @powerformer/vela-cli      (private login program "vela")
#   @powerformer/prism-client  (private price-page SDK)
#
# Usage:  bash scripts/rainbow/check-no-private-deps.sh [build-output-dir ...]
#   No argument: checks the source tree and the installed node_modules only.
#   With directories (e.g. desktop/.stage, desktop/release/win-unpacked, an unpacked installer):
#   also checks the packaged files by name and by content.
# Exit code 0 = clean, 1 = something found (each finding is printed).
set -u
cd "$(dirname "$0")/../.."
fail=0
note() { echo "FOUND: $*"; fail=1; }
PATTERN='@powerformer/(vela-cli|prism-client)'

echo "== 1. package.json / package-lock.json (root and desktop)"
for f in package.json package-lock.json desktop/package.json desktop/package-lock.json; do
  [ -f "$f" ] || continue
  if grep -n -E "$PATTERN" "$f" >/tmp/rainbow-check.$$ 2>&1; then note "$f"; cat /tmp/rainbow-check.$$; fi
done

echo "== 2. source imports (server/, shared/, web/src, mcp/, cli/, desktop/src, desktop/scripts; tests excluded)"
if grep -rn -E "(from|import|require\()[ (]*['\"]($PATTERN)|check-vela" server shared web/src mcp cli desktop/src desktop/scripts scripts \
     --include=*.ts --include=*.tsx --include=*.mjs --include=*.cjs --include=*.js --include=*.json --include=*.yml \
     --exclude='*.test.*' --exclude=check-no-private-deps.sh --exclude=licenses.mjs >/tmp/rainbow-check.$$ 2>&1; then
  note "source references"; cat /tmp/rainbow-check.$$
fi
[ ! -e desktop/scripts/check-vela.mjs ] || note "desktop/scripts/check-vela.mjs still exists"

echo "== 3. installed node_modules"
# RAINBOW_CHECK_SKIP_NODE_MODULES=1 is for the automated test, which must not depend on a stale local install.
for d in node_modules/@powerformer/vela-cli node_modules/@powerformer/vela-cli-* node_modules/@powerformer/prism-client \
         desktop/node_modules/@powerformer/vela-cli desktop/node_modules/@powerformer/prism-client \
         node_modules/.bin/vela node_modules/.bin/vela.cmd; do
  [ -n "${RAINBOW_CHECK_SKIP_NODE_MODULES:-}" ] && break
  if [ -e "$d" ] || [ -L "$d" ]; then note "$d is installed (run: npm ci)"; fi
done

for out in "$@"; do
  echo "== 4. build output: $out"
  if [ ! -d "$out" ]; then note "$out is not a directory"; continue; fi
  files=$(find "$out" \( -iname 'vela' -o -iname 'vela.exe' -o -iname 'vela.cmd' -o -iname 'vela.cjs' -o -iname 'vela-cli*' -o -iname 'prism-client' -o -ipath '*/app-server/connector' \) 2>/dev/null)
  [ -z "$files" ] || { note "files/folders named vela or prism-client in $out:"; echo "$files"; }
  # asar archives are plain concatenated files, so grep sees the paths and source text inside them.
  if grep -rIl -E "$PATTERN" "$out" >/tmp/rainbow-check.$$ 2>/dev/null; then note "text files mentioning the packages in $out:"; head -20 /tmp/rainbow-check.$$; fi
  if grep -rl -a -E "$PATTERN" "$out" >/tmp/rainbow-check.$$ 2>/dev/null; then note "binary files (e.g. app.asar) mentioning the packages in $out:"; head -20 /tmp/rainbow-check.$$; fi
done
rm -f /tmp/rainbow-check.$$

if [ "$fail" -eq 0 ]; then echo "OK: no @powerformer/vela-cli or @powerformer/prism-client found."; else echo "FAILED"; fi
exit "$fail"
