# SAMM: Stratified Autonomous Memory Management

**A profile-guided arena allocator for Node.js Buffers in memory-constrained
microservices.** SAMM learns, offline, which allocation sites produce Buffers
that die with their HTTP request, compiles that knowledge into a static routing
table, and serves those Buffers from Zig arenas that are reclaimed when the
request ends. No model runs at allocation time: routing is a table lookup.

<p align="center">
  <img src="docs/figures/08-main-survival.png" alt="Main study: the baseline completed 84 of 100 runs, 16 were out-of-memory killed; SAMM completed 100 of 100" width="760">
  <br>
  <sub>Main study, 1 GiB container, 100 ten-minute runs per condition on the same request streams.</sub>
</p>

In the main study (1 GiB container, Azure-trace-modelled traffic at 1,000 req/s
peak), the baseline, **V8 on jemalloc**, was killed by the kernel for running
out of memory in **16 of 100 runs**. SAMM completed **all 100**, with **84%
lower P99 processing time** and **21% less CPU per request**, at a cost of
**5.6% more peak memory**.

## Highlights

- **Survival under a memory limit.** 100/100 completed runs against 84/100.
  SAMM completed every run in every experiment; the baseline's failures all
  occurred in the 1 GiB container.
- **Tail latency.** P99 processing time 29.6 ms against 184.6 ms (−84.0%,
  Mann-Whitney U = 22.0, p < .001, r = −0.99). Lower in every experiment, by
  54% to 90%.
- **Where the gain comes from.** 22–43× fewer page faults per request and
  21–37% less CPU per request in every experiment. GC pause time explains
  about a third of the CPU saving.
- **Correct routing, checked against ground truth.** A reachability oracle
  (weak references plus a forced full GC every 10 ms) found **0%** of escaping
  Buffers routed to an arena, on the training seed and on a held-out seed.
- **Controlled measurement.** 200 main-study runs (about 48 machine-hours) on a
  dedicated cloud VM, pinned cores, host health probes, paired seeds,
  alternating order, and decision rules committed to git before the data.
- **An honest cost.** SAMM keeps its arena pages resident, so it uses more
  memory at normal load (+5.6% in the main study). Under heavier load the
  picture reverses: SAMM does 32–43% more work per GiB of peak memory.

## Research questions

1. How do SAMM and the baseline perform under the same near-saturation
   workload, in peak container memory, P99 processing time, and mean sustained
   throughput?
2. Are the differences statistically significant?

For each metric, H₀: the two conditions do not differ (two-sided).

## How SAMM works

```text
 profile          offline ML refinery                    compile           run time
┌─────────┐   ┌──────────────────────────────────┐   ┌──────────────┐   ┌──────────────────────┐
│ shadow  │──▶│ L1  escape detection   (k-means) │──▶│ routing table │──▶│ Zig allocator (N-API) │
│ profiler│   │ L2  bump or slab   (min. waste)  │   │ model_weights │   │ one mmap, arenas,     │
│ (N-API  │   │ L3  arena quotas   (p90 demand,  │   │ .zig          │   │ reclaimed at request  │
│ finali- │   │     global ceiling, beta)        │   └──────────────┘   │ end; O(1) lookup      │
│ zers)   │   └──────────────────────────────────┘                      └──────────────────────┘
└─────────┘
```

1. **Profile.** A native shadow profiler records every Buffer allocation: its
   call site (hashed), size, and when it was created and finalized, relative to
   its request.
2. **Refine (offline).**
   - **Layer 1, escape detection:** k-means (K = 2) on how long each site's
     Buffers outlive their request. The escaping cluster stays on Node's
     normal heap ("System"); the rest go to arenas.
   - **Layer 2, structure choice:** bump or slab arena per site, whichever has
     less predicted waste.
   - **Layer 3, spatial quotas:** each arena's floor is the 90th percentile of
     its concurrent demand, under one global ceiling scaled by β so the whole
     pool fits inside the container.
