# Architecture decision: host-independent core, thin DSH adapter, on-demand Markdown reconciliation

Status: accepted in 0.6.0-beta.1 and evolved for **0.7.0-beta.6** (`LocalEngine`, DeepSeek Harness `0.3.0-rc.2`, Cordis `4.2.0`, Node `^24.22.3 || >=26.13.1`), published as `dsh-relink` (formerly `dsh-memory-team`; storage paths and projection keys persisted in session logs keep the former name). Supersedes the 0.5.x layout (`memory-team.js` + `memory.js` + `basic-memory.js` + `knowledge-index.js`).

## 0.7.0 updates (DSH 0.3.x, revision credentials, transactional ledger & unified state verification)

Building on the 0.6 core and 0.7.0-beta.1 through beta.4 safety boundaries, `0.7.0-beta.6` hardens preflight/startup identity unity (`lib/core/state-verify.js` + external store-group markers + verifiable snapshot manifests), Markdown logical-key/physical-path unity (in-place renamed-file updates/deletes, `KEY_CONFLICT` controlled disambiguation and cross-backend secondary-body conflict discovery), SQLite delete crash recovery under rowid reuse, read-only `operation_id` status inspection, and transactional idempotent epoch refreshes without adding remote Hindsight sync, vector reranking, UI panels or runtime npm dependencies:

- **Opaque revision credentials & persistent generations (`lib/core/tokens.js`, `lib/core/records.js`)**: Keeps numeric `revision` for 0.6 data compatibility while gating mutations on an opaque `revision_token` bound to store-group epoch, canonical project digest, key, physical source backend/slot, persistent generation and full content digest. Explicit `search` and successful `save` return `revision_token`; automatic recall never issues write tokens and deduplicates by non-credential `version_id`. Missing tokens fail with `REVISION_TOKEN_REQUIRED`; invalid `expected_revision` types (explicit `null`, negatives, floats, strings) fail with `INVALID_ARGUMENT`.
- **One canonical repository, one writable backend & exact key probing (`lib/core/git-layout.js`, `lib/core/service.js`)**: Configuring `knowledgeProject` to a linked worktree resolves it to its canonical repository so main and linked worktrees share one Vault (unresolvable paths fail with `ROUTING_UNRESOLVED`, never silently degrading to SQLite). Writes perform exact key probing across both configured backends' canonical slots and all Git-verified linked worktrees (never using search Top-N and never swallowing private/corrupt/unreadable/symlink slots as absent). Unmasked duplicate copies raise `KEY_CONFLICT` until resolved via explicit source selection (`conflict_resolution: "select_source"`).
- **Per-repository SQLite operation ledger & crash reconciliation (`lib/core/ledger.js`, `lib/core/service.js`, `lib/stores/file-lock.js`)**: Each canonical repo uses a lightweight SQLite ledger in `<stateDir>/ledger/<hash>.sqlite` (atomic bootstrap via temp + exclusive link; zero writes/locks in `readOnly` mode; never stores note bodies, credentials or absolute paths). Operations commit `PREPARED` intents before backend publish and acquire locks in fixed **ledger -> backend** order using SQLite `BEGIN IMMEDIATE` (removing reliance on 30-second stale lock hijacking for transaction correctness). SQLite writes verify `memories` + `memory_fts` digests (and same-DB legacy rows in the same transaction); Markdown writes pre-register exact post-publish byte digests and report post-publish cleanup/index errors as `COMMITTED_PENDING` instead of `NOT_APPLIED`. Legacy-only deletes persist hidden status before removing the exact original slot, use deterministic trash slots (`<op_id>-<key>.md`) with verified cross-volume staging (`temp -> verify -> publish -> recheck -> unlink`), and resume with the original legacy token. Beta 1 `legacy-worktree/*.json` v1 tombstones remain read-only compatible without guessing or auto-cleaning. Crash recovery covers process crashes (`SIGKILL`/exceptions), not OS power loss or non-atomic filesystems (and the narrow no-hardlink filesystem window between `lstat` and `rename` against unlocked external editors remains explicitly documented).

