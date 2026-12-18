<p align="center">
  <img src="./icon.jpg" alt="dsh-relink / 鱼的记忆" width="140" />
</p>

<h1 align="center">dsh-relink · 鱼的记忆</h1>

<p align="center">
  <b>Local-first project memory for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness 0.3.x</a></b><br />
  <b>面向 DeepSeek Harness 0.3.x 的本地优先项目记忆插件</b>
</p>

<p align="center">
  <img alt="Status: beta" src="https://img.shields.io/badge/status-beta-orange" />
  <img alt="Version 0.7.0-beta.6" src="https://img.shields.io/badge/version-0.7.0--beta.6-blue" />
  <img alt="DeepSeek Harness 0.3.0-rc.2" src="https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.2-4D6BFE" />
  <img alt="Node.js ^24.22.3 || >=26.13.1" src="https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933" />
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green" />
</p>

<p align="center"><a href="#english">English</a> · <a href="#简体中文">简体中文</a></p>

---

## English

**dsh-relink** (formerly `dsh-memory-team`) gives a DeepSeek Harness `0.3.x` agent local-first, verifiable project memory in SQLite or an Obsidian-compatible Markdown vault. Before each new user request reaches the model, it recalls the few verified findings that matter for the current project and stays silent on fresh no-match turns. `0.7.0-beta.6` delivers `LocalEngine` with opaque `revision_token` concurrency credentials, a per-repository SQLite operation ledger with external store-group markers and unified preflight/startup verification (`scripts/migrate.mjs`), Markdown logical-key/physical-path unity for renamed and duplicate notes, SQLite rowid-reuse delete crash recovery, idempotent `--refresh-epoch`, canonical worktree routing, storage-layer read-only enforcement, remote-host fail-closed protection and fail-closed credential screening (no remote Hindsight backend, vector reranking or UI panel in this release).

