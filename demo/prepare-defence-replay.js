#!/usr/bin/env node
'use strict';
/**
 * Turns the VM recordings (demo/record-run.js, 2026-11-22) into replay files
 * for the dashboard, one folder per scene:
 *
 *   node demo/prepare-defence-replay.js vm-results/demo-20261122 demo/recordings/defence
 *
 * Per run it
 *   - drops k6's start-up (about 230 s in which no request was sent and the
 *     server sat idle), keeping 3 s before the first request;
 *   - appends the run's 'final' event, built from the harness's own result
 *     file for that run, so the run-complete dialog shows the measured values;
 *   - names the file as the dashboard expects, so each folder's two files are
 *     each other's reference line (same seed, other allocator);
 *   - for SAMM, appends its end-of-run allocator counters (the harness's
 *     r01-samm-allocator.json), shown by the dashboard when the replay ends.
 * Nothing else is changed.
 */
const fs = require('fs');
const path = require('path');

const SCENES = { r35: 20250946, r62: 20250973 };
const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('usage: prepare-defence-replay.js <vm demo folder> <output folder>'); process.exit(2); }

for (const [tag, seed] of Object.entries(SCENES)) {
  for (const [cond, mode] of [['jemalloc', 'baseline'], ['samm', 'samm']]) {
    const rows = fs.readFileSync(path.join(src, 'recordings', `${tag}-${mode}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
    const result = JSON.parse(fs.readFileSync(path.join(src, tag, `r01-${cond}.json`), 'utf8'));
    if (result.schedule_seed !== seed) throw new Error(`${tag}: seed ${result.schedule_seed}, expected ${seed}`);
    const first = rows.find((r) => r.event === 'metrics' && r.data.requests);
    const from = first.data.tm - 3000;
    const kept = rows.filter((r) => r.event !== 'metrics' || r.data.tm >= from);

    const served = Math.round(result.requests * (1 - result.failed_rate));
    const sentAndDropped = result.requests + result.dropped_iterations;
    const finishedAt = kept.filter((r) => r.event === 'end').map((r) => r.data.finished_at)[0] || result.started_at;
    const name = `VM-${tag}-${mode}-k2.0-s${seed}-${finishedAt.replace(/[:.]/g, '-')}.jsonl`;
    kept.push({ event: 'final', data: {
      mode, label: `VM ${tag}`, source: 'harness result file, recorded on samm-bench 2026-11-22',
      requests: served, throughput_rps: result.throughput_rps * (1 - result.failed_rate),
      dropped: result.dropped_iterations, dropped_pct: (100 * result.dropped_iterations) / sentAndDropped,
      failed_pct: 100 * result.failed_rate,
      e2e_p95: result.latency_p95_ms, e2e_p99: result.latency_p99_ms,
      alloc_p95: result.processing_p95_ms, alloc_p99: result.processing_p99_ms,
      peak_rss_mb: result.peak_rss_mb, oom_kills: result.oom_kills, container_survived: !result.oom_kills,
      avg_cpu_pct: null, avg_mem_util_pct: null, limit_mb: result.mem_limit_mb,
      run: { id: `${mode}-k2.0-s${seed}`, mode, k: '2.0', seed, minutes: 10, warmup: false },
      finished_at: finishedAt, recording: name,
    } });
    // SAMM's own counters were not polled during the run (each poll is a request
    // the server must answer). The harness reads them once, at the end; the
    // dashboard shows them, labelled, when the replay ends.
    const counters = path.join(src, tag, `r01-${cond}-allocator.json`);
    if (mode === 'samm' && fs.existsSync(counters)) {
      kept.push({ event: 'allocator', data: { ...JSON.parse(fs.readFileSync(counters, 'utf8')), at_end_of_run: true } });
    }
    fs.mkdirSync(path.join(dst, tag), { recursive: true });
    fs.writeFileSync(path.join(dst, tag, name), kept.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const cut = rows.filter((r) => r.event === 'metrics').length - kept.filter((r) => r.event === 'metrics').length;
    console.log(`${tag} ${mode}: ${name}  (${cut} start-up samples dropped; served ${served}, failed ${(100 * result.failed_rate).toFixed(2)} %, oom ${result.oom_kills})`);
  }
}