- **Engine contract & unified write gate (`lib/core/engine.js`)**: `MemoryService` (aliased as `LocalEngine`) extends `MemoryEngine`. Every mutation (`save`, `forget`, `recordTurn`) passes through one authoritative `assertWriteAllowed` gate enforcing `configurationError`, `readOnly`, remote-host refusal, `optInOnly`/`optInPaths`, subagent write prohibition and `captureTaskRecords`. Configured secret-scanner startup failures fail closed with zero store opens across `search`, `save`, `forget` and `recordTurn`; runtime scanner execution failures fail closed with zero store opens for `save`, `forget`, `recordTurn` and `screenOutbound`, and withhold `search` results before returning any record (the plugin does not intercept unrelated host or other-tool network requests).
- **Storage-layer true read-only & process-crash safety**: When `readOnly: true`, write tools (`project_memory_save`, `project_memory_forget`) are not registered, `SqliteStore` opens existing databases with `{ readOnly: true }` and never creates missing directories/files or modifies schema/permissions, and `MarkdownStore` forces an in-memory catalog (`:memory:`) with zero `stateDir`, index, lock or journal writes. New Markdown notes and journals are written to a same-directory `.tmp` file first and published via atomic exclusive hard link (`link`), which provides kernel-level exclusivity even against unlocked external editors on POSIX/NTFS. On filesystems without hard-link support (such as FAT/exFAT/some FUSE mounts), plugin writers remain serialized by `withFileLock` and publish via `lstat` + atomic same-directory `rename` to prevent partial target files, but cannot guarantee exclusivity against an unlocked external editor creating the exact same filename in the narrow window between `lstat` and `rename`; filesystems that support neither atomic `link` nor `rename` are not supported. Updates use `history` backup + `.tmp` + re-check + `rename`. Writes do not call `fsync`, so crash atomicity is verified for process crashes (`SIGKILL`/exceptions), not OS kernel panics or sudden power loss.
- **Worktree-aware scoping & non-resurrecting legacy fallback (`lib/core/git-layout.js`, `lib/core/scope.js`, `lib/core/service.js`)**: Pure filesystem probing distinguishes `resolved`, `absent` and `failed` (failing closed on broken `.git` pointers). Linked Git worktrees share the canonical main repository `project` identity while fingerprinting and checking evidence files against their own `checkoutDir`. To preserve `0.5.x`/`0.6.x` linked-worktree records without risking resurrection after migration or interrupted deletion, deletions write a persistent tombstone (`stateDir/legacy-worktree/<hash>.json`, zero-write in `readOnly` mode) **before** removing the record (write-ahead tombstone, safely retryable across crashes), and reads combine `primaryKeys` masking with fail-closed tombstone checks (if the tombstone file is unreadable or corrupt, reads skip legacy fallback completely, report `degraded: 'legacy-worktree-state-unreadable'` and refuse destructive overwrites). `knowledgeProject === checkoutDir` remains routed to Markdown. Same-basename repositories remain isolated by canonical path. Remote execution hosts (e.g. SSH) fail closed (`REMOTE_HOST_UNSUPPORTED`) without touching local paths.
- **DSH 0.3.x adapter boundaries (`lib/memory-team.js`, `lib/dsh/`)**: Uses async `ctx.sessionProjections.register(...)`, async `session.readEvents()`, `host: 'independent'` tool declarations compatible with both Native and PTC (`run_code`) tool roots, and `agent/pre-step` (`{ prepend: true }`) recall admission (`source.kind = 'plugin:dsh-relink'`, `form: 'recall'`).
- **Default-off task capture & unverified history exclusion**: `captureTaskRecords` and `recallTaskRecords` both default to `false`. When capture is enabled, turns settle on `turn/end` (after any `agent/turn-stopping` steering steps) and deduplicate across both `<hash>-<turn>-<endSeq>.md` and legacy 0.5.x/0.6.x `<hash>-<turn>.md` files while binding each turn to its original `(host, cwd)` across `workspace-root/change` events.
- **Retired modules**: Removed `lib/team.js` (`team_start` / `team_wait`), `lib/legacy/` (`dsh-relink/legacy-stream-guard`) and slow-session reminder injection. Read-only `workflow_status` is opt-in (`enableWorkflowStatus: true`).

## Context

Evidence gathered from the 0.5.3-beta.3 baseline (tag `baseline-0.5.3-beta.3`) and the installed host:

- `apply()` did all work at host load: parsed local settings (invalid JSON aborted activation), opened SQLite, created the vault directory, probed Betterleaks and spawned the Python Basic Memory MCP server for every Markdown configuration. The MCP server was only used by a fallback path; normal recall read Markdown through the Orama index.
- SQLite and Markdown backends duplicated validation, freshness and revision checks but disagreed on relevance: SQLite matched any query term through FTS5 `OR` (common words admitted unrelated records), while Markdown used substring matching with a minimum-term rule.
- `knowledge-index.js` combined a JSON snapshot of every note body, Chokidar/native watchers, a Windows parent watcher, identity checks, retry backoff, a bounded event queue, stable-write delays and a 60-second timer. Most of the Windows fixes in 0.5.x addressed problems created by holding watcher handles.
- The desktop host (`DeepSeek Harness 0.2.1-rc.3`, Electron 44.7.0, Node 24.21.0) runs plugins in an Electron Node-mode child. Its `installFailLoud` handler exits the host on any unhandled rejection or uncaught exception, and its projection driver calls every plugin projection without a `try`/`catch`. A plugin whose `apply()` throws is only reported as inactive. Background work is therefore the dangerous surface, not activation.
- The plugin-facing JavaScript of `cordis`, `dsh-tools`, `dsh-agent`, `dsh-agent-loop`, `dsh-session`, `dsh-session-projection`, `dsh-subagent`, `dsh-tool-subagent`, `dsh-system-prompt` and `dsh-working-directory` is byte-identical between the pinned `0.2.1-rc.2` SDK and the installed `0.2.1-rc.3` host.

