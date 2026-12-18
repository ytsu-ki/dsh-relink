# Migration and rollback: 0.6.x (and 0.5.x) to dsh-relink 0.7.0-beta.5

The plugin is displayed as **dsh-relink** in English and **鱼的记忆** in Chinese. The package name and plugin id remain `dsh-relink`.

`0.7.0-beta.5` targets **DeepSeek Harness `0.3.0-rc.2`**, **Cordis `4.2.0`**, and **Node.js `^24.22.3 || >=26.13.1`**. It delivers `LocalEngine` only (no remote Hindsight backend, vector reranking, or UI panel).

Canonical storage formats remain unchanged from `0.5.x` and `0.6.x`: SQLite keeps schema `user_version` 1 and the exact `memory_fts` token format, and Markdown vaults keep their directory layout, YAML frontmatter and section headings without rewriting existing notes. Data-format compatibility and rollback deletion visibility are distinct — see [Rollback](#rollback) before downgrading.

## What changed in 0.7.0-beta.5 (over 0.6.x and earlier 0.7.0 betas)

### Host, runtime and retired surfaces

| Surface | 0.6.x | 0.7.0-beta.5 | Migration impact |
| --- | --- | --- | --- |
| DeepSeek Harness / Cordis / Node | DSH `0.2.1-rc.2`/`rc.3`, Cordis `4.0.5`, Node `>=22.17` | DSH `0.3.0-rc.2`, Cordis `4.2.0`, Node `^24.22.3 \|\| >=26.13.1` | Requires DSH `0.3.0-rc.2` (install fails closed on incompatible hosts/Node). |
| Default tool set | 7 tools (`project_memory_*`, `team_start`, `team_wait`, `workflow_status`) | 4 tools (`project_memory_search`, `project_memory_save`, `project_memory_forget`, `project_memory_status`); `readOnly: true` hides `save` and `forget` | `team_start` and `team_wait` are retired (use DSH 0.3 native subagents). `workflow_status` is opt-in via `enableWorkflowStatus: true`. |
| Slow-session reminders | Injected up to 3 reminders per turn | Removed; `workflow_status` is read-only when enabled | Deprecated settings (`maxWorkers`, `repeatThreshold`, `checkpointSteps`, `longOutputTokens`, `basicMemoryCommand`) are still accepted by the config schema and ignored so existing profiles upgrade cleanly. |
| `dsh-relink/legacy-stream-guard` | Deprecated export | Removed (including `docs/legacy-stream-guard.md`) | Remove any external imports of `dsh-relink/legacy-stream-guard`. |
| Tool host & root mode | Native tool registry only | `host: 'independent'`; supports both Native and PTC (`run_code`) tool roots | Works on both native and PTC tool roots without crashing. |
| Session projections & events | Sync `stateOf`, sync event iteration | Async `ctx.sessionProjections.register(...)`, async `session.readEvents()`, `recallProjection` `stateVersion: 2` | Host refolds projections from session logs automatically; old `dsh-memory-team` recall messages remain recognized and superseded. |

### Behaviour and safety defaults

| Behaviour | 0.6.x | 0.7.0-beta.5 | Notes |
| --- | --- | --- | --- |
| `readOnly` | Not available | `false` by default; `true` enforces storage-layer zero-write | When `true`, write tools are not registered, SQLite never creates missing directories/files or modifies existing bytes, and Markdown uses an in-memory catalog with zero state/index/lock/journal writes. |
| `captureTaskRecords` | Always on when a Markdown vault was configured | `false` by default (opt-in) | Set `captureTaskRecords: true` to resume automatic turn journaling in Markdown mode. Live capture settles on `turn/end` (after any `agent/turn-stopping` steering steps). |
| `recallTaskRecords` | Up to 1 unverified task journal admitted into auto-recall | `false` by default (opt-in) | Automatic recall excludes unverified task history (including legacy 0.5.x/0.6.x `journal/*.md` files). Explicit `project_memory_search` still searches them. |
| `optInOnly` / `optInPaths` | Not available | `false` / `[]` by default | When `optInOnly: true`, memory is inert outside the configured absolute paths. |
| `engine` | Implicit local | `'local'` (`LocalEngine` only) | Any other value disables memory with `CONFIGURATION_ERROR`. |
| Git worktrees & same-basename repos | Resolved via `.git` directory / file (linked worktrees stored records under their own `checkoutDir`) | Pure-filesystem Git layout probe (no `git` subprocess); linked worktrees share the main repo memory identity (`project`) while fingerprinting evidence files against their own `checkoutDir`; same-basename repos isolate by canonical path | One canonical repository routes to one writable backend: setting `knowledgeProject` to a linked worktree resolves it to its canonical repo so both main and worktrees share the same Vault (unresolvable targets refuse writes with `ROUTING_UNRESOLVED` instead of degrading to SQLite). Writes run exact key probing across both configured backends' canonical slots and all Git-verified linked worktrees; unmasked duplicate copies trigger `KEY_CONFLICT` until resolved via explicit source selection (`conflict_resolution: "select_source"`). Private/corrupt/unreadable/symlink slots block writes (`SLOT_OCCUPIED`) without leaking private bodies or paths. |
| Revision credentials & generations | Integer `expected_revision` only | Opaque `revision_token` + numeric `revision` | Explicit `project_memory_search` and successful `project_memory_save` return `revision_token` bound to store epoch, canonical project, key, physical source backend/slot, persistent generation and content digest. Updating, migrating or deleting requires **both** `expected_revision` and `expected_revision_token`; omitting the token fails with `REVISION_TOKEN_REQUIRED`. Only omitted or integer `0` (when confirmed free across all slots and pending ops) creates a new key; explicit `null`, negatives, floats or strings are rejected as `INVALID_ARGUMENT`. Automatic recall never emits write tokens and deduplicates by non-credential `version_id` so recreated records are never misreported as unchanged. |
| Operation ledger & crash recovery | None (`0.6.x`); JSON tombstones only (`0.7.0-beta.1`) | Per-canonical-repo SQLite operation ledger (`<basicMemoryConfig>/ledger/<hash>.sqlite`) + preserved Beta 1 v1 tombstone read compatibility | Writes and deletes persist `PREPARED` intents before backend publish, acquire locks strictly in **ledger -> backend** order using SQLite `BEGIN IMMEDIATE` (no 30-second stale lock hijacking for transaction correctness), and reconcile interrupted writes/deletes using pre/post content + FTS/trash digests. Outcomes distinguish `COMMITTED`, `COMMITTED_PENDING` (written to storage; cleanup/index/ledger reconciliation pending), `NOT_APPLIED` and `OUTCOME_UNKNOWN`. Legacy-only deletes persist hidden status before removing the exact original slot, use deterministic trash slots (`<op_id>-<key>.md`) with verified cross-volume staging (`temp -> verify -> publish -> recheck -> unlink`), and resume with the original legacy token. Pending keys are withheld from recall with `status: "degraded"` (never healthy `no-match`) while unaffected keys work normally. |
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

| Data | Location | 0.5.x / 0.6.x | 0.7.0-beta.5 | Action |
| --- | --- | --- | --- | --- |
| SQLite records | `database` (default `$DSH_PROFILE_DIR/data/dsh-memory-team.sqlite`) | schema `user_version` 1 | same schema, same `memory_fts` token format; external per-repo store-group marker `<database>.dsh-sg.<hash32>.json` sits beside the DB | back up DB + store-group markers together with `stateDir` |
| Markdown notes | `<knowledgeRoot>/projects/<name>-<hash>/facts/*.md`, `journal/*.md` | frontmatter `dsh_*` fields | same layout and fields; renamed fact notes keep their logical `dsh_key` and update/forget in place; external store-group marker `<vault>/projects/<scope>/.dsh-store-group.json` sits outside `stateDir` | none; existing files never rewritten |
| History and trash | `<basicMemoryConfig>/history`, `/trash` | write-once copies | same | back up alongside DB/Vault/ledger |
| Operation ledger | `<basicMemoryConfig>/ledger/<hash>.sqlite` + `ledger-anchors/<hash>.json` | none | per-canonical-repo SQLite ledger, anchor and external store-group marker (store-group ID, epoch, monotonic sequence, generations, confirmed masks, pending ops, transactional refresh receipts; stores hashes/IDs only, no note text or secrets; **not** a derived cache and never deleted by `scripts/migrate.mjs`) | back up and restore together with DB/Vault; verify with `--verify-restore` / `--verify-snapshot` |
| Beta 1 v1 tombstones | `<basicMemoryConfig>/legacy-worktree/<hash>.json` | none (`0.7.0-beta.1` only) | read-only backward compatibility; never auto-cleaned or guessed | inspect before manual cleanup; never delete blindly |
| Derived index | `<basicMemoryConfig>/recall-index/` | 0.5.x `<hash>.json` Orama snapshot; 0.6.x `<hash>.sqlite` catalog | `<hash>.sqlite` catalog (skipped completely when `readOnly: true`) | optional cleanup via `scripts/migrate.mjs` (never touches `ledger/` or `legacy-worktree/`) |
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
4. Install `0.7.0-beta.5` into your DSH `0.3.0-rc.2` profile (removing `dsh-memory-team` first if upgrading from `0.5.x`):

   ```sh
   dsh plugin --profile my-test-profile add /absolute/path/dsh-relink-0.7.0-beta.5.tgz
   ```

   Restart Harness when prompted.
5. Call `project_memory_status` (optionally passing `operation_id` to inspect a specific ledger receipt) and confirm:
   - `plugin_version` is `0.7.0-beta.5` and `engine` is `local`,
   - `backend` (`sqlite` or `markdown`), `read_only`, `capture_task_records`, `recall_task_records` match your intended settings,
   - `health` is `ok` or `no-match`, and `configuration.problems` is `[]`.
6. If you want `0.6.x`-style automatic task journaling or automatic recall of unverified journals, explicitly set `captureTaskRecords: true` and/or `recallTaskRecords: true` in the plugin config.
7. Optional cleanup of obsolete `0.5.x` Orama `.json` snapshots once you no longer need `0.5.x`:

   ```sh
   node scripts/migrate.mjs --remove-legacy-snapshots
   ```

## Rollback

### Data-format compatibility vs. deletion visibility (`0.7.0-beta.5` -> `0.6.0-beta.2`)

Data-format compatibility and deletion visibility must be verified separately:

- **SQLite format**: No schema conversion needed. `0.7.0-beta.5` keeps `user_version = 1` and identical `memories` / `memory_fts` row formats; `0.6.0-beta.2` reads and updates rows written by `0.7.0-beta.5` in place.
- **Markdown format**: No conversion needed. Existing `0.6.x` notes are never rewritten on read, and `0.7.0-beta.5` notes/journals keep the same YAML frontmatter and section format (`dsh_turn`, `dsh_end_seq`, `dsh_checkout`, `dsh_host` are tolerated by `0.6.x`).
- **Rollback visibility boundary (IMPORTANT)**: `0.6.x` **does not recognize `0.7` ledger masks or Beta 1 `legacy-worktree/*.json` tombstones**. Normal `0.7` migration preserves the original `0.6` worktree copy on disk for rollback safety, while only authorized, completed `delete_legacy` operations physically remove legacy-only sources from `0.6` active inputs. Pointing `0.6.x` directly at a store that still holds preserved migrated copies can make those old copies visible again in `0.6.x`; therefore **arbitrary in-place downgrade without resurfacing preserved copies is not promised**.
- **Controlled rollback & return procedure**:
  1. Stop all DSH / plugin writer processes.
  2. Run unified read-only preflight (`--verify-restore`, or `--upgrade-source empty|0.6|beta.1` for first-time upgrades; plain inventory without `--verify-restore` reports `restore_verified: false` and never defaults to `ready: true`):

     ```sh
     node scripts/migrate.mjs --verify-restore --project /absolute/path/to/repo --backend sqlite
     node scripts/migrate.mjs --create-snapshot /absolute/path/to/snapshot.json --project /absolute/path/to/repo --backend sqlite
     ```

     Verify `consistency.ready === true` and exit code `0`. Reconcile any pending operations (`--operation-status <op_id>`) on an approved copy before proceeding; if `stateDir`, ledger or store-group marker is missing or mismatched, **stop** instead of continuing.
  3. Back up and restore **all components together**: SQLite database + `.dsh-sg.<hash32>.json` markers, Markdown Vault + `.dsh-store-group.json` markers, `<basicMemoryConfig>/ledger/`, `<basicMemoryConfig>/ledger-anchors/`, `<basicMemoryConfig>/trash/`, `<basicMemoryConfig>/history/`, and any `<basicMemoryConfig>/legacy-worktree/` v1 tombstones, then confirm with `node scripts/migrate.mjs --verify-snapshot /absolute/path/to/snapshot.json --project /absolute/path/to/repo --backend sqlite`.
  4. If rolling back to `0.6.x` on a dedicated rollback copy and you must prevent specific already-deleted/migrated legacy copies from appearing in `0.6.x`, isolate and verify them explicitly on the rollback copy while leaving untouched legacy data intact. For Beta 1 v1 tombstones whose entries cannot distinguish deletion vs. migration vs. interruption, do not guess or auto-clean — confirm manually first.
  5. After `0.6.x` has read/written, stop all `0.6.x` processes before returning to `0.7.0-beta.5`, then run a controlled store-epoch refresh on the managed store (optionally with `--operation-id <id>` for idempotent retries; refuses missing/mismatched ledgers or pending operations):

     ```sh
     node scripts/migrate.mjs --refresh-epoch --operation-id ep-return-001 --project /absolute/path/to/repo --backend sqlite
     ```

     (Use `--backend markdown --vault /absolute/path/to/vault` for Markdown repos; pass `--database` and `--state-dir` when non-default.)
- **Derived catalogs**: Both `0.6.0-beta.2` and `0.7.0-beta.5` use `CATALOG_VERSION = 1` SQLite catalogs; you can optionally force a clean rebuild with `node scripts/migrate.mjs --remove-catalogs` (this removes only `recall-index/*.sqlite` and never touches `ledger/`, `ledger-anchors/`, `legacy-worktree/` or store-group markers).

### Host-level rollback note

`0.7.0-beta.5` requires DeepSeek Harness `0.3.0-rc.2`, whereas `0.6.0-beta.2` targeted DeepSeek Harness `0.2.1-rc.2`/`rc.3`.

- To disable `0.7.0-beta.5` on DSH `0.3.0-rc.2` without losing any data, disable or remove `dsh-relink` from the profile (your SQLite file and Markdown vault remain intact).
- To roll back both host and plugin to `0.6.0-beta.2`, reinstall `dsh-relink-0.6.0-beta.2.tgz` on DSH `0.2.1` pointing at the same database and vault; no data migration is required.

## Verification

1. **Automated migration, worktree and crash-recovery suites (`test/migration.test.js`, `test/v07-constraints.test.js`, `test/v07-beta2-integrity.test.js`, `test/secrets.test.js`)**:
   - Reads and updates a `0.5.x`/`0.6.x` SQLite database in place while keeping `user_version = 1` and legacy FTS query compatibility.
   - Reads `0.5.x`/`0.6.x` Markdown facts (including Chinese headings), journals and Orama snapshots without changing a single byte, and verifies auto-recall excludes legacy unverified journals.
   - Exercises real `git worktree add` repositories across SQLite, Markdown, `knowledgeProject = worktree`, cross-backend `knowledgeProject = mainRepo`, zero-catalog creation on empty new worktrees, real `0.6.0-beta.2 -> 0.7.0` worktree reads, and end-to-end migrate -> update -> delete -> restart non-resurrection while keeping rollback copies physically intact.
   - Verifies read-only inspection, interleaved external atomic edits (`REVISION_CONFLICT` preserving external bytes and writing superseded copies to `history/`), real plugin write/delete `SIGKILL` recovery both before and after publish/commit (Markdown create/update/journal/trash + SQLite `before-commit` rollback & `after-commit` durability) and `scripts/migrate.mjs` selective derived cleanup. Note: Markdown creation/updates require a filesystem supporting atomic same-directory `link` or `rename`, and writes do not call `fsync`, so crash recovery is verified for process crashes (`SIGKILL`/exceptions), not OS kernel panics or sudden power loss.
   - With `DSH_RELINK_BASELINE_DIR` pointing at a `v0.6.0-beta.2` checkout, executes a real `0.6.0-beta.2 -> 0.7.0-beta.5 -> 0.6.0-beta.2 -> 0.7.0-beta.5` round trip on shared SQLite and Markdown stores:

   ```sh
   git worktree add .local/baseline-0.6 v0.6.0-beta.2
   (cd .local/baseline-0.6 && pnpm install --frozen-lockfile --ignore-scripts)
   DSH_RELINK_BASELINE_DIR="$PWD/.local/baseline-0.6" node --test test/migration.test.js test/v07-beta2-integrity.test.js
   ```

2. **Frozen candidate release & independent acceptance evidence**:
   - See the release evidence bundle accompanying the frozen candidate (`.local/releases/0.7.0-beta.5/evidence/`) for exact SHA-256 verification of the frozen runtime tarball, source zip, before/after counterexamples against `0.7.0-beta.4`, real DSH `0.3.0-rc.2` headless CLI acceptance receipts and isolated upgrade/rollback logs.
