#!/usr/bin/env bash
#
# replay-defence.sh -- the two VM scenes in the dashboard, offline.
#
#   demo/replay-defence.sh r35          # scene 1: a typical run (both survive)
#   demo/replay-defence.sh r62          # scene 2: the baseline is OOM-killed
#   SPEED=1 demo/replay-defence.sh r62  # real time (default 8x: ten minutes in 75 s)
#
# Starts two collectors in replay mode (SAMM on 9100, baseline on 9101). Open
# both pages; nothing plays until you press "Start replay" on either one, which
# starts both at the same instant. A page opened or reloaded later catches up.
# "Replay again" restarts both. Ctrl+C stops both. Needs only Node: no Docker, no k6, no network. Prepare the files once:
#   node demo/prepare-defence-replay.js vm-results/demo-20261122 demo/recordings/defence
set -euo pipefail
cd "$(dirname "$0")/.."
SCENE="${1:-}"
case "$SCENE" in r35|r62) ;; *) echo "usage: $0 r35|r62"; exit 2 ;; esac
DIR="demo/recordings/defence/$SCENE"
SPEED="${SPEED:-8}"
samm=$(ls "$DIR"/*-samm-*.jsonl 2>/dev/null | head -1)
base=$(ls "$DIR"/*-baseline-*.jsonl 2>/dev/null | head -1)
[ -n "$samm" ] && [ -n "$base" ] || { echo "no recordings in $DIR; run demo/prepare-defence-replay.js first"; exit 1; }
for port in 9100 9101; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is in use"; exit 1; fi
done
node demo/collector.js --label SAMM --mode samm --port 9100 --record-dir "$DIR" \
  --replay "$samm" --speed "$SPEED" --wait-for-start --peer http://127.0.0.1:9101 & S=$!
node demo/collector.js --label BASELINE --mode baseline --port 9101 --record-dir "$DIR" \
  --replay "$base" --speed "$SPEED" --wait-for-start --peer http://127.0.0.1:9100 & B=$!
trap 'kill $S $B 2>/dev/null || true' EXIT INT TERM
echo
echo "Scene $SCENE at ${SPEED}x. Open both pages, then press Start replay on either:"
echo "  SAMM:     http://localhost:9100/v2.html"
echo "  Baseline: http://localhost:9101/v2.html"
echo "Ctrl+C to stop."
wait
