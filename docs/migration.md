# Migration and rollback: 0.6.x (and 0.5.x) to dsh-relink 0.7.0-beta.1

The plugin is displayed as **dsh-relink** in English and **鱼的记忆** in Chinese. The package name and plugin id remain `dsh-relink`.

`0.7.0-beta.1` targets **DeepSeek Harness `0.3.0-rc.2`**, **Cordis `4.2.0`**, and **Node.js `^24.22.3 || >=26.13.1`**. It delivers `LocalEngine` only (no remote Hindsight backend, vector reranking, or UI panel).

Canonical storage is unchanged from `0.5.x` and `0.6.x`: SQLite keeps schema `user_version` 1 and the exact `memory_fts` token format, and Markdown vaults keep their directory layout, YAML frontmatter and section headings without rewriting existing notes. Data upgraded and written by `0.7.0-beta.1` remains readable and writable if rolled back to `0.6.0-beta.2`.

## What changed in 0.7.0-beta.1

### Host, runtime and retired surfaces

| Surface | 0.6.x | 0.7.0-beta.1 | Migration impact |
| --- | --- | --- | --- |
| DeepSeek Harness / Cordis / Node | DSH `0.2.1-rc.2`/`rc.3`, Cordis `4.0.5`, Node `>=22.17` | DSH `0.3.0-rc.2`, Cordis `4.2.0`, Node `^24.22.3 \|\| >=26.13.1` | Requires DSH `0.3.0-rc.2` (install fails closed on incompatible hosts/Node). |
| Default tool set | 7 tools (`project_memory_*`, `team_start`, `team_wait`, `workflow_status`) | 4 tools (`project_memory_search`, `project_memory_save`, `project_memory_forget`, `project_memory_status`); `readOnly: true` hides `save` and `forget` | `team_start` and `team_wait` are retired (use DSH 0.3 native subagents). `workflow_status` is opt-in via `enableWorkflowStatus: true`. |
| Slow-session reminders | Injected up to 3 reminders per turn | Removed; `workflow_status` is read-only when enabled | Deprecated settings (`maxWorkers`, `repeatThreshold`, `checkpointSteps`, `longOutputTokens`, `basicMemoryCommand`) are still accepted by the config schema and ignored so existing profiles upgrade cleanly. |
| `dsh-relink/legacy-stream-guard` | Deprecated export | Removed (including `docs/legacy-stream-guard.md`) | Remove any external imports of `dsh-relink/legacy-stream-guard`. |
| Tool host & root mode | Native tool registry only | `host: 'independent'`; supports both Native and PTC (`run_code`) tool roots | Works on both native and PTC tool roots without crashing. |
| Session projections & events | Sync `stateOf`, sync event iteration | Async `ctx.sessionProjections.register(...)`, async `session.readEvents()`, `recallProjection` `stateVersion: 2` | Host refolds projections from session logs automatically; old `dsh-memory-team` recall messages remain recognized and superseded. |

### Behaviour and safety defaults

| Behaviour | 0.6.x | 0.7.0-beta.1 | Notes |
| --- | --- | --- | --- |
| `readOnly` | Not available | `false` by default; `true` enforces storage-layer zero-write | When `true`, write tools are not registered, SQLite never creates missing directories/files or modifies existing bytes, and Markdown uses an in-memory catalog with zero state/index/lock/journal writes. |
| `captureTaskRecords` | Always on when a Markdown vault was configured | `false` by default (opt-in) | Set `captureTaskRecords: true` to resume automatic turn journaling in Markdown mode. Live capture settles on `turn/end` (after any `agent/turn-stopping` steering steps). |
| `recallTaskRecords` | Up to 1 unverified task journal admitted into auto-recall | `false` by default (opt-in) | Automatic recall excludes unverified task history (including legacy 0.5.x/0.6.x `journal/*.md` files). Explicit `project_memory_search` still searches them. |
| `optInOnly` / `optInPaths` | Not available | `false` / `[]` by default | When `optInOnly: true`, memory is inert outside the configured absolute paths. |
| `engine` | Implicit local | `'local'` (`LocalEngine` only) | Any other value disables memory with `CONFIGURATION_ERROR`. |
| Git worktrees & same-basename repos | Resolved via `.git` directory / file (linked worktrees stored records under their own `checkoutDir`) | Pure-filesystem Git layout probe (no `git` subprocess); linked worktrees share the main repo memory identity (`project`) while fingerprinting evidence files against their own `checkoutDir`; same-basename repos isolate by canonical path | Upgraded linked worktrees perform a zero-write read fallback to legacy `0.5.x`/`0.6.x` records stored under `checkoutDir` (across SQLite, Markdown and cross-backend `knowledgeProject` setups) so existing worktree memories remain immediately searchable (`ok`, not `no-match`). When `knowledgeProject` points to a legacy worktree path, writes remain on Markdown rather than switching to SQLite. Deletions write a persistent tombstone (`stateDir/legacy-worktree/<hash>.json`) **before** removing the record (write-ahead tombstone, retryable after `SIGKILL`) and searches fail closed if the tombstone file is unreadable or corrupt (`degraded: 'legacy-worktree-state-unreadable'`, never exposing legacy copies). Broken `.git` pointers fail closed (`PROJECT_SCOPE_UNAVAILABLE`). |
| Remote execution hosts (SSH) | Not explicitly separated | Fail-closed (`REMOTE_HOST_UNSUPPORTED`) | Never opens or mutates local files even if the remote path string matches a local directory. |
| Journal filenames & dedupe | `<sessionHash>-<turn>.md` | `<sessionHash>-<turn>-<endSeq>.md` | Deduplicates against both `<hash>-<turn>-<endSeq>.md` and legacy 0.5.x/0.6.x `<hash>-<turn>.md` without colliding a legacy turn number against a new `endSeq`. |
| Recall message source | `source.kind = 'dsh-memory-team'` | `source.kind = 'plugin:dsh-relink'`, `form: 'recall'` | Fresh no-match turns stay silent; supersession fires once after earlier hits. |
| Secret scanner fail-closed | Redacted storage and recall | Startup failure performs zero store opens across `search`/`save`/`forget`/`recordTurn`; runtime failure performs zero store opens for `save`/`forget`/`recordTurn`/`sanitizeOutbound` and withholds `search` results before returning records | Configured Betterleaks failures never leak raw stderr. The plugin does **not** intercept or filter unrelated host/other-tool network traffic. |

