# Supported versions

Status for **0.7.0-beta.4** (`LocalEngine` only; no remote Hindsight backend, vector reranking or UI panel). The English display name is `dsh-relink`; the Chinese display name is **鱼的记忆**.

"Verified" means the listed check was executed for `0.7.0-beta.4` on the named environment; "configured" means CI is set up without a run claimed here; "not verified" means no direct execution evidence exists for `0.7.0-beta.4`.

## Host and runtime

| Component | Versions | Status | Evidence |
| --- | --- | --- | --- |
| DeepSeek Harness desktop runtime (headless Electron Node mode) | `0.3.0-rc.2` (Electron `44.11.5`, Node `24.22.3`), macOS arm64 | **Verified** | Real host boots of an isolated `HOME`/`DSH_HOME` profile with the frozen candidate `.tgz` (`test/host/desktop-acceptance.mjs` for `--no-plugin`, `--backend sqlite` and `--backend markdown`): asserts all conventional probes plus live CLI counterexample probes (blind legacy clobber refusal, `REVISION_TOKEN_REQUIRED`, stale legacy/gen-1 token rejection, legacy-only physical disk deletion, auto-recall zero write-token emission), binding `package_sha256`, `loaded_entry_sha256` and disk facts into raw JSON receipts (`.local/releases/0.7.0-beta.4/evidence/`), plus a separate isolated profile upgrade test (`0.7.0-beta.1` -> `0.7.0-beta.4`). |
| DeepSeek Harness desktop app (GUI window cold start) | `0.3.0-rc.2`, macOS arm64 | **Not verified** | `desktop-acceptance.mjs` exercises the desktop app's real Electron Node-mode host and plugin loader headlessly; clicking through the GUI window has not been manually verified. |
| DeepSeek Harness on Windows | `0.3.0-rc.2` / any | **Not verified** | CI workflow is updated for Node `24` / `24.22.3` on Windows, but no Windows test run or desktop acceptance has been executed for `0.7.0-beta.4`. Both Windows PowerShell ACL tests were skipped on macOS. See `docs/windows-acceptance.md`. |
| DeepSeek Harness on Linux | `0.3.0-rc.2` / any | **Not verified** | CI workflow is configured for Ubuntu Node `24`, but no Linux run has been executed for `0.7.0-beta.4`. |
| SDK packages used by tests | `0.3.0-rc.2` (pinned devDependencies) | **Verified** | Full unit, constraint, migration, filesystem, secret and PTC/Native harness test suite passed on macOS arm64 with Node `24.22.3`. |
| Cordis | `4.2.0` | **Verified** | Pinned in devDependencies and exercised in both SDK tests and real DSH `0.3.0-rc.2` desktop runtime acceptance. |
| Node.js | `^24.22.3 \|\| >=26.13.1` (`engines.node`) | **Partially verified** | `24.22.3` (DeepSeek Harness `0.3.0-rc.2` bundled runtime) verified end-to-end. Node `>=26.13.1` is declared in `engines.node` and **not verified** on this machine (the global Homebrew Node on the test host was `26.11.1`, below the declared floor, and was deliberately left untouched). `node:sqlite` with FTS5 is required. |

## Node.js test runs (0.7.0-beta.4)

Executed on macOS arm64 using the DeepSeek Harness `0.3.0-rc.2` bundled compliant Node (`v24.22.3`, without modifying global environment):

| Check | Node.js | SDK / Host | Platform | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| `pnpm check` | `24.22.3` | `0.3.0-rc.2` | macOS arm64 | **Pass** (57 files, exit 0) | Syntax check across `lib/`, `scripts/`, `bench/`, `test/`. |
| `node --test test/v07-constraints.test.js test/v07-beta2-integrity.test.js` | `24.22.3` | `0.3.0-rc.2` | macOS arm64 | **Pass** (30/30 with baseline, exit 0) | All v0.7 constraints plus integrity matrix: strict validation, opaque `revision_token`, generation/collision isolation, dual-backend conflict & `select_source` over existing primary, pinned worktree routing, cross-process races, write/delete `SIGKILL` breakpoints, cross-session `operation_id` resume, pre-epoch missing-ledger anchor guards, cross-volume `EXDEV` recovery, controlled epoch refresh and PTC structured results. |
| `pnpm test` (default, no external binary env vars) | `24.22.3` | `0.3.0-rc.2` | macOS arm64 | **Pass** (113 pass, 0 fail, 7 skipped, exit 0) | Skips: Betterleaks real binary, Basic Memory real binary, 3 `0.6.0-beta.2` baseline dir tests, 2 Windows ACL tests. |
| `pnpm test` (with `BETTERLEAKS_TEST_COMMAND`, `BASIC_MEMORY_TEST_COMMAND`, `DSH_RELINK_BASELINE_DIR`) | `24.22.3` | `0.3.0-rc.2` + `0.6.0-beta.2` | macOS arm64 | **Pass** (118 pass, 0 fail, 2 skipped, exit 0) | Only the 2 Windows PowerShell ACL tests were skipped (requires Windows). Includes real `0.6.0-beta.2` dual-worktree collision, legacy-only delete visibility and `0.6 -> 0.7 -> 0.6 -> 0.7` round-trip with controlled epoch refresh. |
| `python3 -m unittest discover -s test -p '*_test.py'` | Python 3 | release verifier | macOS arm64 | **Pass** (4/4, exit 0) | Install/source pair manifest and byte-match checks. |
| Release archive cross-check & clean consumer cold-start | `24.22.3` | packed `.tgz` + `-source.zip` | macOS arm64 | **Verified** on frozen candidate | Verified via `scripts/prepare-release.py` and isolated consumer install of the frozen `.tgz`. |

## Optional integrations

| Integration | Versions | Status | Notes |
| --- | --- | --- | --- |
| Obsidian | any | Not required | Plain Markdown vault; no Obsidian plugin is used. |
| Basic Memory | `0.23.2` (run independently) | **Verified** (macOS arm64) | Real `0.23.2` binary test in `test/integration-markdown.test.js` passed: indexes plugin notes without modifying them. The plugin never starts Basic Memory. |
| Basic Memory | `0.24.x` | **Not verified** with a real binary | Simulated permalink frontmatter backfill is covered in `test/markdown.test.js`; rewritten notes get new revisions. |
| Betterleaks | `1.9.0` | **Verified** (macOS arm64) | Real `1.9.0` binary test in `test/secrets.test.js` passed; startup failures perform zero store opens across `search`/`save`/`forget`/`recordTurn`; runtime failures perform zero store opens for `save`/`forget`/`recordTurn`/`sanitizeOutbound` and withhold `search` results before returning records (does not intercept unrelated host/other-tool network traffic). Automatic installation supports macOS and Linux arm64/x64 only. |
