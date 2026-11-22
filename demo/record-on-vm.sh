#!/usr/bin/env bash
#
# record-on-vm.sh -- the defence demo's recordings, on samm-bench.
#
# Copy this, record-run.js, k6rest.js and k6dash.js to a folder outside the
# repository on the VM and run it through infra/then-poweroff.sh. It checks out
# the main study's own commit, makes a short smoke run on a seed outside the
# main study, and records the scenes only if that run proves the measured
# system, the routing table and both images are the main study's.
#
# The scenes and the rules were fixed on 2026-11-22, before any recording:
#
#   r35 (seed 20250946)  typical: closest to both conditions' medians, among
#                        the replicates both completed
#   r62 (seed 20250973)  failure: median time of death of the 16 killed
#                        baseline runs (tie: median SAMM memory)
#
# One take each. A take is repeated only for a technical failure (host probe,
# missing data, a hash mismatch), never because of what it shows. These runs
# are illustrations and are never part of the statistics: k6's web dashboard
# is on (for live latency), which the study's runs did not have.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="${REPO_ROOT:-$HOME/samm-final}"
OUT="${OUT:-$REPO_ROOT/benchmark-results/demo-20261122}"
COMMIT=16bd2f56243aed51381d7c8e22459a58b9759497
MAIN="$REPO_ROOT/benchmark-results/main-study"

cd "$REPO_ROOT"
mkdir -p results
exec 9> results/.study.lock
flock -n 9 || { echo "REFUSED: a study run holds the lock."; exit 1; }
[ ! -e "$OUT" ] || { echo "REFUSED: $OUT exists; a take is never recorded over."; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "REFUSED: tracked files have changes."; exit 1; }
[ -z "$(docker ps -q)" ] || { echo "REFUSED: containers are running."; exit 1; }

RECORDER=""
finish() {
  if [ -n "$RECORDER" ]; then kill "$RECORDER" 2>/dev/null || true; fi
  git -C "$REPO_ROOT" switch -q main || true
}
trap finish EXIT
git switch -q --detach "$COMMIT"

set -a
# shellcheck source=/dev/null
source infra/study.env
set +a
mkdir -p "$OUT/recordings"

# The probe must measure k6 without the dashboard, as in the study.
printf '#!/usr/bin/env bash\nexec env -u K6_WEB_DASHBOARD "%s" "$@"\n' \
  "$REPO_ROOT/internal-validation/host-probe.sh" > "$OUT/probe.sh"
chmod +x "$OUT/probe.sh"

# record <tag> <seed> <minutes> <probe every>
record() {
  local tag="$1" seed="$2" minutes="$3" probe="$4" rc=0
  echo; echo "######## $tag: seed $seed, $minutes min"
  taskset -c 0 node "$HERE/record-run.js" --out "$OUT/recordings" --tag "$tag" > "$OUT/$tag-recorder.log" 2>&1 &
  RECORDER=$!
  # run_replicates adds the replicate index (1) to the base seed
  env K=2.0 N=1 CONDITIONS="jemalloc samm" SCHEDULE_SEED=$((seed - 1)) SIMULATION_MINUTES="$minutes" \
    PROBE_EVERY="$probe" HOST_PROBE_CMD="$OUT/probe.sh" RESULTS_DIR="$OUT/$tag" REQUIRE_CLEAN=1 \
    K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_HOST=127.0.0.1 K6_WEB_DASHBOARD_PORT=5665 K6_WEB_DASHBOARD_PERIOD=5s \
    server/scripts/run_replicates.sh || rc=$?
  sleep 3
  kill "$RECORDER" 2>/dev/null || true
  wait "$RECORDER" 2>/dev/null || true
  RECORDER=""
  cat "$OUT/$tag-recorder.log"
  return "$rc"
}

# verify <tag> <seed>: is it the main study's system, and is the recording whole?
verify() {
  python3 - "$OUT" "$MAIN" "$1" "$2" <<'PY'
import json, sys
out, main, tag, seed = sys.argv[1:]
locked = lambda d: json.load(open(f"{d}/campaign.json"))["locked"]
mine, study = locked(f"{out}/{tag}"), locked(main)
bad = []
for key in ("measured_system_sha256", "routing_table_sha256", "samm_buffer_mode", "cpuset_cpus", "k6_taskset",
            "mem_limit", "max_rps", "hold_scale", "process_hold_ms"):
    same = mine.get(key) == study.get(key)
    print(f"  {'same' if same else 'DIFF'} {key}: {mine.get(key)}")
    if not same:
        bad.append(key)
for cond, mode in (("jemalloc", "baseline"), ("samm", "samm")):
    run = json.load(open(f"{out}/{tag}/r01-{cond}.json"))
    ref = json.load(open(f"{main}/r01-{cond}.json"))
    same = run["image_layers_sha256"] == ref["image_layers_sha256"]
    print(f"  {'same' if same else 'DIFF'} {cond} image layers: {run['image_layers_sha256'][:16]} (study {ref['image_layers_sha256'][:16]})")
    if not same:
        bad.append(f"{cond} image")
    if str(run["schedule_seed"]) != seed:
        bad.append(f"{cond} seed {run['schedule_seed']}")
    rows = [json.loads(line) for line in open(f"{out}/recordings/{tag}-{mode}.jsonl")]
    m = [r["data"] for r in rows if r["event"] == "metrics"]
    for field in ("rps", "rss_mb", "cpu_pct", "alloc_p95_roll"):
        if not any(x.get(field) for x in m):
            bad.append(f"{mode}: no {field}")
    print(f"  {cond}: {len(m)} samples, oom {run['oom_kills']}, failed {100 * run['failed_rate']:.2f} %, "
          f"peak {run['peak_rss_mb']} MiB, p99 {run['processing_p99_ms']} ms, {run['throughput_rps']} req/s sent")
if bad:
    sys.exit("REFUSED: " + "; ".join(bad))
print(f"  {tag}: verified")
PY
}

record smoke 20261114 3 0
verify smoke 20261114 || { echo "Smoke test did not match the study; no scene was recorded."; exit 1; }

record r35 20250946 10 1
verify r35 20250946
record r62 20250973 10 1
verify r62 20250973
echo "Both scenes recorded."