3. **Compile.** The decisions become constants in a Zig source file
   (`zig-allocator/src/routing-table/model_weights.zig`), compiled into the
   allocator. Each measured run records the table's hash.
4. **Run.** The Zig allocator reserves one memory region at start-up, serves
   managed Buffers from the arenas, and reclaims them when their request ends.
   Allocations that do not fit fall back to the system allocator.

<p align="center">
  <img src="docs/figures/02-workload-profile.png" alt="Workload profile: share of bytes per call site, and median time from request end to finalization; aggregate outlives its request by 1,323 ms, the others by 17 to 42 ms" width="900">
  <br>
  <sub>The profile the model learns from: 10,048,872 allocations across 6 call sites. One site (aggregate) outlives its request by over a second.</sub>
</p>

For this workload the refinery sent `aggregate` to the System heap and the
other five sites to arenas (4 bump, 1 slab), with a pool ceiling of
702.9 MiB (β = 0.843).

## Methodology

<p align="center">
  <img src="docs/figures/01-procedure-overview.png" alt="Three stages: model validation (profile, refinery, oracle), internal validation (calibration, saturation, latency sweep), realistic workload (main study, GC control, traffic drift, higher load)" width="900">
</p>

| | |
|:--|:--|
| Machine | Google Cloud `t2d-standard-4` (4 AMD EPYC cores, no SMT), Ubuntu 24.04 |
| Isolation | OS on core 0, server on core 1, load generator (k6) on cores 2 and 3 |
| Container | 1 GiB memory, swap off, 1 vCPU (2 GiB and 4 GiB in supplementary runs) |
| Software | Node.js 22, Zig 0.15.2, k6 0.55.0, jemalloc 5.3.0 under **both** conditions |
| Conditions | **Baseline:** V8 Buffer allocation on jemalloc. **SAMM:** the same server and image base, with eligible Buffers routed through SAMM |
| Workload | Six endpoints, each one allocation pattern; arrival rate from a Markov chain fitted to the Azure Functions 2019 trace; payload sizes from its memory distribution; every random draw seeded |
| Load factor k | Arrival rate × k, deliberate hold times ÷ k. Main study: k = 2.0 (1,000 req/s peak) |
| Integrity | Host health probe before every batch and every 10 replicates; campaign lock on the measured code and table; profiler and GC observer off in measured runs |

**Stages.**

1. **Model validation.** The reachability oracle grades each routing decision
   *good*, *bad* (an escaping Buffer in an arena) or *neutral*, adapted from
   Blackburn et al.'s pretenuring evaluation, weighted by objects, bytes and
   byte-seconds.
2. **Microbenchmark.** The profiled allocation sequences replayed through every
   layer of the stack, to isolate the cost of one allocation.
3. **Internal validation.** Throughput and latency measured separately: a
   closed loop at fixed user counts (capacity), and an open loop at fixed rates
   (latency). These tests use k = 2.5 hold times, because with the main study's
   holds 400 users cannot saturate SAMM inside 1 GiB.
4. **Main study.** n = 100 ten-minute replicates per condition, one seed per
   replicate shared by both conditions, order alternated. The load point was
   chosen by a rule fixed in advance: the lowest k whose peak covers both
   capacities (k = 2.5), stepped down to k = 2.0 because the baseline completed
   0 of 3 pilots at k = 2.5.
5. **Supplementary.** A GC control (observer on), a 2 GiB container, a
   traffic-drift test (trained on week 1 of the trace, tested on weeks 1 and
   2), and two higher-load runs (2 GiB at 1,500 req/s and 4 GiB at
   2,000 req/s, added post hoc).

**Statistics.** Shapiro-Wilk and Levene, then an independent-samples t-test
when both hold, otherwise Mann-Whitney U; Bonferroni α = 0.05 / 3 = 0.0167.
Runs terminated by an out-of-memory kill are excluded from the tests and
reported as survival; if more than 10% of a condition's runs are terminated,
survival is the principal result. These rules were committed on 2026-11-13,
before the main study began. Full methodology:
[docs/testing-methodology.md](docs/testing-methodology.md).

