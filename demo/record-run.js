#!/usr/bin/env node
'use strict';
/**
 * Passive recorder: watches runs that server/scripts/run_replicates.sh makes
 * and writes one replayable .jsonl per run.
 *
 * It starts and configures nothing, so the run is the study's own (containers,
 * pinning, buffer mode, seed). It reads only
 *
 *   the container's cgroup files on the host    memory, CPU, faults
 *   k6's REST API                               requests, failures, drops, users
 *   k6's web dashboard stream, if it is on      latency per window
 *   docker inspect                              why a container ended
 *
 * and never calls the server under test. So there is no live allocator panel:
 * /samm/stats is a request the server would have to answer, and the study's
 * runs did not poll it.
 *
 *   node demo/record-run.js --out DIR --tag r62        (stop with SIGTERM)
 *   K6_WEB_DASHBOARD=true ... server/scripts/run_replicates.sh
 *
 * A recording starts when k6 is up beside a harness container and ends when k6
 * exits, so the harness's own teardown is never recorded as a death.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { performance } = require('perf_hooks');
const { k6Metric, requestCounters } = require('./k6rest');
const k6dash = require('./k6dash');

const CONTAINERS = { 'rep-jem': 'baseline', 'rep-samm': 'samm' };

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** 'refused' means k6 is gone; null means it did not answer in time (still there). */
function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', (e) => resolve(e.code === 'ECONNREFUSED' ? 'refused' : null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function inspect(name) {
  try {
    const out = execFileSync('docker', ['inspect', '-f',
      '{{.Id}}|{{.State.Status}}|{{.State.OOMKilled}}|{{.State.ExitCode}}|{{.State.FinishedAt}}', name],
    { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [id, status, oom, code, finishedAt] = out.split('|');
    return { id, status, oom: oom === 'true', code: Number(code), finishedAt };
  } catch { return null; }
}

function cgroupOf(id) {
  return [`/sys/fs/cgroup/system.slice/docker-${id}.scope`, `/sys/fs/cgroup/docker/${id}`, `/sys/fs/cgroup/${id}`]
    .find((p) => fs.existsSync(path.join(p, 'memory.current'))) || null;
}

function readNum(dir, file) {
  try {
    const v = Number(fs.readFileSync(path.join(dir, file), 'utf8').trim());
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

function readKeyed(dir, file, key) {
  try {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      const [k, v] = line.split(' ');
      if (k === key) return Number(v);
    }
  } catch { /* gone */ }
  return null;
}

/** One metrics event from raw readings. Pure, so it can be tested. */
function buildSample({ t, tm, name, cg, k6, window, prev }) {
  const dt = prev ? (tm - prev.tm) / 1000 : 0;
  const c = requestCounters(k6);
  const delta = (now, before) =>
    (now === null || now === undefined || before === null || before === undefined || dt <= 0 ? null : Math.max(0, now - before) / dt);
  const mib = (b) => (b === null || b === undefined ? null : +(b / 1048576).toFixed(1));
  const sample = (id, field) => { const m = k6Metric(k6, id); return m ? (m[field] ?? null) : null; };
  const cpu = cg ? delta(cg.cpuUsec, prev && prev.cpuUsec) : null;
  const faults = cg ? delta(cg.faults, prev && prev.faults) : null;
  const ok = c ? delta(c.succeeded, prev && (prev.succeeded ?? 0)) : null;
  const bad = c ? delta(c.failed, prev && (prev.failed ?? 0)) : null;
  const p95 = (id) => { const v = sample(id, 'p(95)'); return v === null ? null : +v.toFixed(2); };
  return {
    data: {
      t, tm: +tm.toFixed(1), container: name, up: Boolean(cg),
      rss_mb: cg ? mib(cg.current) : null, peak_rss_mb: cg ? mib(cg.peak) : null,
      limit_mb: cg ? mib(cg.limit) : null, oom_kills: cg ? cg.oomKills : null,
      throttled_periods: cg ? cg.throttled : null,
      cpu_pct: cpu === null ? null : +(cpu / 10000).toFixed(1),
      faults_per_sec: faults === null ? null : Math.round(faults), faults_total: cg ? cg.faults : null,
      // rps is SUCCESSFUL requests per second, everywhere in a recording
      rps: ok === null ? null : Math.round(ok), failed_per_sec: bad === null ? null : Math.round(bad),
      requests: c ? c.sent : null, succeeded: c ? c.succeeded : null, failed: c ? c.failed : null,
      failed_pct: c ? c.failedPct : null, dropped: sample('dropped_iterations', 'count'),
      vus: sample('vus', 'value'), vus_max: sample('vus_max', 'value'),
      e2e_p95: p95('http_req_duration'), alloc_p95: p95('processing_time'),
      // a dead server's instant refusals are not latency
      e2e_p95_roll: cg && window ? window.e2e_p95 : null, e2e_p99_roll: cg && window ? window.e2e_p99 : null,
      alloc_p95_roll: cg && window ? window.alloc_p95 : null, alloc_p99_roll: cg && window ? window.alloc_p99 : null,
      roll_window_s: cg && window ? window.window_s : null,
      allocator: null,
    },
    prev: {
      tm, cpuUsec: cg ? cg.cpuUsec : null, faults: cg ? cg.faults : null,
      // a poll k6 did not answer must not turn the next one into a spike
      succeeded: c ? c.succeeded : prev && prev.succeeded, failed: c ? c.failed : prev && prev.failed,
    },
  };
}

function main() {
  const out = arg('out', null);
  if (!out) { console.error('usage: record-run.js --out DIR [--tag NAME]'); process.exit(2); }
  const tag = arg('tag', 'run');
  const api = arg('k6', 'http://127.0.0.1:6565');
  const dashPort = Number(arg('k6-dashboard-port', 5665));
  fs.mkdirSync(out, { recursive: true });

  let run = null;

  const emit = (event, data) => fs.writeSync(run.fd, `${JSON.stringify({ event, data })}\n`);

  function begin() {
    for (const [name, mode] of Object.entries(CONTAINERS)) {
      const c = inspect(name);
      if (!c || c.status !== 'running') continue;
      const dir = cgroupOf(c.id);
      if (!dir) continue;
      const file = path.join(out, `${tag}-${mode}.jsonl`);
      // 'wx': a take is never recorded over
      run = { name, mode, dir, fd: fs.openSync(file, 'wx'), prev: null, window: null, windows: 0, dead: false, last: null, refused: 0, file };
      run.dash = k6dash.follow({
        port: dashPort,
        onWindow: (w) => { if (run) { run.window = { ...w, at: performance.now() }; run.windows += 1; } },
      });
      emit('meta', { tag, mode, container: name, container_id: c.id, started_at: new Date().toISOString(),
        rps: 'successful requests per second', source: 'demo/record-run.js' });
      console.log(`[recorder] recording ${name} -> ${file}`);
      return;
    }
  }

  function end(why) {
    emit('end', { why, finished_at: new Date().toISOString(), latency_windows: run.windows });
    run.dash.stop();
    fs.closeSync(run.fd);
    console.log(`[recorder] done ${run.file} (${why}; ${run.windows} latency windows)`);
    run = null;
  }

  async function tick() {
    const k6 = await get(`${api}/v1/metrics`);
    if (!run) {
      if (k6 && k6 !== 'refused') begin();
      if (!run) return;
    }
    if (k6 === 'refused') {
      run.refused += 1;
      if (run.refused >= 2) end('k6 exited');
      return;
    }
    run.refused = 0;

    const current = readNum(run.dir, 'memory.current');
    const cg = current === null ? null : {
      current, peak: readNum(run.dir, 'memory.peak'), limit: readNum(run.dir, 'memory.max'),
      oomKills: readKeyed(run.dir, 'memory.events', 'oom_kill'),
      cpuUsec: readKeyed(run.dir, 'cpu.stat', 'usage_usec'),
      throttled: readKeyed(run.dir, 'cpu.stat', 'nr_throttled'),
      faults: readKeyed(run.dir, 'memory.stat', 'pgfault'),
    };
    const tm = performance.now();
    const window = run.window && tm - run.window.at < 2000 * (run.window.window_s || 10) ? run.window : null;
    const built = buildSample({ t: Date.now(), tm, name: run.name, cg, k6, window, prev: run.prev });
    run.prev = built.prev;
    emit('metrics', built.data);
    if (cg) { run.last = built.data; return; }
    if (run.dead) return;
    const s = inspect(run.name);
    if (!s || s.status === 'running') return;         // Docker has not caught up; ask again next second
    run.dead = true;
    emit('container', {
      event: 'died', t: Date.now(), tm: built.data.tm, oom: s.oom, oom_killed: s.oom, exit_code: s.code,
      sigkill: s.code === 137, uncertain: false, finished_at: s.finishedAt, docker_status: s.status, during_run: true,
      last: run.last && { rss_mb: run.last.rss_mb, peak_rss_mb: run.last.peak_rss_mb, limit_mb: run.last.limit_mb, t: run.last.t },
    });
  }

  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (e) { console.error('[recorder]', e.message); }
    busy = false;
  }, 1000);

  const stop = () => { if (run) end('recorder stopped'); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log('[recorder] waiting for k6');
}

if (require.main === module) main();
module.exports = { buildSample };
