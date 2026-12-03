#!/usr/bin/env python3
"""
Builds the run browser: one self-contained HTML page (no network needed) for
looking up any run of the study, with both allocators' memory over time and
the run's measured results.

  python3 demo/build-run-browser.py [vm-results] [out.html]

Defaults: vm-results/ and defense-deck/run-browser.html. Reads only the files
the harness wrote for each run (rNN-<cond>.json, -poll.tsv, -allocator.json)
and each campaign's stats/ (tests.csv, survival.csv). Nothing is recomputed
except CPU per request (CPU used over the run window / requests) and SAMM's
allocation shares, which use the same formulas as the dashboard.

The poll file is the harness's host-side poller: memory.current and
memory.peak every 5 s. Throughput, latency and CPU were not sampled over time
in the study runs, so the page shows them only as end-of-run values.
"""
import csv
import glob
import json
import os
import sys

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(R, 'vm-results')
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(R, 'defense-deck', 'run-browser.html')

# (folder, group, label, short note). Order is the order in the picker.
CAMPAIGNS = [
    ('main-study', 'Main study', 'Main study: 1 GiB, 1,000 req/s peak (k = 2.0)',
     'The principal comparison. n = 100 per condition, one seed per replicate shared by both.'),
    ('main-study-gc', 'Control', 'GC control: 1 GiB, main study load, GC observer on',
     'Three replicates with the garbage-collection observer on. The observer perturbs the run: not used for performance.'),
    ('replicates-k2.0-d01-d07', 'Supplementary', 'Traffic drift, week 1 (trained on): 1 GiB',
     'Routing table trained on days 1-7 of the trace; this campaign replays days 1-7.'),
    ('replicates-k2.0-d08-d14', 'Supplementary', 'Traffic drift, week 2 (not seen): 1 GiB',
     'Same frozen table as week 1; this campaign replays days 8-14, which the model never saw.'),
    ('replicates-k2.0-mem2048m', 'Supplementary', 'Memory limit: 2 GiB, 1,000 req/s peak (main study load)',
     'Main study load in a 2 GiB container; table and beta re-derived for 2 GiB.'),
    ('replicates-k2.0-r1500-mem2048m', 'Supplementary', 'Higher load: 2 GiB, 1,500 req/s peak (post hoc)',
     "Main study requests and hold times at a higher peak rate. Added after earlier results were known."),
    ('replicates-k2.0-r2000-mem4096m', 'Supplementary', 'Higher load: 4 GiB, 2,000 req/s peak (post hoc)',
     "Main study requests and hold times at a higher peak rate. Added after earlier results were known."),
    ('replicates-k2.5-mem2048m', 'Supplementary', 'Supplementary: 2 GiB, k = 2.5 (post hoc, superseded)',
     'Shorter hold times (k scheme). Superseded by the 1,500 and 2,000 req/s runs; timing-suspect runs excluded.'),
]
CONDS = ('jemalloc', 'samm')
MIB = 1048576


def dead(r):
    return bool(r.get('oom_kills')) or r.get('died_after_s') is not None or (r.get('failed_rate') or 0) > 0.05


def read_poll(path):
    rows = []
    if not os.path.exists(path):
        return rows, None
    for line in open(path):
        p = line.split('\t')
        if len(p) >= 3 and p[0].strip():
            rows.append((int(p[0]), int(p[1]), int(p[2]), int(p[3]) if len(p) > 3 and p[3].strip() else 0))
    if not rows:
        return [], None
    t0 = rows[0][0]
    pts = [[t - t0, round(cur / MIB, 1)] for t, _, cur, _ in rows]
    peak = round(max(pk for _, pk, _, _ in rows) / MIB, 1)
    return pts, peak