> [!NOTE]
> This is an unofficial community project and a **prerelease**. Please try it in a separate test profile first. See [Status](#status).

### Interface

![dsh-relink in an isolated Harness profile](docs/plugin-preview-en.jpg)

### Highlights

- **Relevant recall, silent when empty.** One deterministic relevance model for both SQLite and Markdown. Naming a record's key or full title finds it; generic requests recall nothing and stay silent on fresh turns.
- **Worktree-aware, legacy-compatible and repo-isolated.** Pure-filesystem Git layout detection (no `git` subprocess) lets linked Git worktrees share the main repository's memory while fingerprinting evidence files against each checkout's own branch, and keeps `0.5.x`/`0.6.x` linked-worktree records readable via a zero-write fallback. Same-basename repositories stay strictly isolated by canonical path.
- **True storage-layer read-only mode.** Setting `readOnly: true` hides write tools and guarantees zero disk writes across SQLite (no created dirs/files, `{ readOnly: true }` handles) and Markdown (in-memory catalog, zero state/index/lock/journal writes).
- **Safe defaults & fail-closed boundaries.** Automatic task journaling (`captureTaskRecords`) and automatic recall of unverified task history (`recallTaskRecords`) are both off by default. Remote execution hosts (e.g. SSH) fail closed (`REMOTE_HOST_UNSUPPORTED`) without touching local paths. Configured secret-scanner failures fail closed before reaching storage for plugin `search`, `save`, `forget`, `recordTurn` and the engine-level `screenOutbound` helper (the plugin does not intercept unrelated host or other-tool network requests).
- **Nothing runs in the background.** No file watchers, timers or helper processes. Services start on first use, and external Markdown edits are picked up on the next read.
- **Native and PTC tool-root compatible.** Tools declare `host: 'independent'` and run cleanly under both Native and composable PTC (`run_code`) tool roots in DSH `0.3.0-rc.2`.
- **In-place upgrades & tested rollback.** `0.5.x` and `0.6.x` SQLite databases and Markdown vaults are read in place without rewriting existing files, and bidirectional `0.6.0-beta.2 <-> 0.7.0-beta.6` data compatibility and rollback visibility boundaries are verified on copies of real stores.

### Measured in 0.7.0-beta.1

Fixed-corpus recall quality (`recall-corpus.mjs` + `recall-holdout.mjs`, byte-identical across versions) and five-run medians on macOS arm64 / Node `24.22.3` (`v0.6.0-beta.2` vs `v0.7.0-beta.1`). Full tables and references to the frozen candidate's `package_sha256`-bound DSH `0.3.0-rc.2` host acceptance receipts are in [docs/benchmarks.md](docs/benchmarks.md).

| Metric | 0.6.0-beta.2 | 0.7.0-beta.1 |
| --- | --- | --- |
| Corpus hit rate / precision / FP rate (SQLite & Markdown) | 1.000 / 0.943 / 0.04 | 1.000 / 0.943 / 0.04 |
| Holdout hit rate / precision / FP rate (SQLite & Markdown) | 1.000 / 0.969 / 0.00 | 1.000 / 0.969 / 0.00 |
| First Markdown search over 2,000 existing notes | 347 ms | 344 ms |
| External note edit visible to the next search (2,000 notes) | 120-130 ms | 118-131 ms |
| Active handles / background child RSS while idle | 1 / 0 MiB | 1 / 0 MiB |

### Features

| | What it does |
| --- | --- |
| **Project memory** | Adds up to three relevant verified records for the current project before each new user input reaches the model. Linked Git worktrees share project memory while checking evidence files against their active checkout. Expired records and records whose evidence files changed stop being recalled automatically. |
| **Markdown vault** (optional) | Stores records as plain Markdown editable in Obsidian. Existing notes are never rewritten automatically, and replacements through `project_memory_save` keep the previous version in history. Add `dsh_private: true` to exclude a note from recall and the derived catalog. |
| **Task records** (opt-in, Markdown) | Disabled by default (`captureTaskRecords: false`). When enabled, archives each settled `turn/end` (after any `agent/turn-stopping` steering steps) as an *unverified* journal keyed by `(sessionId, turn, endSeq)` with legacy deduplication and original `(host, checkout)` binding. Automatic recall excludes unverified journals unless `recallTaskRecords: true`. |
| **Execution timing** (opt-in) | Disabled by default (`enableWorkflowStatus: false`). When enabled, exposes read-only `workflow_status` with step counts and exclusive wall-time breakdown (`time_ms`), without injecting reminders or extra system prompts. |

### Requirements

- DeepSeek Harness **`0.3.0-rc.2`** (Cordis `4.2.0`)
- Node.js **`^24.22.3 || >=26.13.1`** (DeepSeek Harness `0.3.0-rc.2` already ships Node `24.22.3`)
- Optional: Obsidian, [Basic Memory](https://github.com/basicmachines-co/basic-memory) `0.23.2` or Betterleaks `1.9.0`, all installed separately

### Installation

1. Verify `dsh-relink-0.7.0-beta.6.tgz` against `SHA256SUMS`.
2. In Harness `0.3.0-rc.2`, open **Plugins > Add plugin** (preferably in a test profile) and enter the absolute path of the package.
3. Enable **dsh-relink** and restart Harness when prompted.

From the command line:

```sh
dsh plugin --profile my-test-profile add /absolute/path/dsh-relink-0.7.0-beta.6.tgz
```

Memory works immediately with local SQLite. Do not edit profile manifests or lockfiles by hand.

<details>
<summary><b>Optional: Markdown vault for Obsidian</b></summary>

```sh
node scripts/setup-knowledge.mjs \
  --vault '/absolute/path/to/Obsidian Vault/DSH Knowledge' \
  --project '/absolute/path/to/project' \
  --config-dir '/absolute/path/to/plugin-state'
```

The script creates the vault and saves settings to `~/.local/share/dsh-memory-team/settings.json` (keeping the former folder name so existing settings still apply), backing up any previous file. Reload the plugin afterwards. Keep the `dsh_` frontmatter fields when editing notes in Obsidian. No Obsidian plugin is required.
</details>

<details>
<summary><b>Optional: Basic Memory</b></summary>

The plugin does not start or require Basic Memory. If you want Basic Memory's own tools on the same vault, install official Basic Memory `0.23.2` separately (on macOS arm64, [`scripts/basic-memory-macos-arm64.txt`](scripts/basic-memory-macos-arm64.txt) pins a verified set of dependencies for `pip install -r`) and pass `--basic-memory-config /absolute/path` to the setup script. Basic Memory `0.23.2` indexes the plugin's notes without modifying them. Basic Memory `0.24` writes `permalink` frontmatter; the plugin tolerates added fields, and rewritten notes receive new revisions.
</details>

<details>
<summary><b>Optional: credential scanning with Betterleaks</b></summary>

```sh
node scripts/setup-retrieval.mjs
```

Downloads the pinned Betterleaks `1.9.0` release (macOS and Linux, arm64 or x64), verifies its SHA-256 and enables it. `--archive /absolute/release.tar.gz` installs offline. Without Betterleaks, built-in rules still redact common credential formats. When Betterleaks is configured and fails, memory fails closed (withheld; writes and outbound payloads rejected).
</details>

### Usage

Give Harness a task as usual; the model decides when to search or save verified conclusions.

| Tool | Availability | Purpose |
| --- | --- | --- |
| `project_memory_search` | Default | Search the current project and return opaque `revision_token` values for updates/deletions; empty query lists recent records |
| `project_memory_save` | Default (hidden when `readOnly: true`) | Save a verified fact, workflow or pitfall with evidence; updates/migrations require `expected_revision` and `expected_revision_token` (parent session only) |
| `project_memory_forget` | Default (hidden when `readOnly: true`) | Remove a record by key, current `expected_revision` and `expected_revision_token` (parent session only) |
| `project_memory_status` | Default | Show engine, backend, scope/checkout, read-only state, ledger/pending status, health and configuration problems |
| `workflow_status` | Opt-in (`enableWorkflowStatus: true`) | Read-only step counts and exclusive wall-time breakdown for the current/latest turn |

`team_start`, `team_wait` and `dsh-relink/legacy-stream-guard` were retired in `0.7.0-beta.1`.

Creating a new key (omit `expected_revision` or pass `0`):

```json
{
  "key": "viewport-acceptance",
  "title": "Prerequisites for 1440px acceptance",
  "kind": "pitfall",
  "summary": "Close overlays before checking button clickability at 1440px.",
  "evidence": "Playwright trace showed the cookie banner intercepting clicks.",
  "files": ["tests/layout.test.js"]
}
```

Updating, migrating or forgetting an existing key (pass both `expected_revision` and `expected_revision_token` from `project_memory_search` or a prior `project_memory_save`; pass `"conflict_resolution": "select_source"` only after inspecting a `KEY_CONFLICT`):

```json
{
  "key": "viewport-acceptance",
  "title": "Prerequisites for 1440px acceptance",
  "kind": "pitfall",
  "summary": "Close both cookie and promo overlays before checking button clickability at 1440px.",
  "evidence": "Updated Playwright trace confirmed both overlays.",
  "files": ["tests/layout.test.js"],
  "expected_revision": 1,
  "expected_revision_token": "rt1.<token-from-search-or-save>"
}
```

Evidence files are fingerprinted against the active checkout directory (`checkoutDir`), never copied; if a file changes on the current branch/worktree, the record stops being recalled automatically. Automatic recall never emits write tokens. Replacing, migrating or forgetting an existing key requires both its current `expected_revision` and `expected_revision_token` (omitting the token returns `REVISION_TOKEN_REQUIRED`).

### Configuration

All settings are optional and can be changed in the plugin settings.

| Setting | Default | Meaning |
| --- | --- | --- |
| `engine` | `'local'` | Memory engine (`local` / `LocalEngine` only in `0.7.0-beta.6`) |
| `database` | `$DSH_PROFILE_DIR/data/dsh-memory-team.sqlite` | SQLite database (absolute path) |
| `knowledgeRoot` | unset | Absolute path of an existing Markdown vault |
| `knowledgeProject` | all projects | Only this project uses the vault; others use SQLite |
| `projectRoot` | automatic | Absolute root that groups itself and its subdirectories |
| `basicMemoryConfig` | `$DSH_PROFILE_DIR/data/basic-memory` | State directory for history, trash, locks and derived catalogs (historical name) |
| `incrementalIndex` | `true` | `false` keeps the derived Markdown catalog in memory only |
| `readOnly` | `false` | `true` hides write tools and enforces storage-layer zero-write |
| `captureTaskRecords` | `false` | `true` enables automatic Markdown task journaling on `turn/end` |
| `recallTaskRecords` | `false` | `true` allows at most one unverified task journal in automatic recall |
| `enableWorkflowStatus` | `false` | `true` registers the read-only `workflow_status` tool |
| `optInOnly` / `optInPaths` | `false` / `[]` | When `optInOnly: true`, memory activates only under the listed absolute paths |
| `betterleaksCommand` | unset | Absolute path to Betterleaks `1.9.0` |
| `ttlDays` | `30` | Records older than this (1-365 days) are not recalled automatically |
| `recallLimit` / `recallChars` | `3` / `6000` | Records and characters per automatic recall |

Deprecated `0.5.x`/`0.6.x` settings (`basicMemoryCommand`, `maxWorkers`, `repeatThreshold`, `checkpointSteps`, `longOutputTokens`) are accepted by the schema and ignored so existing profiles upgrade smoothly.

### Privacy

Everything is stored locally as plaintext. Recalled excerpts are sent to your model provider together with normal requests, so do not save credentials or private conversations. Plugin saves, journals, recalls, deletes (`forget`) and the engine-level `screenOutbound` helper screen credentials and fail closed before reaching storage if a configured Betterleaks scanner fails; this plugin does **not** intercept or filter unrelated host or other-tool network traffic. Remote execution hosts (SSH) are blocked fail-closed without reading local files. On Windows, files inherit directory ACLs; see [docs/windows-acceptance.md](docs/windows-acceptance.md).

### Status

- **Verified (`0.7.0-beta.6`):** macOS arm64 (offline) with DeepSeek Harness `0.3.0-rc.2` headless Electron Node runtime (`Electron 44.11.5`, `Node 24.22.3`) for both SQLite and Markdown backends (`37/37` probes per backend + live CLI counterexamples for legacy clobber refusal, `REVISION_TOKEN_REQUIRED`, stale legacy/gen-1 token rejection, legacy-only physical deletion, read-only missing-state `STATE_REQUIRED`, and isolated `0.7.0-beta.1 -> 0.7.0-beta.6 -> 0.7.0-beta.1` mixed-backend upgrade/rollback), full offline automated test suite (`132` pass / `0` fail / `4` skipped with `DSH_RELINK_BASELINE_DIR`, `129` pass / `7` skipped default), plus independent adversarial verification across Matrices A-F against the frozen `.tgz` and unpacked `-source.zip`. See [docs/compatibility.md](docs/compatibility.md).
- **Not yet verified (`0.7.0-beta.6`):** DeepSeek Harness desktop GUI window cold start, Node `>=26.13.1`, Windows (including 2 skipped PowerShell ACL tests), Linux, real cross-volume filesystems (only mocked `EXDEV` recovery was exercised), real `Betterleaks 1.9.0` and `Basic Memory 0.23.2` binaries in the offline `0.7.0-beta.6` run (fail-closed mock scanner + builtin rules verified), filesystems lacking atomic same-directory `link`/`rename` (and the narrow no-hardlink window against unlocked external editors), and OS kernel panic / sudden power-loss durability (`fsync` is not used).

### Upgrading from 0.6.x (or 0.5.x)

Your existing SQLite database (`user_version` 1) and Markdown vault are read in place without rewriting existing files. Note that `captureTaskRecords`, `recallTaskRecords` and `workflow_status` are off by default in `0.7.0-beta.1`, and `team_start`, `team_wait` and `dsh-relink/legacy-stream-guard` have been removed. If upgrading directly from `0.5.x` (`dsh-memory-team`), remove `dsh-memory-team` before installing `dsh-relink`. See [docs/migration.md](docs/migration.md) for the full upgrade, rollback and `scripts/migrate.mjs` inspection workflow.

### Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.md) | Design decision, `LocalEngine`, worktree scoping, reconciliation and failure states |
| [Migration](docs/migration.md) | Upgrade, behavioural changes, rollback and verification from `0.6.x` / `0.5.x` |
| [Compatibility](docs/compatibility.md) | Supported versions and verified vs unverified matrix for `0.7.0-beta.6` |
| [Benchmarks](docs/benchmarks.md) | `0.7.0-beta.1` vs `0.6.0-beta.2` benchmarks, DSH `0.3.0-rc.2` host timings and historical `0.6` vs `0.5` data |
| [Windows acceptance](docs/windows-acceptance.md) | Manual checks still needed on Windows |
| [Slow-session notes](docs/slow-session-remedies.md) | Background on turn timing categories |

### Development

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm test
pnpm bench
```

Tests run with official Harness `0.3.0-rc.2` components and simulated models; no paid API is called. Setting `BASIC_MEMORY_TEST_COMMAND`, `BETTERLEAKS_TEST_COMMAND` or `DSH_RELINK_BASELINE_DIR` enables the real-service and `0.6.0-beta.2` rollback checks. `pnpm release:prepare` builds and cross-checks the install `.tgz` and `-source.zip` pair.

### License

[MIT](LICENSE). Optional tools are installed separately under their own licenses: Betterleaks (MIT) and Basic Memory (AGPL-3.0-or-later). Obsidian is an optional editor, not a dependency.

---

## 简体中文

**鱼的记忆（dsh-relink）**（原名 `dsh-memory-team`）为 DeepSeek Harness `0.3.x` 提供本地优先、可验证的项目记忆能力，支持本地 SQLite 或 Obsidian 兼容的 Markdown 知识库。每次新的用户输入发送给模型之前，它为当前项目召回少量真正相关的已验证结论，在全新无命中轮次保持静默。`0.7.0-beta.6` 聚焦交付 `LocalEngine`，提供不透明 `revision_token` 并发凭据与持久代际、按规范仓库隔离的 SQLite 轻量操作账本与库外库组标记（统一回退预检/启动身份校验与可核验快照清单）、Markdown 改名原处更新与重复键受控消歧、SQLite 行号复用删除崩溃恢复、事务性幂等 `--refresh-epoch`、Worktree 规范路由、存储层真只读保护、远端宿主 fail-closed 拒绝与凭据扫描失败不外发（本版本不扩展至远端 Hindsight、向量重排或 UI 面板）。

> [!NOTE]
> 这是一个非官方的社区项目，目前为**预发布版**。请先在单独的测试配置（profile）中试用，详见[项目状态](#项目状态)。

### 界面

![鱼的记忆在隔离 Harness 配置中的运行界面](docs/plugin-preview-zh.jpg)

### 亮点

- **精准召回，无命中时静默**：SQLite 与 Markdown 共用同一套确定性的相关度模型。提及键名或完整标题即可命中；泛化请求不会召回噪声，全新无命中轮次不额外注入消息。
- **Worktree 感知、兼容旧工作树与同名仓隔离**：纯文件系统探测 Git 布局（不拉起 `git` 子进程），链接 Git worktree 共享主仓项目记忆，同时按各自检出目录（`checkoutDir`）校验文件指纹，并以零写入回退兼容读取旧版 `0.5.x`/`0.6.x` 按 worktree 路径保存的 SQLite / Markdown 记忆；同名仓库按规范绝对路径严格隔离。
- **存储层真只读零写入**：开启 `readOnly: true` 后隐藏写入工具，SQLite 不创建缺失目录或数据库文件且以只读句柄打开，Markdown 强制内存目录索引且零写入 stateDir / 索引 / 锁 / 日志。
- **安全默认与 fail-closed 边界**：自动任务归档（`captureTaskRecords`）与未验证历史日志自动召回（`recallTaskRecords`）默认均为关闭；远端执行宿主（如 SSH）直接 fail-closed 拒绝读写（`REMOTE_HOST_UNSUPPORTED`），绝不访问本地同路径数据；已配置凭据扫描器故障时在到达存储层前拦截插件的召回、保存、删除、归档及插件引擎层 `screenOutbound` 调用（不拦截宿主或其他工具的无关网络请求）。
- **后台零常驻**：没有文件监听、定时器或辅助进程。服务在首次使用时懒加载，外部 Markdown 编辑在下一次读取时生效。
- **兼容 Native 与 PTC 工具根**：工具声明 `host: 'independent'`，在 DSH `0.3.0-rc.2` 的 Native 与可组合 PTC（`run_code`）工具根下均可正常运行。
- **原地升级与实测回退**：`0.5.x` / `0.6.x` 的 SQLite 数据库与 Markdown 知识库原地读取且永不改写原有文件，已在真实旧库与 Vault 副本上验证 `0.6.0-beta.2 <-> 0.7.0-beta.6` 双向数据兼容与回退可见性边界。

### 0.7.0-beta.1 实测数据

在 Apple Silicon macOS arm64 / Node `24.22.3` 下，使用逐字节一致的固定题集（`recall-corpus.mjs` + `recall-holdout.mjs`）和 5 轮全新进程负载对比 `v0.6.0-beta.2` 与 `v0.7.0-beta.1`。完整基准表与绑定冻结包 `package_sha256` 的真实 DSH `0.3.0-rc.2` 宿主验收回执说明见 [docs/benchmarks.md](docs/benchmarks.md)。

| 指标 | 0.6.0-beta.2 | 0.7.0-beta.1 |
| --- | --- | --- |
| 固定语料命中率 / 精确率 / 误报率（SQLite & Markdown） | 1.000 / 0.943 / 0.04 | 1.000 / 0.943 / 0.04 |
| Holdout 命中率 / 精确率 / 误报率（SQLite & Markdown） | 1.000 / 0.969 / 0.00 | 1.000 / 0.969 / 0.00 |
| 首次检索 2,000 篇已有 Markdown 笔记 | 347 ms | 344 ms |
| 外部编辑后下次检索可见耗时（2,000 篇） | 120-130 ms | 118-131 ms |
| 空闲活动句柄 / 后台子进程内存 | 1 / 0 MiB | 1 / 0 MiB |

### 功能

| | 作用 |
| --- | --- |
| **项目记忆** | 每次新用户输入发送给模型前，为当前项目召回最多 3 条相关已验证记录。链接 worktree 共享项目记忆并按当前检出目录校验文件指纹；过期或证据文件变化的记录不再自动召回。 |
| **Markdown 知识库**（可选） | 以纯 Markdown 保存记录，可在 Obsidian 中直接编辑。插件不会自动改写既有笔记，通过 `project_memory_save` 覆盖时会保留历史副本。加入 `dsh_private: true` 可将笔记排除在召回与派生索引之外。 |
| **任务归档**（可选，Markdown） | 默认关闭（`captureTaskRecords: false`）。启用后在 `turn/end`（完成任何 `agent/turn-stopping` 纠偏之后）写入带 `(sessionId, turn, endSeq)` 的*未经验证*日志，对旧版日志去重并绑定原始 `(host, checkout)`。自动召回默认不包含未验证日志（除非设 `recallTaskRecords: true`）。 |
| **执行耗时诊断**（可选） | 默认关闭（`enableWorkflowStatus: false`）。启用后仅注册只读 `workflow_status` 工具，输出步数与互斥耗时分解（`time_ms`），不再注入执行提醒或额外系统提示词。 |

### 环境要求

- DeepSeek Harness **`0.3.0-rc.2`**（Cordis `4.2.0`）
- Node.js **`^24.22.3 || >=26.13.1`**（DeepSeek Harness `0.3.0-rc.2` 已内置 Node `24.22.3`）
- 可选：Obsidian、[Basic Memory](https://github.com/basicmachines-co/basic-memory) `0.23.2` 或 Betterleaks `1.9.0`，均需另行安装

### 安装

1. 使用 `SHA256SUMS` 核对候选包 `dsh-relink-0.7.0-beta.6.tgz` 的校验和。
2. 在 Harness `0.3.0-rc.2` 中打开 **Plugins > Add plugin**（建议使用独立测试配置），输入安装包绝对路径。
3. 启用 **鱼的记忆**，按提示重启 Harness。

命令行安装：

```sh
dsh plugin --profile my-test-profile add /absolute/path/dsh-relink-0.7.0-beta.6.tgz
```

默认使用本地 SQLite，开箱即用。请不要手动编辑配置清单或锁文件。

<details>
<summary><b>可选：配合 Obsidian 使用 Markdown 知识库</b></summary>

```sh
node scripts/setup-knowledge.mjs \
  --vault '/absolute/path/to/Obsidian Vault/DSH Knowledge' \
  --project '/absolute/path/to/project' \
  --config-dir '/absolute/path/to/plugin-state'
```

该脚本会创建知识库目录并将设置写入 `~/.local/share/dsh-memory-team/settings.json`（沿用旧目录名以兼容既有设置，写入前先备份），完成后请重新加载插件。在 Obsidian 中编辑笔记时请保留 `dsh_` 开头的 frontmatter 字段，无需安装 Obsidian 插件。
</details>

<details>
<summary><b>可选：Basic Memory</b></summary>

插件不会启动、也不依赖 Basic Memory。如需在同一知识库上使用 Basic Memory 自带工具，请另行安装官方 `0.23.2`（macOS arm64 可参考 [`scripts/basic-memory-macos-arm64.txt`](scripts/basic-memory-macos-arm64.txt)）并通过 `--basic-memory-config` 配置。Basic Memory `0.23.2` 索引插件笔记时不会改写原文件；`0.24` 回填 `permalink` 时插件可兼容，对应笔记将生成新修订号。
</details>

<details>
<summary><b>可选：使用 Betterleaks 扫描凭据</b></summary>

```sh
node scripts/setup-retrieval.mjs
```

该脚本下载固定版本 Betterleaks `1.9.0`（macOS/Linux arm64/x64），校验 SHA-256 后启用（`--archive` 支持离线安装）。未安装时内置规则仍屏蔽常见凭据；一旦启用 Betterleaks 且其故障，插件会 fail-closed 拦截召回、写入与外发。
</details>

### 使用

像平常一样布置任务即可，由模型决定何时检索或保存已验证结论。

| 工具 | 可用条件 | 用途 |
| --- | --- | --- |
| `project_memory_search` | 默认 | 检索当前项目并返回用于更新/删除的不透明 `revision_token`；空查询列出近期记录 |
| `project_memory_save` | 默认（`readOnly: true` 时隐藏） | 保存带证据的已验证事实、工作流或踩坑经验；更新/迁移必须同时携带 `expected_revision` 与 `expected_revision_token`（仅主会话） |
| `project_memory_forget` | 默认（`readOnly: true` 时隐藏） | 按键名、当前 `expected_revision` 与 `expected_revision_token` 删除记录（仅主会话） |
| `project_memory_status` | 默认 | 查看引擎、后端、作用域/检出目录、只读状态、操作账本/待办状态、健康状态与配置问题 |
| `workflow_status` | 可选（`enableWorkflowStatus: true`） | 只读查看当前/最近一轮任务的步数与互斥耗时分解 |

`team_start`、`team_wait` 与 `dsh-relink/legacy-stream-guard` 已在 `0.7.0-beta.1` 中移除。

### 配置

所有设置均为可选，可在插件设置中修改。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `engine` | `'local'` | 记忆引擎（`0.7.0-beta.6` 仅支持 `local` / `LocalEngine`） |
| `database` | `$DSH_PROFILE_DIR/data/dsh-memory-team.sqlite` | SQLite 数据库（绝对路径） |
| `knowledgeRoot` | 未设置 | 已存在的 Markdown 知识库绝对路径 |
| `knowledgeProject` | 所有项目 | 仅此项目使用知识库，其他项目使用 SQLite |
| `projectRoot` | 自动 | 绝对路径；该目录及其子目录视为同一项目 |
| `basicMemoryConfig` | `$DSH_PROFILE_DIR/data/basic-memory` | 存放历史、回收站、锁与派生索引的状态目录（沿用旧名称） |
| `incrementalIndex` | `true` | 设为 `false` 时派生目录索引仅保存在内存中 |
| `readOnly` | `false` | 设为 `true` 时隐藏写入工具并在存储层强制零写入 |
| `captureTaskRecords` | `false` | 设为 `true` 时开启 `turn/end` 自动 Markdown 任务归档 |
| `recallTaskRecords` | `false` | 设为 `true` 时允许自动召回最多 1 条未验证任务日志 |
| `enableWorkflowStatus` | `false` | 设为 `true` 时注册只读 `workflow_status` 工具 |
| `optInOnly` / `optInPaths` | `false` / `[]` | `optInOnly: true` 时仅在配置的绝对路径下启用记忆 |
| `betterleaksCommand` | 未设置 | Betterleaks `1.9.0` 绝对路径 |
| `ttlDays` | `30` | 超过该天数（1-365）的记录不再自动召回 |
| `recallLimit` / `recallChars` | `3` / `6000` | 每次自动召回的记录条数和字符数上限 |

旧版已弃用配置（`basicMemoryCommand`、`maxWorkers`、`repeatThreshold`、`checkpointSteps`、`longOutputTokens`）仍会被 Schema 接受并静默忽略，确保已有 profile 平滑升级。

### 隐私

所有数据以明文保存在本地。召回摘录会随正常请求发送给所选模型服务商，请勿保存凭据或私密对话。插件对自身经手的保存、归档、召回、删除（`forget`）以及引擎层 `screenOutbound` 调用执行凭据筛查，并在已配置 Betterleaks 扫描器故障时于到达存储层前 fail-closed 拦截；本插件**不拦截也不控制**宿主或其他工具的无关网络外发。远端执行宿主（SSH）直接拒绝读写且不触碰本地路径。Windows 上文件沿用目录 ACL，详见 [docs/windows-acceptance.md](docs/windows-acceptance.md)。

### 项目状态

- **已验证（`0.7.0-beta.6`）**：macOS arm64（离线）下真实 DeepSeek Harness `0.3.0-rc.2` 桌面运行时（headless Electron `44.11.5`、Node `24.22.3`）SQLite 与 Markdown 两套验收（每套 `37/37` 探针，含真实 CLI 反例校验、缺失状态 `STATE_REQUIRED` 只读拒绝、磁盘事实核验及隔离 profile `0.7.0-beta.1 -> 0.7.0-beta.6 -> 0.7.0-beta.1` 混合后端升级/回退流程）；全量离线单测 `132` 通过 / `0` 失败 / `4` 跳过（启用 `DSH_RELINK_BASELINE_DIR`，默认不设外置基线为 `129` 通过 / `7` 跳过）；未参与实现的独立子代理针对冻结 `.tgz` 与解包 `-source.zip` 完成 A–F 全矩阵对抗复验。详见 [docs/compatibility.md](docs/compatibility.md)。
- **尚未验证（`0.7.0-beta.6`）**：桌面 App GUI 窗口手动冷启动、Node `>=26.13.1`、Windows（含 2 项跳过的 PowerShell ACL 测试）、Linux 平台、真实跨卷文件系统（本轮仅演练注入 `EXDEV` 恢复分支）、离线本轮未运行真实外部 `Betterleaks 1.9.0` 与 `Basic Memory 0.23.2` 可执行文件（已验证内置规则与故障扫描器 fail-closed 行为）、不支持同目录原子 `link`/`rename` 的文件系统（以及无硬链文件系统下相对外部无锁编辑器的窄窗口），以及操作系统内核崩溃/突然掉电持久性（写入未调用 `fsync`）。

### 从 0.6.x（或 0.5.x）升级

既有 SQLite 数据库（`user_version` 1）与 Markdown 知识库原地读取，原有笔记零改写。注意 `0.7.0-beta.1` 默认关闭 `captureTaskRecords`、`recallTaskRecords` 与 `workflow_status`，并移除了 `team_start`、`team_wait` 与 `dsh-relink/legacy-stream-guard`。若从 `0.5.x`（`dsh-memory-team`）跨版本升级，请先卸载 `dsh-memory-team` 再安装 `dsh-relink`。完整步骤、回退边界与 `scripts/migrate.mjs` 说明见 [docs/migration.md](docs/migration.md)。

### 文档

以下文档为英文：

| 文档 | 内容 |
| --- | --- |
| [Architecture](docs/architecture.md) | 设计决策、`LocalEngine`、Worktree 作用域、同步机制与故障状态 |
| [Migration](docs/migration.md) | 从 `0.6.x` / `0.5.x` 升级、行为变更、回退与实测说明 |
| [Compatibility](docs/compatibility.md) | `0.7.0-beta.6` 支持版本与已验证 / 未验证矩阵 |
| [Benchmarks](docs/benchmarks.md) | `0.7.0-beta.1` vs `0.6.0-beta.2` 对比、DSH `0.3.0-rc.2` 宿主耗时与历史 0.6 基准 |
| [Windows acceptance](docs/windows-acceptance.md) | Windows 实机仍需完成的验收项 |
| [Slow-session notes](docs/slow-session-remedies.md) | 耗时分类的设计背景 |

### 开发

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm test
pnpm bench
```

测试基于官方 Harness `0.3.0-rc.2` 组件与模拟模型，不调用任何付费 API。设置 `BASIC_MEMORY_TEST_COMMAND`、`BETTERLEAKS_TEST_COMMAND` 或 `DSH_RELINK_BASELINE_DIR` 可启用真实外部工具与 `0.6.0-beta.2` 回退验证。`pnpm release:prepare` 构建并交叉校验 `.tgz` 与 `-source.zip` 发布对。

### 许可证

[MIT](LICENSE)。可选工具需另行安装并遵循各自许可证：Betterleaks（MIT）、Basic Memory（AGPL-3.0-or-later）。Obsidian 仅为可选编辑器，非项目依赖。
