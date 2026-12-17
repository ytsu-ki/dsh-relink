# Benchmarks

## 0.7.0-beta.1 vs 0.6.0-beta.2 (Node 24.22.3, DSH 0.3.0-rc.2)

Comparable workloads were run sequentially on the same machine and compliant Node.js runtime (`v24.22.3`, macOS arm64) against the exact same byte-identical fixed query sets (`bench/fixtures/recall-corpus.mjs` and `bench/fixtures/recall-holdout.mjs`) and synthetic 200 / 2,000 note stores. Each version runs inside its own official SDK test harness (`v0.6.0-beta.2` on DSH `0.2.1-rc.2` SDK; `v0.7.0-beta.1` on DSH `0.3.0-rc.2` SDK), five fresh-process repetitions each, reported as **median (min-max)**. No live model API was called.

### Cold process: first use of an existing store

| Variant | Backend | Notes | load ms | first search ms | first turn ms | warm p50 ms | warm p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| v0.6.0-beta.2 | markdown | 200 | 1.7 (1.6-4.6) | 63.8 (62.4-74) | 13.3 (12.8-14.3) | 3.9 (3.6-3.9) | 5.5 (5.3-6.1) |
| v0.6.0-beta.2 | markdown | 2000 | 1.9 (1.7-2) | 347 (344-358) | 26.9 (24.5-30.9) | 14.6 (14.3-14.8) | 19.7 (19-20.2) |
| v0.6.0-beta.2 | sqlite | 200 | 1.7 (1.6-1.9) | 2.3 (2.1-2.4) | 9.6 (9-10) | 1.4 (1.4-1.5) | 2.4 (2.4-2.6) |
| v0.6.0-beta.2 | sqlite | 2000 | 1.8 (1.6-2) | 2.6 (2.3-16) | 10.5 (10.3-23.9) | 1.5 (1.4-1.8) | 2.6 (2.3-4.2) |
| v0.7.0-beta.1 | markdown | 200 | 1.6 (1.4-1.8) | 62.5 (61.6-70.6) | 12.6 (12.2-13.6) | 4.1 (3.7-4.2) | 5.5 (5.1-6.6) |
| v0.7.0-beta.1 | markdown | 2000 | 1.6 (1.5-1.6) | 344 (341-356) | 26.1 (25.6-35) | 14.1 (13.8-14.2) | 18.6 (17.1-21.5) |
| v0.7.0-beta.1 | sqlite | 200 | 1.5 (1.4-1.7) | 2.1 (2.1-2.5) | 9.6 (9.1-10) | 1.4 (1.4-1.4) | 2.4 (2.3-2.5) |
| v0.7.0-beta.1 | sqlite | 2000 | 1.5 (1.4-1.6) | 2.3 (2.2-2.9) | 9.6 (9.2-11.2) | 1.3 (1.3-1.6) | 2.4 (2.1-3.3) |

### Restart: new process on the same data

| Variant | Backend | Notes | load ms | first search ms | first turn ms |
| --- | --- | --- | --- | --- | --- |
| v0.6.0-beta.2 | markdown | 200 | 1.8 (1.7-2.1) | 15.1 (14.7-15.5) | 14.7 (14.1-15.2) |
| v0.6.0-beta.2 | markdown | 2000 | 1.8 (1.6-1.9) | 32.5 (32.1-35.5) | 29 (27.3-30.4) |
| v0.6.0-beta.2 | sqlite | 200 | 1.8 (1.6-2.2) | 7.4 (7-8.4) | 10.5 (10.1-11) |
| v0.6.0-beta.2 | sqlite | 2000 | 1.8 (1.6-9.2) | 8.9 (7.2-33.6) | 11.6 (9.6-13.4) |
| v0.7.0-beta.1 | markdown | 200 | 1.9 (1.6-7.5) | 17 (16.2-18.4) | 14.4 (13.5-17.1) |
| v0.7.0-beta.1 | markdown | 2000 | 1.6 (1.6-1.8) | 33.2 (32.9-33.8) | 25.7 (25.2-26.6) |
| v0.7.0-beta.1 | sqlite | 200 | 1.7 (1.6-1.8) | 8.7 (8.2-8.8) | 10.2 (9.6-10.7) |
| v0.7.0-beta.1 | sqlite | 2000 | 1.6 (1.6-1.8) | 8.8 (8.7-9) | 10 (9.9-10.3) |

### External changes visible to the next search (ms)

| Variant | Backend | Notes | in-place edit | atomic save | added note | directory replacement (5x, median of medians) | vault restored |
| --- | --- | --- | --- | --- | --- | --- | --- |
| v0.6.0-beta.2 | markdown | 200 | 109 (108-109) | 113 (109-114) | 115 (112-118) | 115 (109-117) | 4.7 (2-5) |
| v0.6.0-beta.2 | markdown | 2000 | 120 (118-121) | 128 (125-129) | 130 (130-134) | 115 (111-116) | 4.2 (2.7-4.5) |
| v0.7.0-beta.1 | markdown | 200 | 108 (107-135) | 108 (107-112) | 109 (107-114) | 113 (108-125) | 3.7 (2.5-7.5) |
| v0.7.0-beta.1 | markdown | 2000 | 118 (117-119) | 127 (125-131) | 131 (125-134) | 115 (112-118) | 4.8 (4-5.1) |