## Upgrading from 0.5.x (`dsh-memory-team`)

If upgrading directly from `0.5.x` (`dsh-memory-team`), note the package rename introduced in `0.6.0-beta.1`:

- **Remove `dsh-memory-team` from the profile before installing `dsh-relink`**; both register the same `dshMemoryTeamRecall` projection key.
- Rename any `id: dsh-memory-team` entry in `cordis.patch.yml` to `id: dsh-relink`.
- Local settings (`~/.local/share/dsh-memory-team/settings.json`), the default SQLite path (`$DSH_PROFILE_DIR/data/dsh-memory-team.sqlite`) and the state directory (`$DSH_PROFILE_DIR/data/basic-memory`) keep their original names so existing data is picked up unchanged.
- `basicMemoryCommand` is accepted and ignored; Basic Memory is never started by the plugin.

## Data map

| Data | Location | 0.5.x / 0.6.x | 0.7.0-beta.1 | Action |
| --- | --- | --- | --- | --- |
| SQLite records | `database` (default `$DSH_PROFILE_DIR/data/dsh-memory-team.sqlite`) | schema `user_version` 1 | same schema, same `memory_fts` token format | none |
| Markdown notes | `<knowledgeRoot>/projects/<name>-<hash>/facts/*.md`, `journal/*.md` | frontmatter `dsh_*` fields | same layout and fields; earlier Chinese/English headings still read; new journals add `dsh_turn`, `dsh_end_seq`, `dsh_checkout`, `dsh_host` | none; existing files never rewritten |
| History and trash | `<basicMemoryConfig>/history`, `/trash` | write-once copies | same | none |
| Derived index | `<basicMemoryConfig>/recall-index/` | 0.5.x `<hash>.json` Orama snapshot; 0.6.x `<hash>.sqlite` catalog | `<hash>.sqlite` catalog (skipped completely when `readOnly: true`) | optional cleanup via `scripts/migrate.mjs` |
| Write locks | `<basicMemoryConfig>/locks/` | 0.6.x short-lived lock files | same (never created when `readOnly: true`) | none |
| Local settings | `~/.local/share/dsh-memory-team/settings.json` | read on first use (0.6.x) | same; invalid JSON or invalid paths report `CONFIGURATION_ERROR` without crashing the host | none |
| Session projections | native session log | `dshMemoryTeamRecall` v1, `dshMemoryTeamEfficiency` v3 | `dshMemoryTeamRecall` v2; `dshMemoryTeamEfficiency` v3 (registered only when `enableWorkflowStatus: true`) | none; host refolds from session log |

## Upgrade procedure

1. Start in an isolated test profile and back up your profile directory, SQLite database, Markdown vault and state directory.
2. Inspect existing data (read-only):

   ```sh
   node scripts/migrate.mjs
   ```

   Pass `--database`, `--vault` and `--state-dir` when they differ from defaults. Confirm `database.user_version` is `1` and record counts match expectations.
3. Verify the candidate package checksum against `SHA256SUMS`.
4. Install `0.7.0-beta.1` into your DSH `0.3.0-rc.2` profile (removing `dsh-memory-team` first if upgrading from `0.5.x`):

   ```sh
   dsh plugin --profile my-test-profile add /absolute/path/dsh-relink-0.7.0-beta.1.tgz
   ```

   Restart Harness when prompted.