## Options compared

| Option | Summary | Why not / why |
| --- | --- | --- |
| A. Refactor in place | Split the existing files, keep Orama, watchers and the managed MCP server | Keeps every platform-specific watcher state machine, the always-started Python process and 100+ transitive packages from the MCP SDK. Does not resolve divergent relevance. |
| B. Host-independent core, thin adapter, on-demand reconciliation (chosen) | One memory service and relevance model over two canonical stores; Markdown is reconciled with a metadata scan when memory is read; derived index in SQLite FTS5 | Smallest design that removes the failure classes above. Uses only Node built-ins plus `yaml`, `zod` and `schemastery`. |
| C. Worker process or semantic retrieval | Run memory in a child/daemon, or add embeddings | Adds process lifecycle, IPC, model downloads and privacy questions to the exact area that causes host instability. No evidence that semantic recall is needed; rejected. |

## Decision

```
lib/memory-team.js        DSH 0.3.x adapter entry (Cordis 4.2 plugin)
lib/dsh/                  adapter: configuration, tool schemas, recall admission, async turn capture
lib/core/                 host-independent: engine, git-layout, ledger, tokens, text, records, relevance, render, scope, secrets, service
lib/stores/               canonical stores (SQLite, Markdown) and the derived Markdown catalog
lib/efficiency.js         optional read-only session timing projection (enableWorkflowStatus)
lib/windows-acl.js        read-only Windows ACL inspection helper
```

`lib/core` and `lib/stores` import no `@deepseek-ai/*` package; a test enforces this.

### Canonical data and synchronization

| Data | Canonical source | Derived data | Direction | Conflict handling |
| --- | --- | --- | --- | --- |
| Records for projects without a vault | SQLite `memories` table (schema unchanged, `user_version` 1) | `memory_fts` rows in the same database, written in the legacy token format | SQLite to FTS in one transaction | `BEGIN IMMEDIATE` plus integer revision; one writer wins across processes |
| Records for the vault project | Markdown files under `<vault>/projects/<scope>/` | `recall-index/<hash>.sqlite` catalog: signatures, metadata and term strings only | Markdown to catalog, one way, on every read | Content-hash revision; a cross-process lock file serializes plugin writers; external editors are detected by a content re-check before rename |
| History and trash | Files under the state directory (`basicMemoryConfig`, historical name) | none | write-once copies | never overwritten |
| Task journals | Markdown `journal/*.md` | catalog rows | Markdown to catalog | write-once (`wx`), duplicates ignored |

The catalog can be deleted at any time. It never contains private notes (`dsh_private: true` leaves only a signature tombstone) and stores scanner-sanitized term strings, not note bodies. Returned records are always reread from Markdown.

### Markdown reconciliation

Each search, recall or save runs one metadata scan of the project folder (`readdir` + `lstat`), compares signatures with the catalog and rereads only changed notes. There are no watchers, timers or queues, so there is nothing to recover after root deletion, directory replacement or a vault/ancestor move, and nothing consumes CPU or handles when idle. A note modified in the last 100 ms is re-checked until it is stable (bounded at one second); one that is still changing, or changes while it is read, is excluded from that read and reported as `unstable`. Measured cost on the development Mac: about 12 ms for 1,000 notes and about 110 ms for 10,000.

One reconciliation per project runs at a time; callers that arrive before it starts share it. It runs under the store's own lifetime signal, so cancelling one turn never fails another search that joined it, and each caller still stops waiting on its own cancellation. A project's catalog is opened once even under concurrent first use.

If the catalog cannot be opened or written, the store falls back to an in-memory catalog (the same code with `:memory:`) and reports `degraded`; a corrupt catalog file is replaced. `incrementalIndex: false` selects the in-memory catalog deliberately. If the vault root is missing, memory reports `unavailable`; the plugin never recreates a missing vault, because that would silently split data.

### Relevance (both backends)

