#!/usr/bin/env bash
#
# live-on-laptop.sh -- the live dashboard on this machine, one allocator at a time.
#
#   demo/live-on-laptop.sh            # SAMM
#   demo/live-on-laptop.sh baseline   # V8 on jemalloc
#
# Starts the collector and the container, then open
# http://localhost:9100/v2.html and press "Test with K6". To compare, click
# "Back to V8 Baseline" on the page and run the same seed: the other mode's
# last run is drawn as the dashed reference line. Ctrl+C stops the collector
# (and k6) and removes the container.
#
# For showing the system run, not for measuring: no host probe, no pinned
# cores, the shadow profiler and telemetry off. Quote the paper's numbers.
#
# Settings (environment): PORT (9100, the page), SERVER_PORT (3000, the server
# container), and the run form's defaults K (2.0), SEED (20250973, main-study
# r62), MINUTES (3). Needs Docker, k6 v0.55.0 and the two :bench images
# (docker build lines in demo/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-samm}"
case "$MODE" in samm|baseline) ;; *) echo "usage: $0 [samm|baseline]"; exit 2 ;; esac
PORT="${PORT:-9100}" SERVER_PORT="${SERVER_PORT:-3000}"
K="${K:-2.0}" SEED="${SEED:-20250973}" MINUTES="${MINUTES:-3}"

command -v docker >/dev/null || { echo "docker not found"; exit 1; }
command -v k6 >/dev/null || { echo "k6 not found (v0.55.0 needed)"; exit 1; }
for img in samm-baseline:bench samm-enabled:bench; do
  docker image inspect "$img" >/dev/null 2>&1 || { echo "image $img missing: see 'Once per machine' in demo/README.md"; exit 1; }
done
for p in "$PORT" "$SERVER_PORT" 6565 5665; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "port $p is in use (SERVER_PORT=... or PORT=... to move ours)"; exit 1; fi
done
if docker ps -a --format '{{.Names}}' | grep -qx samm-demo; then
  echo "a container named samm-demo exists already; remove it with: docker rm -f samm-demo"; exit 1
fi

node demo/collector.js --label LAPTOP --mode "$MODE" --port "$PORT" \
  --server "http://127.0.0.1:$SERVER_PORT" --k "$K" --seed "$SEED" --minutes "$MINUTES" &
C=$!
cleanup() { kill "$C" 2>/dev/null || true; wait "$C" 2>/dev/null || true; docker rm -f samm-demo >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

for _ in $(seq 1 40); do curl -sf -o /dev/null "http://127.0.0.1:$PORT/v2.html" && break; sleep 0.5; done
curl -s -X POST "http://127.0.0.1:$PORT/mode" -d "{\"mode\":\"$MODE\"}" >/dev/null
echo
echo "Starting the $MODE container. Open http://localhost:$PORT/v2.html, wait for \"container up\","
echo "then press Test with K6 (k = $K, seed $SEED, $MINUTES min by default). Ctrl+C here to stop."
wait "$C"
