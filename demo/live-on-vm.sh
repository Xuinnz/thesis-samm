#!/usr/bin/env bash
#
# live-on-vm.sh -- the live dashboard on the benchmark VM, driven from the
# laptop. A fallback for "can we see it run?": the defence normally uses the
# replays and the run browser. Live runs are illustrations, never results.
#
#   demo/live-on-vm.sh up [samm|baseline]  start the VM (asks first), pull, build both
#                                          images, start the collector in that mode,
#                                          and arm a power-off timer (SHUTDOWN_MINUTES)
#   demo/live-on-vm.sh tunnel              forward localhost:LOCAL_PORT to the VM's
#                                          dashboard; leave it running, then open
#                                          http://localhost:LOCAL_PORT/v2.html
#   demo/live-on-vm.sh status              VM state, collector, container
#   demo/live-on-vm.sh down                stop the collector and container, power the VM off
#
# Settings (environment): GCP_PROJECT (required), GCP_ZONE (default
# us-central1-a), VM_NAME (default samm-bench), LOCAL_PORT (9100),
# SHUTDOWN_MINUTES (120), K (2.0), SEED (20250973, main-study r62), MINUTES (3).
# K, SEED and MINUTES are only the run form's defaults; they can be changed on
# the page before pressing Start.
#
# No host probe, campaign lock or study settings: this only shows the system
# running. The container starts with the shadow profiler and telemetry off
# (collector.js); the collector's once-a-second sampling feeds the page.
#
# One allocator at a time (the collector runs one container): run SAMM, then
# click "Back to V8 Baseline" on the page and run the same seed. The other
# mode's last run is drawn as the dashed reference line.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in up|tunnel|status|down) ;; *) sed -n '3,25p' "$0"; exit 2 ;; esac

PROJECT="${GCP_PROJECT:?set GCP_PROJECT to your Google Cloud project id}"
ZONE="${GCP_ZONE:-us-central1-a}"
NAME="${VM_NAME:-samm-bench}"
LOCAL_PORT="${LOCAL_PORT:-9100}"
SHUTDOWN_MINUTES="${SHUTDOWN_MINUTES:-120}"
K="${K:-2.0}" SEED="${SEED:-20250973}" MINUTES="${MINUTES:-3}"
G=(gcloud compute --project "$PROJECT")
remote() { "${G[@]}" ssh "$NAME" --zone "$ZONE" --command "$1"; }
state() { "${G[@]}" instances describe "$NAME" --zone "$ZONE" --format 'value(status)'; }

case "${1:-}" in
  up)
    MODE="${2:-samm}"
    case "$MODE" in samm|baseline) ;; *) echo "usage: $0 up [samm|baseline]"; exit 2 ;; esac
    if [ "$(state)" != "RUNNING" ]; then
      read -r -p "Start $NAME ($ZONE)? It bills until 'down' or the ${SHUTDOWN_MINUTES}-minute timer. [y/N] " ok
      [ "$ok" = "y" ] || { echo "Not started."; exit 1; }
      "${G[@]}" instances start "$NAME" --zone "$ZONE"
      echo "Waiting for ssh..."
      for _ in $(seq 1 30); do remote true 2>/dev/null && break; sleep 5; done
    fi
    remote "set -e; cd ~/samm-final
      mkdir -p results
      if [ -n \"\$(docker ps -q)\" ] || ! flock -n results/.study.lock true; then
        echo 'REFUSED: something is running on the VM (a study run or a container).'; exit 1; fi
      sudo shutdown -h +$SHUTDOWN_MINUTES 'live demo: power-off timer'
      git pull --ff-only && git log -1 --format='code at %h %s'
      echo 'building images (cached layers make this quick)...'
      docker build -q -f docker/baseline-environment/Dockerfile -t samm-baseline:bench . >/dev/null
      docker build -q -f docker/samm-environment/Dockerfile -t samm-enabled:bench . >/dev/null
      (setsid nohup node demo/collector.js --label VM --mode $MODE --port 9100 \
         --k $K --seed $SEED --minutes $MINUTES > ~/live-demo.log 2>&1 < /dev/null & echo \$! > ~/live-demo.pid)
      sleep 3
      curl -s -X POST localhost:9100/mode -d '{\"mode\":\"$MODE\"}'; echo
      echo \"collector up (pid \$(cat ~/live-demo.pid)); VM powers off in $SHUTDOWN_MINUTES min at the latest\""
    echo
    echo "Next, in another terminal: $0 tunnel   then open http://localhost:$LOCAL_PORT/v2.html"
    ;;
  tunnel)
    echo "Forwarding http://localhost:$LOCAL_PORT -> $NAME:9100 (Ctrl+C to close the tunnel)"
    "${G[@]}" ssh "$NAME" --zone "$ZONE" -- -N -L "$LOCAL_PORT:localhost:9100"
    ;;
  status)
    echo "VM: $(state)"
    [ "$(state)" = "RUNNING" ] && remote "
      if [ -f ~/live-demo.pid ] && kill -0 \$(cat ~/live-demo.pid) 2>/dev/null; then echo \"collector: running (pid \$(cat ~/live-demo.pid))\"; else echo 'collector: not running'; fi
      docker ps --format 'container: {{.Names}} {{.Image}} {{.Status}}'
      tail -3 ~/live-demo.log 2>/dev/null" || true
    ;;
  down)
    if [ "$(state)" = "RUNNING" ]; then
      remote "if [ -f ~/live-demo.pid ]; then kill \$(cat ~/live-demo.pid) 2>/dev/null || true; sleep 3; rm -f ~/live-demo.pid; fi
        docker rm -f samm-demo >/dev/null 2>&1 || true; echo 'collector and container stopped'" || true
      "${G[@]}" instances stop "$NAME" --zone "$ZONE"
    fi
    echo "VM: $(state)"
    ;;
  *)
    sed -n '3,25p' "$0"; exit 2 ;;
esac
