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

VERSION_LINE="$("$BIN" --version | tail -1)"
echo "• $VERSION_LINE"
if [ -n "$EXPECTED_VERSION" ]; then
  case "$VERSION_LINE" in *"v$EXPECTED_VERSION"*) ;; *) fail "expected v$EXPECTED_VERSION";; esac
fi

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
echo "• health: $(curl -fs "$BASE/api/health")"

grep -q "Migrations completed successfully" "$LOG" || fail "the migrations did not report success"
echo "• migrations ran"

PAGE="$(curl -fs "$BASE/")" || fail "GET / failed"
CSS="$(printf '%s' "$PAGE" | grep -o 'href="/[^"]*\.css"' | head -1 | sed 's/href="//; s/"$//')"
[ -n "$CSS" ] || fail "the page links no stylesheet"
# A Tailwind utility the page always uses: proof the stylesheet went through Tailwind.
curl -fs "$BASE$CSS" | grep -q 'bg-gray-950' || fail "the stylesheet $CSS has no Tailwind classes"
echo "• page and styles"

ICON="$(curl -fs "$BASE/anpan-icon.svg")" || fail "GET /anpan-icon.svg failed"
case "$ICON" in "<svg"*) ;; *) fail "/anpan-icon.svg is not the SVG";; esac
echo "• logo"

echo "✔ $(basename "$BIN") starts and serves"