## Results

### 1. Routing decisions were correct

![Routing decisions against observed reachability on the held-out seed: good 99.89% of objects, neutral (correct) 0.11%; by byte-seconds good 65%, neutral 35%](docs/figures/03-oracle-matrix.png)

No Buffer that outlived its request was routed to an arena (**Bad = 0%**)
under any weighting, on either seed, and no request-scoped Buffer was left to
the System heap. All six sites were classified the same way on both seeds, and
the result held for allowances of 0–1,000 ms and collection intervals of
22 ms–1.1 s. The escaping site's Buffers are rare (0.11% of objects) but large
and long-lived, which is why they account for 35% of byte-seconds.

### 2. Cost of one allocation

![Microbenchmark: SAMM through Node-API 2,054 ns vs V8 allocUnsafe on jemalloc 6,849 ns; with page writes 2,633 vs 11,468 ns](docs/figures/04-microbenchmark.png)

SAMM's full path took 2,054 ns per allocation against 6,849 ns for V8's
`allocUnsafe` on jemalloc (3.3×), and 2,633 against 11,468 ns when every page
is written (4.4×). SAMM's engine alone takes 15.9 ns: most of its cost is
turning memory into a Node.js Buffer (+2,008 ns, of which 1,419 ns is GC
pause time). On the small 4 KiB `cache` site SAMM was slower (1,530 vs
820 ns): for small objects the bridge costs more than it saves.

### 3. Capacity and latency (internal validation)

![Calibration: closed-loop throughput as users increase; jemalloc plateaus at about 877 req/s from 300 users, SAMM reaches 1,163 req/s at 400 users and is OOM-killed at 500](docs/figures/05-calibration.png)

![Saturation at 400 users: throughput 881 vs 1,185 req/s, CPU per request 1.13 vs 0.84 ms, page faults per request 81.4 vs 4.8](docs/figures/06-saturation.png)

At saturation SAMM served **34.5% more requests per second** (881 → 1,185;
the reverse-order repeat was within 1%). jemalloc faulted in 81 fresh pages
per request; SAMM, reusing its arena pages, fewer than 5.

![Processing-time P99 at the same offered rates: SAMM lowest at every rate; jemalloc OOM-killed at 830 req/s](docs/figures/07-latency-sweep.png)

At the same offered rates SAMM had the lowest P99 at every step (20.4 vs
55.6 ms at 640 req/s). At 830 req/s jemalloc was OOM-killed while SAMM
answered at 32.1 ms. But at 80% of its *own* capacity (930 req/s) SAMM was
also OOM-killed: in an open loop, waiting requests keep their Buffers, and
inside 1 GiB memory, not CPU, is what limits SAMM.

### 4. Main study

**Survival is the principal result**: 16 of 100 baseline runs were
OOM-killed, none of SAMM's (supplementary Fisher's exact test, p < .001).
Counting every run over the full ten minutes, throughput was 756.4 req/s for
the baseline and 792.6 for SAMM.

| Metric (completed runs) | Baseline (n = 84) | SAMM (n = 100) | Change | Test | p | Effect size r |
|:--|--:|--:|--:|:--|:--|--:|
| Peak memory, MiB | 843.6 ± 53.8 | 890.7 ± 36.8 | **+5.6%** | Mann-Whitney U = 6,870.5 | < .001 | +0.64 |
| P99 processing time, ms | 184.6 ± 91.3 | 29.6 ± 14.0 | **−84.0%** | Mann-Whitney U = 22.0 | < .001 | −0.99 |
| Throughput, req/s | 768.7 ± 15.0 | 784.0 ± 32.7 | **+2.0%** | Mann-Whitney U = 5,415.0 | < .001 | +0.29 |

