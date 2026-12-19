#!/usr/bin/env bash
# Start a built binary against a throwaway data folder and check that it really serves.
#
# usage: scripts/smoke-binary.sh <binary> [expected-version]
#
# A binary that compiles can still fail at its first start: under Bun 1.5's AOT compiler,
# the migrations were once compiled in as file paths instead of SQL, and the build said
# nothing. This runs what a fresh install runs first — the migrations, the page with its
# styles, the logo — so the release workflow stops before uploading such a binary. It needs
# no Docker and no root, and leaves nothing behind. Works with the bash of macOS (3.2).
set -euo pipefail

BIN="$1"
EXPECTED_VERSION="${2:-}"
PORT="${SMOKE_PORT:-39700}"
BASE="http://127.0.0.1:$PORT"

case "$BIN" in /*) ;; *) BIN="$PWD/$BIN" ;; esac
[ -x "$BIN" ] || { echo "✖ not an executable: $BIN"; exit 1; }

DATA="$(mktemp -d)"
LOG="$DATA/server.log"
PID=""
cleanup() {
  if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$DATA"
}
trap cleanup EXIT

fail() {
  echo "✖ $1"
  echo "--- server log ---"
  cat "$LOG" 2>/dev/null || true
  exit 1
}

# The binary creates its data folder before it parses its arguments, even for --version, and
# a CI runner cannot write the default (/var/lib/anpan-os, or /usr/local/var on macOS).
RUNTIME_CONFIG_DIR="$DATA" "$BIN" --version > "$DATA/version.txt" 2>&1 || { cat "$DATA/version.txt"; fail "--version failed"; }
VERSION_LINE="$(tail -n 1 "$DATA/version.txt")"
echo "• $VERSION_LINE"
if [ -n "$EXPECTED_VERSION" ]; then
  # The whole token: "v0.17.10" must not pass for "0.17.1".
  VERSION_TOKEN="$(printf '%s\n' "$VERSION_LINE" | awk '{ print $2 }')"
  [ "$VERSION_TOKEN" = "v$EXPECTED_VERSION" ] || fail "expected v$EXPECTED_VERSION, got ${VERSION_TOKEN:-nothing}"
fi

# Whatever answers must be this binary: refuse a port something else already serves, and
# below require the binary's own log to say it is listening there.
if curl -s -m 1 -o /dev/null "$BASE/"; then fail "something already answers on port $PORT; set SMOKE_PORT"; fi

printf '[server]\nport = %s\nbind = "local"\n' "$PORT" > "$DATA/config.toml"
(cd "$DATA" && RUNTIME_CONFIG_DIR="$DATA" exec "$BIN") > "$LOG" 2>&1 &
PID=$!

# Up to 30 s: a cold first start creates the database and runs every migration.
up=""
for _ in $(seq 1 300); do
  if curl -fs -m 1 -o /dev/null "$BASE/api/health"; then up=1; break; fi
  kill -0 "$PID" 2>/dev/null || fail "the server exited during startup"
  sleep 0.1
done
[ -n "$up" ] || fail "no answer from $BASE/api/health within 30 s"
kill -0 "$PID" 2>/dev/null || fail "the server exited after answering — something else serves port $PORT"
grep -q "running at http://127.0.0.1:$PORT" "$LOG" || fail "the binary did not report listening on port $PORT"
echo "• health: $(curl -fs "$BASE/api/health")"

grep -q "Migrations completed successfully" "$LOG" || fail "the migrations did not report success"
echo "• migrations ran"

# Each response goes to a file before it is checked. Piped straight into `grep -q` or
# `head`, the reader can exit at its first match while curl is still writing; curl then
# fails on the closed pipe, and with pipefail a good binary would be reported as broken.
curl -fs -o "$DATA/page.html" "$BASE/" || fail "GET / failed"
CSS="$(awk 'match($0, /href="\/[^"]*\.css"/) { s = substr($0, RSTART + 6, RLENGTH - 7); if (!found) { print s; found = 1 } }' "$DATA/page.html")"
[ -n "$CSS" ] || fail "the page links no stylesheet"
curl -fs -o "$DATA/style.css" "$BASE$CSS" || fail "GET $CSS failed"
# A Tailwind utility the page always uses: proof the stylesheet went through Tailwind.
grep -q 'bg-gray-950' "$DATA/style.css" || fail "the stylesheet $CSS has no Tailwind classes"
echo "• page and styles"

curl -fs -o "$DATA/icon.svg" "$BASE/anpan-icon.svg" || fail "GET /anpan-icon.svg failed"
[ "$(head -c 4 "$DATA/icon.svg")" = "<svg" ] || fail "/anpan-icon.svg is not the SVG"
echo "• logo"

echo "✔ $(basename "$BIN") starts and serves"