def run_entry(folder, rep, cond):
    base = os.path.join(SRC, folder, f'{rep}-{cond}')
    if not os.path.exists(base + '.json'):
        return None
    r = json.load(open(base + '.json'))
    killed = dead(r)
    suspect = bool(r.get('timing_suspect'))
    poll, poll_peak = read_poll(base + '-poll.tsv')
    cpu = r.get('cpu_utilisation_pct') or 0
    req = r.get('requests') or 0
    e = {
        'seed': r.get('schedule_seed'),
        'started': r.get('started_at'),
        'order': r.get('order_position'),
        'killed': killed,
        'oom': bool(r.get('oom_kills')),
        'died_after_s': r.get('died_after_s'),
        'suspect': suspect,
        'included': not killed and not suspect,
        'limit': r.get('mem_limit_mb'),
        'peak': r.get('peak_rss_mb'),
        'p99': r.get('processing_p99_ms'),
        'p95': r.get('processing_p95_ms'),
        'thr': r.get('throughput_rps'),
        'requests': req,
        'dropped': r.get('dropped_iterations'),
        'failed_pct': round(100 * (r.get('failed_rate') or 0), 2),
        'cpu_per_req': round(cpu / 100 * r['window_secs'] / req * 1000, 3) if cpu and req else None,
        'faults_per_req': r.get('page_faults_per_request') or None,
        'e2e_p99': r.get('latency_p99_ms'),
        'poll': poll,
        'poll_peak': poll_peak,
    }
    if cond == 'samm' and os.path.exists(base + '-allocator.json'):
        a = json.load(open(base + '-allocator.json'))
        allocs = a.get('regionReclaimed', 0) + a.get('unmanaged', 0) + a.get('capacityFallbacks', 0)
        e['alloc'] = {
            'allocs': allocs,
            'served_pct': round(100 * (allocs - a.get('capacityFallbacks', 0)) / allocs, 3) if allocs else None,
            'fallbacks': a.get('capacityFallbacks'),
            'budget_refusals': a.get('budgetRefusals'),
            'detach_failures': a.get('detachFailures'),
            'committed_mib': round(a.get('committedBytes', 0) / MIB, 1),
            'ceiling_mib': round(a.get('ceilingBytes', 0) / MIB, 1),
        }
    return e


def stats_for(folder):
    d = os.path.join(SRC, folder, 'stats')
    out = {}
    if os.path.exists(os.path.join(d, 'tests.csv')):
        out['tests'] = [{
            'metric': t['metric'], 'test': t['test'], 'p': float(t['p']), 'reject': t['reject_h0'] == 'True',
            'rel': round(float(t['relative_pct']), 1), 'n': [int(t['n_baseline']), int(t['n_treatment'])],
            'es_name': t['effect_size_name'], 'es': round(float(t['effect_size']), 2),
        } for t in csv.DictReader(open(os.path.join(d, 'tests.csv')))]
    if os.path.exists(os.path.join(d, 'survival.csv')):
        out['survival'] = {s['condition']: {'attempted': int(s['attempted']), 'completed': int(s['completed']),
                                            'killed': int(s['killed']), 'full_window_rps': round(float(s['full_window_rps']), 1)}
                           for s in csv.DictReader(open(os.path.join(d, 'survival.csv')))}
    return out


def main():
    data = []
    for folder, group, label, note in CAMPAIGNS:
        path = os.path.join(SRC, folder)
        if not os.path.isdir(path):
            print(f'skip {folder}: not found')
            continue
        reps = sorted({os.path.basename(f).split('-')[0] for f in glob.glob(os.path.join(path, 'r*-*.json'))
                       if os.path.basename(f).split('-')[0][1:].isdigit()}, key=lambda s: int(s[1:]))
        runs = {}
        for rep in reps:
            pair = {c: run_entry(folder, rep, c) for c in CONDS}
            if any(pair.values()):
                runs[rep] = pair
        camp = json.load(open(os.path.join(path, 'campaign.json'))).get('locked', {}) if os.path.exists(os.path.join(path, 'campaign.json')) else {}
        data.append({'id': folder, 'group': group, 'label': label, 'note': note, 'runs': runs, 'stats': stats_for(folder),
                     'settings': {k: camp.get(k) for k in ('k', 'max_rps', 'mem_limit', 'traffic_batch', 'hold_scale')}})
        print(f'{folder}: {len(runs)} replicates')
    html = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'run-browser.template.html')).read()
    payload = json.dumps(data, separators=(',', ':')).replace('</', '<\\/')
    html = html.replace('/*__DATA__*/null', payload)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    open(OUT, 'w').write(html)
    print(f'-> {OUT} ({os.path.getsize(OUT) / 1024:.0f} KiB)')


if __name__ == '__main__':
    main()