<sub>Mean ± SD. Normality and equal variances were rejected for every metric, so Mann-Whitney U was used throughout; all three H₀ rejected at α = 0.0167. A positive r means SAMM's values were higher.</sub>

![Every completed run as a point: medians 836.4 vs 879.0 MiB, 152.1 vs 25.4 ms, 769.1 vs 781.2 req/s](docs/figures/08b-main-distributions.png)

Two cautions. The baseline's completed runs are its lighter seeds, so its
averages look better than they were. And the throughput gain is small because
at this load both allocators serve nearly everything they are offered: on the
84 seeds both completed, the difference is about 0.7%.

![One seed (r62), both allocators: SAMM starts higher and stays flat; the baseline climbs with the traffic until it is OOM-killed](docs/figures/09-memory-timeline-r62.png)

One seed, both allocators, the same requests: SAMM holds its pool from the
start but stays flat; the baseline climbs as requests queue, each holding its
Buffers, until the kernel kills it.

### 5. Where the savings come from

![CPU time per request in every experiment: 21 to 37% lower with SAMM](docs/figures/10-cpu-per-request.png)

![Page faults per request in every experiment: 82 to 97 for the baseline, 2 to 4 for SAMM](docs/figures/11-page-faults.png)

![GC control: major collections 19,682 vs 16,848 per run; GC time 243.8 vs 203.4 s](docs/figures/16-gc-pass.png)

SAMM trades resident memory for less work per request:

| Main study, per run | Baseline | SAMM | Change |
|:--|--:|--:|--:|
| Peak memory, % of the 1,024 MiB limit | 82.4% | 87.0% | +4.6 points |
| GC events¹ | 73,127 | 61,749 | −15.6% |
| GC pause time¹, s | 243.8 | 203.4 | −16.6% |
| Page faults per request | 82.5 | 3.4 | 24× fewer |
| CPU per request, ms | 1.229 | 0.976 | −20.6% |
| CPU time, s | 572.6 | 463.9 | −19.0% |
| Throughput, req/s | 768.7 | 784.0 | +2.0% |

<sub>¹ GC control (observer on), replicate r02, the one pair both conditions completed: indicative only. GC events count each major collection twice (its incremental-marking event and its final event); distinct collections were 53,445 vs 44,901, also −16%. Other rows: the main study's completed runs.</sub>

jemalloc returns freed pages to the operating system and faults in fresh ones
for the next request; SAMM keeps its pages and reuses them. Fewer faults and
fewer collections mean less CPU per request, which raises the throughput
ceiling. They also mean fewer stalls, so fewer requests get stuck behind a
fault or a pause, which is what lowers the tail at this load (neither system
was CPU-bound at 1,000 req/s). GC pause time is about 37% of the CPU
difference (an estimate: GC from r02, CPU from the main study); the rest is
cheaper allocation and fewer faults.

### 6. Supplementary experiments

| Experiment | Container | Peak load | Completed (base / SAMM) | Peak memory | P99 | Throughput |
|:--|:--|:--|:--|--:|--:|--:|
| **Main study** | 1 GiB | 1,000 req/s | 84 / 100 of 100 | +5.6% | −84.0% | +2.0% |
| Week 1 (trained on) | 1 GiB | 1,000 req/s | 11 / 15 of 15 | +6.1%ⁿ | −83.9% | +4.5%ⁿ |
| Week 2 (not seen) | 1 GiB | 1,000 req/s | 10 / 15 of 15 | +8.5% | −83.3% | +4.3%ⁿ |
| Memory limit | 2 GiB | 1,000 req/s | 15 / 15 of 15 | +9.4% | −90.3% | +2.4%ⁿ |
| Higher load *(post hoc)* | 2 GiB | 1,500 req/s | 15 / 15 of 15 | −6.9% | −70.5% | +31.7% |
| Higher load *(post hoc)* | 4 GiB | 2,000 req/s | 15 / 15 of 15 | +8.0% | −54.1% | +42.7% |
| k = 2.5 *(post hoc, superseded)* | 2 GiB | 1,250 req/s | 15 / 15 of 15 | −19.7% | −85.1% | +28.2% |

