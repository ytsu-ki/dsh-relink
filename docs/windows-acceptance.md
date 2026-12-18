# Windows acceptance

This document covers **0.7.0-beta.6** (`LocalEngine`, DeepSeek Harness `0.3.0-rc.2`, Node `^24.22.3 || >=26.13.1`). `0.6.0` removed file watchers entirely so Markdown is reconciled on demand without holding vault handles between reads, `0.7.0-beta.1` added storage-layer read-only zero-write enforcement and worktree-aware scoping, and `0.7.0-beta.6` adds opaque `revision_token` credentials, a per-repository SQLite operation ledger with external store-group markers and unified preflight/startup verification, Markdown logical-key/physical-path unity, SQLite rowid-reuse delete recovery and idempotent epoch refreshes. That removes watcher failure classes but does **not** by itself prove Windows desktop behaviour, which has **not been verified** for `0.7.0-beta.6`.

## Before installation

Keep the primary profile unchanged. If the test profile still has `dsh-memory-team` (`0.5.x`) installed, remove it before installing `dsh-relink`. Create a separate test profile with DSH's supported flow and back up its configuration, sessions and memory. Do not delete a home-directory `.git` or clear global npm/Git proxies; distinguish network or proxy failures from plugin loading errors.

```powershell
dsh plugin --profile windows-memory-test add 'C:\Downloads\dsh-relink-0.7.0-beta.6.tgz'
```

Developers run `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm check` and `pnpm test` with Node.js `^24.22.3 || >=26.13.1`. CI is configured for Windows with Node `24` and `24.22.3`; configuration alone is not evidence that a commit passed.

## What matters for Windows in 0.7.0-beta.6

- No Chokidar, `fs.watch`, parent watcher, retry timer or 60-second reconciliation timer. Directory renames and replacements cannot be blocked by plugin watch handles.
- Activation opens no file. The SQLite database and derived catalog are opened on first memory use and closed on unload. While open they block renaming any folder that contains them on Windows; keep the database and state directory (`basicMemoryConfig`) outside the vault and outside any folder that may be moved while Harness runs (the defaults under the profile directory already are).
- In `readOnly: true` mode, SQLite creates no directory or database file and opens existing databases read-only; Markdown uses an in-memory catalog and writes zero files to `stateDir` or the vault.
- A missing or moved vault is reported as `unavailable` (`VAULT_MISSING`) and is never recreated at the old path.
- Trash moves fall back to copy-and-delete when the vault and state directory are on different volumes (`EXDEV`).
- Plugin writers in different processes (for example desktop and CLI on one profile) are serialized by lock files in the state directory.
- Basic Memory is never started, so no Python process or MCP pipe is involved in startup.
- Git worktree resolution inspects `.git` files directly via filesystem APIs (no `git.exe` subprocess is spawned).

## Required acceptance on a real machine

| Scenario | Acceptance criteria |
| --- | --- |
| Cold start | Exit and reopen the desktop app (`0.3.0-rc.2`) with the test profile. `project_memory_status` shows `plugin_version: "0.7.0-beta.6"`, `engine: "local"`, `loaded_at`, host PID, Node and Electron versions; the 4 default tools (`project_memory_*`) exist and retired tools (`team_start`, `team_wait`, `workflow_status` by default) are absent. Repeat a complete exit and start and confirm saved memory is still found, with no new startup error. |
| Project, worktree & same-basename isolation | With `.git` in the home directory, two working directories without their own `.git` keep separate scopes. Linked Git worktrees share project memory while validating evidence files against their own checkout directory. Two repos with the same folder basename stay strictly isolated. Junctions and symlinks cannot escape evidence checks. |
| Fresh-session recall | Save a random marker, open a new session without the history, ask for its key: the plugin context (`plugin:dsh-relink`) contains it. Fresh no-match turns stay silent; unrelated requests, other projects, changed evidence, expired records and unverified legacy journals (when `recallTaskRecords: false`) are not recalled automatically. |
| Read-only mode | Set `readOnly: true` and `captureTaskRecords: true`: write tools disappear, missing DB/state directories are never created, and existing DB/vault files stay byte-identical. |
| Directory replacement | Another process repeatedly renames or replaces the project folder while the desktop app runs; no `EPERM` is caused by the plugin, and the next search shows the final contents. Repeat for the whole vault and an ancestor directory outside the database/state path; memory is `unavailable` while moved and recovers when restored. |
| Idle cost | After searches, Task Manager shows no CPU use attributable to the host from this plugin while idle, and handle counts return to their earlier level. |
| Uninstall and reinstall | Tools disappear while the database and Markdown remain; reinstallation reads the records. |

Record DSH and plugin versions, Windows edition and architecture, the installed package SHA-256, `pnpm test` output (including both Windows PowerShell ACL tests) and `project_memory_status`. Explain skips rather than counting them as passes. Keep real Basic Memory, Betterleaks, desktop and simulated-test results separate.

## Read-only ACL inspection

Use `project_memory_status` to find the `database`, `vault` or `catalog` path, then:

```powershell
node .\scripts\inspect-windows-acl.mjs 'C:\Users\your-name\.dsh\profiles\windows-memory-test\data\dsh-memory-team.sqlite'
```

The Node entry passes the path as environment data to a fixed .NET `GetAccessControl()` query in system Windows PowerShell, removes inherited PowerShell module paths, closes unused standard input and reports owner and rules as SIDs. It has a 30-second process budget that covers PowerShell cold start; a timeout is reported as a failure and never as healthy permissions. It reads ACL entries only and does not compute effective access or change anything. The older `.ps1` remains for manual use and may be rejected in Low-integrity directories.

Database files, Markdown, catalogs, history and trash are plaintext. Windows mode bits do not establish owner-only access; the plugin inherits directory ACLs and does not rewrite them.

## Startup crashes

Keep the `crash-...-host.log` named by Diagnostic report, especially Failed plugins and the first exception stack. The host exits on any unhandled rejection or uncaught exception after startup, so the first stack is the most useful evidence. Redact credentials and private paths before sharing, and do not upload knowledge bases or sessions.