Candidates come from FTS5 over the legacy term format (Latin words, digits, CJK bigrams). One shared scorer decides relevance with per-project inverse document frequency: exact keys and complete titles are decisive; otherwise a record needs enough rare matched terms. Common instruction words are stop words. Verified findings outrank task history, and automatic recall admits at most one unverified task record. A compound key such as `cache-ttl` is decisive anywhere in a request; a plain-word key such as `export` only in a short query. Thresholds were set on a labelled corpus and then checked unchanged on a held-out query set; results and the regression gate are described in `docs/benchmarks.md`.

### Basic Memory and Obsidian

Basic Memory is no longer started by the plugin. Markdown files keep the same frontmatter and sections, so an independently run Basic Memory 0.23.2 or Obsidian can keep editing and indexing the vault. `basicMemoryCommand` is accepted and ignored with a status note. Upgrading Basic Memory to 0.24 is not part of this change: 0.24 retires `disable_permalinks` and backfills `permalink` frontmatter, which the plugin tolerates (the revision changes once), and makes semantic search always on.

### Failure states

Every memory result carries `status`: `ok`, `no-match`, `degraded`, `withheld` (configured secret scanner failed: fail closed), or `unavailable` (store or vault cannot be used). Recall injects a short content-free notice for the last three states so a degraded component is never presented as an empty but healthy memory. Main tasks continue.

### Recall and context growth

Recall is one durable `user/message` per new user input. A small session projection remembers the digest of the last recall since the last compaction: an unchanged recall becomes a one-line pointer, a repeated no-match adds nothing, and a no-match after earlier records says that those records are superseded. Verified findings and unverified task history are rendered in separate, labelled sections.

### Coordination and diagnostics (0.7.0-beta.1)

`team_start`, `team_wait` and slow-session reminder injection were retired in `0.7.0-beta.1`; DeepSeek Harness 0.3 provides native subagent orchestration directly. `workflow_status` remains available as an opt-in, read-only diagnostic tool (`enableWorkflowStatus: true`) reporting step counts and an exclusive wall-time breakdown (`time_ms`) without injecting reminders or extra system-prompt text.

### Host safety

- `apply()` performs no filesystem, process or network work. Configuration problems become a `CONFIGURATION_ERROR` memory status instead of an activation failure, except schema validation, which the host performs before `apply()`.
- Every fire-and-forget task (opt-in journal capture) runs through a tracker that handles its rejection and is drained on unload; scanner child-process streams all have `error` listeners.
- Projections are total: unexpected event shapes leave state unchanged (and valid for the host's checkpoint schema) and increment a fault counter.
- Plugin-level tests install `unhandledRejection` / `uncaughtException` canaries equivalent to the host's handler.

### Measured trade-offs

The design is faster for Markdown first use, restarts and external-change visibility, and uses less memory, but some searches got slower compared to 0.5.x: SQLite searches cost about 1-2 ms more because the shared scorer counts document frequency per query term, and every Markdown read rescans folder metadata (about 12 ms per 1,000 notes). Between `0.6.0-beta.2` and `0.7.0-beta.1`, recall quality on the fixed corpus and holdout sets is unchanged and performance stays broadly parity-matched. See `docs/benchmarks.md`.

## Compatibility targets

DeepSeek Harness `0.3.0-rc.2`, Cordis `4.2.0`, Node.js `^24.22.3 || >=26.13.1` (built-in `node:sqlite` with FTS5), optional Basic Memory `0.23.2` run independently and optional Betterleaks `1.9.0`. What was actually verified, and on which platform, is listed in `docs/compatibility.md`.

## Migration risks

- Existing SQLite databases (`0.5.x` / `0.6.x`) are opened in place without schema changes (`user_version` 1); rollback to `0.6.0-beta.2` reads and writes them unchanged.
- Existing Markdown notes and journals are not rewritten. Old Orama JSON snapshots are ignored unless explicitly cleaned with `scripts/migrate.mjs --remove-legacy-snapshots`.
- `captureTaskRecords` and `recallTaskRecords` default to `false` in `0.7.0-beta.1`; users expecting automatic Markdown turn journals or unverified journal recall must opt in explicitly.
- `team_start`, `team_wait` and `dsh-relink/legacy-stream-guard` are removed in `0.7.0-beta.1`; `workflow_status` is opt-in via `enableWorkflowStatus: true`. Deprecated config keys are still accepted and ignored for smooth profile upgrades.
- Session recall projection moved to `stateVersion: 2`; the host refolds it from the session log and recognizes legacy `dsh-memory-team` recall messages.

See `docs/migration.md` for the tested upgrade and rollback procedure.