### Resources

| Variant | Backend | Notes | RSS MiB | heap MiB | child RSS MiB | idle CPU ms / 5 s | child idle CPU s | active handles while idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v0.6.0-beta.2 | markdown | 200 | 112 (110-115) | 23 (20.6-23.5) | 0 (0-0) | 4.2 (3.6-4.8) | 0 (0-0) | 1 (1-1) |
| v0.6.0-beta.2 | markdown | 2000 | 256 (245-275) | 62.8 (51.4-84.3) | 0 (0-0) | 4.6 (4.2-5.2) | 0 (0-0) | 1 (1-1) |
| v0.6.0-beta.2 | sqlite | 200 | 91.4 (91-91.7) | 15.7 (15.7-15.7) | 0 (0-0) | 4.5 (4.4-5.2) | 0 (0-0) | 1 (1-1) |
| v0.6.0-beta.2 | sqlite | 2000 | 95.2 (61.8-95.7) | 24.2 (18.2-24.5) | 0 (0-0) | 4 (2.6-10) | 0 (0-0) | 1 (1-1) |
| v0.7.0-beta.1 | markdown | 200 | 117 (106-117) | 24.3 (24.3-24.3) | 0 (0-0) | 3 (2.1-4.1) | 0 (0-0) | 1 (1-1) |
| v0.7.0-beta.1 | markdown | 2000 | 256 (245-264) | 32.7 (26.5-75.3) | 0 (0-0) | 4.4 (4.2-6.3) | 0 (0-0) | 1 (1-1) |
| v0.7.0-beta.1 | sqlite | 200 | 90.5 (90.3-90.6) | 22.2 (22.1-22.4) | 0 (0-0) | 4.8 (4.5-5.3) | 0 (0-0) | 1 (1-1) |
| v0.7.0-beta.1 | sqlite | 2000 | 116 (109-116) | 30.4 (23.9-31) | 0 (0-0) | 5.1 (4.3-6.8) | 0 (0-0) | 1 (1-1) |

Both versions report `{"records":0,"status":"unavailable"}` when the vault is moved away during a session.

### Recall quality on the fixed labelled corpus

| Variant | Backend | Query set | Relevant queries | Hit rate | Precision | No-hit queries | False-positive rate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| v0.6.0-beta.2 | markdown | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| v0.6.0-beta.2 | markdown | holdout | 30 | 1 | 0.969 | 15 | 0 |
| v0.6.0-beta.2 | sqlite | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| v0.6.0-beta.2 | sqlite | holdout | 30 | 1 | 0.969 | 15 | 0 |
| v0.7.0-beta.1 | markdown | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| v0.7.0-beta.1 | markdown | holdout | 30 | 1 | 0.969 | 15 | 0 |
| v0.7.0-beta.1 | sqlite | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| v0.7.0-beta.1 | sqlite | holdout | 30 | 1 | 0.969 | 15 | 0 |

### Real desktop runtime: headless cold starts (DeepSeek Harness 0.3.0-rc.2)

`test/host/desktop-acceptance.mjs` boots the installed DeepSeek Harness `0.3.0-rc.2` runtime (Electron `44.11.5`, Node `24.22.3`, macOS arm64) with an isolated `HOME` and `DSH_HOME`, installs the **frozen candidate `.tgz`** with `dsh plugin add`, disables telemetry and runs headless tasks against a local fake model (five cold processes per variant). Every check field is strictly asserted (any failure forces exit code 1), and the script writes raw JSON receipts containing the exact `package_sha256` alongside the release bundle.

To avoid divergence between in-package documentation and post-freeze acceptance runs, exact per-candidate cold-start latencies and raw check receipts are recorded in the frozen candidate's companion evidence bundle (`.local/releases/0.7.0-beta.4/evidence/host-baseline-control.json`, `host-acceptance-sqlite.json` and `host-acceptance-markdown.json`), bound directly to `SHA256SUMS`.

---

## Historical baseline: 0.6.0-beta.1 vs 0.5.3-beta.3 (DSH 0.2.1-rc.2/rc.3)

Comparable workloads were run against the 0.5.3-beta.3 baseline and 0.6.0-beta.1 through the public plugin interface only (tools and automatic recall in the official agent-loop test harness), so the same code measures both. Each phase runs in a fresh Node process with a temporary `HOME`; each configuration was repeated five times. Values are **median (min-max) across the five runs**. No live model was used, so these numbers say nothing about model speed or token usage; they measure the plugin's own work.