<sub>SAMM's change against the baseline, completed runs. ⁿ not detected at α = 0.0167 with n = 15 (not evidence of no effect). The k = 2.5 run had 10 timing-suspect runs excluded by the rule fixed in advance; including them changes no decision.</sub>

![SAMM's change against the baseline for peak memory, P99 and throughput in each experiment](docs/figures/12-relative-change.png)

![Runs that completed the 10-minute workload in each experiment](docs/figures/13-survival-all.png)

<sub>The charts in this section and in section 5 show the main study, both weeks and the two higher-load runs; the table above has every experiment.</sub>

**Traffic drift.** With the table trained on week 1 only, week 2 was no worse
for SAMM: it completed every run, the baseline 10 of 15, and P99 was 83% lower.
The two weeks differ only mildly (burst share 10.1% vs 7.1%), so this shows the
table carries over to a similar week, not to arbitrary traffic.

![Week 1 vs week 2: runs completed, P99 and peak memory](docs/figures/14-two-weeks.png)

**Higher load.** With more memory and a higher peak, the throughput difference
appears: the baseline was overloaded most of the time, and SAMM served 32% and
43% more requests.

![Higher load: requests offered and served; SAMM served 1,095 and 1,311 req/s against 832 and 919](docs/figures/15-higher-load.png)

**Performance per GiB of memory.** Normalising throughput by peak memory shows
when SAMM's memory pays off:

| Experiment | Throughput per GiB of peak memory, baseline → SAMM |
|:--|:--|
| Main study, 1 GiB | 936 → 902 req/s (−3.7%) |
| 2 GiB, 1,000 req/s | 890 → 820 (−7.9%) |
| 2 GiB, 1,500 req/s | 556 → 793 (**+42.6%**) |
| 4 GiB, 2,000 req/s | 596 → 788 (**+32.3%**) |

## Discussion

**Why SAMM survives.** Memory follows the number of requests in flight, because
each holds its Buffers until it finishes. SAMM finishes requests sooner, so
fewer are in flight at once, and in the main study it never reached the limit.
The baseline's completed runs needed 449 load-generator users on average, its
killed runs 624, SAMM's 410.

**Why throughput barely moves at the main load.** Throughput there is mostly
the traffic: the trace peaks at 1,000 req/s and averages below 800, and both
allocators serve nearly all of it. The capacity tests (+34.5%) and the
higher-load runs (+32%, +43%) show what happens when the baseline cannot keep
up.

**Memory is the trade-off.** At the same number of requests in flight SAMM
holds more memory, because it keeps its arena pages. When the baseline falls
far enough behind, its queue of waiting requests outweighs that, as at 2 GiB
and 1,500 req/s. SAMM suits services where staying up and tail latency matter
more than the last few percent of memory.

**SAMM can run out of memory too.** It was OOM-killed at 500 closed-loop users
and at 80% of its own capacity in the internal validation. Size the container
for the worst burst, not the average: SAMM's mean headroom in the main study
was 133 MiB, but only 43 MiB on the heaviest seed.

## Limitations

- **One machine type and one synthetic workload** of six endpoints, with
  traffic modelled on the Azure trace rather than a production service.
- **The baseline is V8 on jemalloc**, fixed by the methodology so both
  conditions share an allocator. Stock Node.js uses glibc; against glibc,
  SAMM's saturated throughput gain in the internal validation was 2.7%.
- **Layer 1 is fixed at two clusters** and was validated on a workload with
  one clearly escaping site. The routing model was not compared with a
  hand-written table.
- **The load generator** creates 400 users in advance and adds more slowly;
  requests were dropped in the runs that needed more than 400.
- **Post hoc experiments:** the higher-load and k = 2.5 runs were added after
  earlier results were known, and changed the container and the rate together.
  4 GiB at the main study load was not run.
- **The GC evidence** rests on one replicate both conditions completed with
  the observer on.
- **Safety:** a managed Buffer must not be handed to an asynchronous native
  operation (`fs`, `zlib`, `crypto`) that can outlive its request. No route in
  this study does so.

## Future work

- Profile and test a real service's own traffic, and Buffer-heavy libraries
  (uploads, compression, image processing).
- A run-time check that detects sites whose Buffers start escaping and
  **demotes** them to the System heap, so routing mistakes are recoverable.
- Replace k-means with a per-site escape probability and a confidence bound,
  which handles workloads where every or no site escapes and supports the
  run-time check; compare it with a hand-written table.
- Measurement: create all load-generator users in advance, and vary memory and
  load independently.

## Reproducing

The two images (the same ones every measured run used):

```bash
docker build -f docker/baseline-environment/Dockerfile -t samm-baseline:bench .
```

```bash
docker build -f docker/samm-environment/Dockerfile -t samm-enabled:bench .
```

Allocator unit tests:

```bash
cd zig-allocator && zig build test
```

The offline refinery (profile, three layers, table compiler):

```bash
bash ml-refinery/run_ml_refinery.sh
```

The study runs on the cloud VM, one command per campaign
(`infra/vm.sh study pilot | main | gc | extra-mem 2048m | extra-weeks |
extra-rate 2048m 1500 | extra-rate 4096m 2000`), with every setting taken from
`infra/study.env`; the runbook is [docs/vm-test-plan.md](docs/vm-test-plan.md).
Statistics and figures for a campaign's results folder:

```bash
venv/bin/python3 stats-eval/hypothesis-testing/main_study_stats.py <results dir>
```

```bash
venv/bin/python3 stats-eval/hypothesis-testing/main_study_figures.py <results dir>
```

The per-run result files are not stored in this repository.

### Demo

<p align="center">
  <img src="docs/figures/17-demo-baseline-killed.png" alt="Dashboard replay: the baseline's container is OOM-killed" width="49%">
  <img src="docs/figures/17-demo-samm-complete.png" alt="Dashboard replay: SAMM completes the same seed" width="49%">
</p>

A live dashboard shows memory, throughput, latency and SAMM's counters. It can
replay runs recorded on the study VM, or run the system live:

```bash
demo/replay-defence.sh r62
```

```bash
demo/live-on-laptop.sh
```

See [demo/README.md](demo/README.md) for the replays, live runs on the laptop
or the VM, and the run browser (every study run, offline).

## Repository layout

```text
profiler/            native shadow profiler (N-API finalizers, call-site hashing)
preprocessing/       Azure trace cleaning and traffic models; telemetry preparation
ml-refinery/         Layer 1 clustering, Layer 2 policy, Layer 3 quotas, table compiler
zig-allocator/       the allocator: pool, bump and slab arenas, N-API interface, routing table
server/              the benchmark server (shared routes, baseline and SAMM entry points), study scripts
load-generator/      k6 scenarios driven by the Azure-derived traffic model
internal-validation/ calibration, saturation and latency experiments; host health probe
stats-eval/          assumption checks, hypothesis tests, figures, campaign verification
docker/              the two measured images (1 GiB, swap off, jemalloc in both)
infra/               cloud VM creation, provisioning and study commands
demo/                live dashboard, VM recordings and replays, run browser
docs/                methodology, VM runbook, figures
datasets/            Azure trace extracts, telemetry, oracle results
```

## Academic context

Undergraduate thesis, Bachelor of Science in Computer Science, Polytechnic
University of the Philippines, 2026. Title: *SAMM: Stratified Autonomous Memory
Management, a profile-guided arena allocator for deterministic memory
management in 1 GiB-constrained Node.js microservices.* Memory is reported in
binary units throughout (1 GiB = 1,024 MiB).