5. Call `project_memory_status` and confirm:
   - `plugin_version` is `0.7.0-beta.1` and `engine` is `local`,
   - `backend` (`sqlite` or `markdown`), `read_only`, `capture_task_records`, `recall_task_records` match your intended settings,
   - `health` is `ok` or `no-match`, and `configuration.problems` is `[]`.
6. If you want `0.6.x`-style automatic task journaling or automatic recall of unverified journals, explicitly set `captureTaskRecords: true` and/or `recallTaskRecords: true` in the plugin config.
7. Optional cleanup of obsolete `0.5.x` Orama `.json` snapshots once you no longer need `0.5.x`:

   ```sh
   node scripts/migrate.mjs --remove-legacy-snapshots
   ```

## Rollback

### Data-level compatibility (`0.7.0-beta.1` -> `0.6.0-beta.2`)

- **SQLite**: No conversion needed. `0.7.0-beta.1` keeps `user_version = 1` and identical `memories` / `memory_fts` row formats; `0.6.0-beta.2` reads and updates rows written by `0.7.0-beta.1` in place.
- **Markdown vault**: No conversion needed. Existing `0.6.x` notes are never rewritten on read, and `0.7.0-beta.1` notes/journals keep the same YAML frontmatter and section format. `0.6.0-beta.2` reads and updates them cleanly; extra `0.7` frontmatter keys (`dsh_turn`, `dsh_end_seq`, `dsh_checkout`, `dsh_host`) are tolerated.
- **Derived catalogs**: Both `0.6.0-beta.2` and `0.7.0-beta.1` use `CATALOG_VERSION = 1` SQLite catalogs; you can optionally force a clean rebuild with:

  ```sh
  node scripts/migrate.mjs --remove-catalogs
  ```

### Host-level rollback note

`0.7.0-beta.1` requires DeepSeek Harness `0.3.0-rc.2`, whereas `0.6.0-beta.2` targeted DeepSeek Harness `0.2.1-rc.2`/`rc.3`.

- To disable `0.7.0-beta.1` on DSH `0.3.0-rc.2` without losing any data, disable or remove `dsh-relink` from the profile (your SQLite file and Markdown vault remain intact).
- To roll back both host and plugin to `0.6.0-beta.2`, reinstall `dsh-relink-0.6.0-beta.2.tgz` on DSH `0.2.1` pointing at the same database and vault; no data migration is required.

## Verification

1. **Automated migration, worktree and crash-recovery suites (`test/migration.test.js`, `test/v07-constraints.test.js`, `test/secrets.test.js`)**:
   - Reads and updates a `0.5.x`/`0.6.x` SQLite database in place while keeping `user_version = 1` and legacy FTS query compatibility.
   - Reads `0.5.x`/`0.6.x` Markdown facts (including Chinese headings), journals and Orama snapshots without changing a single byte, and verifies auto-recall excludes legacy unverified journals.
   - Exercises real `git worktree add` repositories across SQLite, Markdown, `knowledgeProject = worktree`, cross-backend `knowledgeProject = mainRepo`, zero-catalog creation on empty new worktrees, real `0.6.0-beta.2 -> 0.7.0` worktree reads, and end-to-end migrate -> update -> delete -> restart non-resurrection while keeping rollback copies physically intact.
   - Verifies read-only inspection, interleaved external atomic edits (`REVISION_CONFLICT` preserving external bytes and writing superseded copies to `history/`), real plugin write-path `SIGKILL` recovery both before and after publish/commit (Markdown create/update/journal + dead PID lock takeover, SQLite `before-commit` rollback & `after-commit` durability) and `scripts/migrate.mjs` selective derived cleanup. Note: Markdown creation/updates require a filesystem supporting atomic same-directory `link` or `rename`, and writes do not call `fsync`, so crash recovery is verified for process crashes (`SIGKILL`/exceptions), not OS kernel panics or sudden power loss.
   - With `DSH_RELINK_BASELINE_DIR` pointing at a `v0.6.0-beta.2` checkout, executes a real `0.6.0-beta.2 -> 0.7.0-beta.1 -> 0.6.0-beta.2 -> 0.7.0-beta.1` round trip on shared SQLite and Markdown stores:

   ```sh
   git worktree add .local/baseline-0.6 v0.6.0-beta.2
   (cd .local/baseline-0.6 && pnpm install --frozen-lockfile --ignore-scripts)
   DSH_RELINK_BASELINE_DIR="$PWD/.local/baseline-0.6" node --test test/migration.test.js
   ```

2. **Copy-based real legacy data & worktree verification (bound to frozen candidate evidence)**:
   - See the release evidence bundle accompanying the frozen candidate (`.local/releases/0.7.0-beta.1/evidence/migration-rollback-report.json`) for the exact SHA-256 verification of isolated copies of legacy SQLite, Markdown Vault (facts + journals) and `0.5.x` Orama snapshots alongside real `git worktree add` upgrade/rollback checks and before/after production original SHA-256 proofs.