- Machine: Apple M1, 8 cores, 8 GiB, macOS 27.0.1, Node.js 26.11.1. A developer laptop with ordinary background activity, not an isolated benchmark host.
- Code: baseline tag `baseline-0.5.3-beta.3`; 0.6 code at commit `b23116e` (the later commit `b37b8b6` changes only cancellation sharing and catalog opening).
- Variants: `baseline` (Markdown runs use a missing Basic Memory command, so only its Orama index serves recall), `baseline-basic-memory` (the real Basic Memory 0.23.2 process the baseline starts for a configured vault) and `new` (`0.6.0-beta.1`).
- Stores: the 30-record labelled corpus plus routine filler notes to 200 or 2,000 notes. Markdown notes are pre-existing files, not yet indexed; SQLite records are saved through the tool.
- Reproduce: `pnpm bench` (new code only), or `node bench/run.mjs --label baseline --entry /abs/0.5.3/lib/memory-team.js --reps 5 --quality` and `node bench/report.mjs .local/bench/*.jsonl`.

Round 1 of these runs exposed a workload bias: the cold phase restored the project folder just before exiting, which the baseline's still-running watcher re-indexed while the new design waits for the next read, so "restart" measured a rebuild for one variant only. The workload now searches once after the restore for both variants; only round 2 is reported.

### Historical results (0.5.3-beta.3 vs 0.6.0-beta.1)

#### Cold process: first use of an existing store

| Variant | Backend | Notes | load ms | first search ms | first turn ms | warm p50 ms | warm p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | markdown | 200 | 9.1 (7.8-22.8) | 256 (242-271) | 21.1 (19-22.8) | 2.6 (2.3-3) | 4.1 (3.8-5.3) |
| baseline | markdown | 2000 | 8.3 (7.8-9.1) | 861 (848-915) | 38.3 (37.2-42.7) | 12.4 (12.1-13.7) | 26.2 (23.5-29.4) |
| baseline | sqlite | 200 | 4.3 (4.2-4.7) | 1 (0.9-1) | 8.1 (7.6-8.3) | 0.9 (0.9-0.9) | 1.4 (1.3-1.5) |
| baseline | sqlite | 2000 | 4.5 (4-4.8) | 0.9 (0.9-1.1) | 9.4 (8.7-9.7) | 0.8 (0.8-0.8) | 2.4 (2.4-2.6) |
| baseline-basic-memory | markdown | 200 | 8.7 (8.6-8.9) | 239 (238-241) | 19.6 (19.1-19.9) | 2.7 (2.6-2.8) | 4.3 (3.8-4.7) |
| baseline-basic-memory | markdown | 2000 | 8.2 (8-8.3) | 899 (862-960) | 41.1 (38.6-46.1) | 14 (12.3-14.5) | 28.3 (26.7-28.3) |
| new | markdown | 200 | 1.7 (1.6-1.8) | 57.7 (55.4-57.9) | 12.8 (11.9-12.9) | 3.6 (3.5-3.6) | 5.3 (5.2-5.7) |
| new | markdown | 2000 | 1.7 (1.6-1.8) | 312 (304-365) | 29.8 (24.2-82.7) | 13.6 (13.4-14.4) | 18.3 (17.8-36.3) |
| new | sqlite | 200 | 1.6 (1.6-1.7) | 2.3 (2.2-2.6) | 9.2 (9.1-10.2) | 1.6 (1.5-1.8) | 2.8 (2.8-3.4) |
| new | sqlite | 2000 | 1.6 (1.6-1.6) | 2.3 (2.3-2.5) | 9.4 (9.3-9.5) | 1.4 (1.4-1.4) | 2.5 (2.4-2.5) |

#### Recall quality (0.5.3-beta.3 vs 0.6.0-beta.1)

| Variant | Backend | Query set | Relevant queries | Hit rate | Precision | No-hit queries | False-positive rate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | markdown | corpus | 50 | 1 | 0.593 | 25 | 0.48 |
| baseline | markdown | holdout | 30 | 1 | 0.705 | 15 | 0.4 |
| baseline | sqlite | corpus | 50 | 1 | 0.432 | 25 | 0.8 |
| baseline | sqlite | holdout | 30 | 1 | 0.431 | 15 | 0.8 |
| new | markdown | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| new | markdown | holdout | 30 | 1 | 0.969 | 15 | 0 |
| new | sqlite | corpus | 50 | 1 | 0.943 | 25 | 0.04 |
| new | sqlite | holdout | 30 | 1 | 0.969 | 15 | 0 |

## Reading the results

- **0.7.0-beta.1 matches 0.6.0-beta.2 recall quality identically** on both `corpus` (50 relevant / 25 no-hit) and `holdout` (30 relevant / 15 no-hit) across SQLite and Markdown, while adding pure-filesystem Git worktree resolution, storage-layer read-only enforcement and DSH `0.3.0-rc.2` / Cordis `4.2.0` compatibility.
- **Markdown first use and restart stay fast** relative to 0.5.x: building the catalog reads each note once and warm restarts read only changed notes.
- **External changes are visible on the next read.** About 108-131 ms is the deliberate 100 ms write-stability window for a just-modified note, not scanning cost; a note older than that is visible immediately (vault restored: about 4-5 ms).
- **Idle cost remains structural zero.** Over a 5-second idle window the plugin keeps no watcher, timer or child process after a read (1 active handle, 0 MiB child RSS).
- **Context size is smaller in 0.7.0-beta.1.** Retiring `team_start`/`team_wait` and slow-session reminders leaves a single concise `Project memory:` policy section (~450 characters), and fresh no-match turns stay silent.
