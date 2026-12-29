# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.17] - 2026-12-29

- Restore Feishu application delivery to a verified internal chat alongside custom bot webhooks. Recheck membership and tenant for image uploads and messages.
- Share a review across signed branch and tag pushes for the same resolved change and scope. Preserve each source receipt.
- Reuse independent pinned source reads across verification plans while checking every finding again.

## [1.2.16] - 2026-12-29

- Batch pinned Git reads and share concurrent search pages. Give a busy alternate pool one brief retry after a timeout. Keep the full candidate verification and coverage checks.
- Check periodic audit citations against source-bound line IDs. Compare extraction results only with verified Wiki facts and stop replaying invalid settled shadow responses.
- Distinguish unscorable shadow failures and outstanding charges in issue triage. Preserve all failed jobs and unconfirmed costs.

## [1.2.15] - 2026-12-29

- Show elapsed time per review node, distinguish shadow work, and label failed queue jobs that need attention.
- Add opt-in finished-run compaction with resumable deletion. Backfill historical tool names and outcomes before dropping raw payloads. Keep reports, usage, recent activity, and background evidence.

## [1.2.14] - 2026-12-29

### Fixed

- Check both eligible accounts on knowledge comparison takeover after a budget-mode change. Only one matching released reservation allows recovery (#29).
- Keep Perforce network and ticket failures distinct in review and background issue cards.
- Check the latest submitted Perforce changelist or Subversion HEAD before refreshing skill summaries. Keep explicit trusted revisions and skip stale snapshots before model calls.
- Recover a terminated Linux ticket renewer after acquiring its file lock and verifying the marker identity. Other writers retain exclusive access.

## [1.2.13] - 2026-12-28

### Added

- Defer new CodeGraph builds when disk space is tight. Admin shows waiting jobs by workspace. Capacity checks resume automatically without consuming the retry allowance.

### Fixed

- Recover interrupted comparison checkpoints only with proof that the corresponding reservation was released before sending. Preserve prepared deliveries on pre-send interruption and keep first-poll warning times per Perforce binding across configuration reloads (#28).
- Look up the preceding Perforce submission in a recent range before searching the full history. Sparse streams retain their original baseline.
- Space out repeated rate limits without a provider recovery time. Workers sharing a subscription now persist the same pause across retries without increasing the send budget.
- Limit direct Perforce directory searches to the requested subtree, including paths ending in a slash. Overlap up to four independent reads when staging a submitted revision for CodeGraph.
- Share in-flight page reads across concurrent searches of the same submitted P4 snapshot and scope. Release cancelled batches without retaining partial file bodies.
- Account for CodeGraph timeouts under the existing retry limit and reject results returned after the deadline. Preserve the Perforce command failure code in background issue cards.

## [1.2.12] - 2026-12-28

### Added

- Admin now compares authorized workspace and project activity, tokens and storage. Live and replay timelines link tools, results and context changes. Event and queue rows separate execution, verified findings and delivery.
- Operators can search and reply to issue cards, review evidence in batches and enable automatic reconciliation by receipt type.
- Perforce bindings can check submitted changes with a durable watermark, bounded catch-up and admission shared with change hooks.
- Deployment retention has a preview and a verified cleanup step. Offline blob export supports recovery with an older reader.

### Fixed

- Defer unsent knowledge audits and comparisons when the budget account changes. Keep in-flight charges on the original ledger.
- Start comparison dispatch checkpoints after budget admission so an earlier exit or timeout can recover without reporting an uncertain charge.
- Protect leases, paid replies and event sequence gaps during retries. Check busy pool capacity before restoring large sessions and avoid repeated audit jobs on source failures.
- Keep delivery receipts consistent across policy changes, interrupted diagram uploads and retries. A partial review without findings no longer opens an empty managed ticket under the skip policy.
- Persist legacy imports, honor explicit model bindings and accept the supplied P4 trigger's machine key within its authorized workspaces.

## [1.2.11] - 2026-12-28

### Changed

- Knowledge maintenance, audits and knowledge comparison runs now use a separate
  ledger without a default monetary ceiling. Set `knowledge.budget_mode` to
  `shared` to apply the background spending limits. Model slots, provider
  limits and existing holds still apply. Admin shows the mode and receipts.

### Fixed

- Stop comparison requests with an uncertain charge after a lost worker or
  timeout. Reuse a saved reply when available without issuing a second request.

## [1.2.10] - 2026-12-28

### Fixed

- Compress large text and JSON objects before encryption when smaller. Existing objects retain their expiry and remain readable. Use a compatible storage reader on rollback after new writes.
- Report unavailable data storage through the readiness probe when free blocks or inodes run out.
- Show verified audit units and budget waits in Knowledge, with paginated details for large repositories.
- Accept exact line arrays during evidence correction and allow a verified fact to be reused by its matching evidence ID.

## [1.2.9] - 2026-12-28

### Changed

- IM and repository diagrams keep qualified function names, tables and fields by default. Select `diagram.labels: masked` per channel for aliases. The existing checks for sensitive labels still apply.

### Fixed

- Schedule outstanding checks from restored review results before running verification. Each requested check still counts toward the replan limit.
- Skip summary generation when retained messages alone exceed the input limit.
- Keep Feishu rejection code 19007 in automatic diagnostics so operators can check the bot status.
- Long sequences of context lookups can leave too little recent history for ACP to approve a summary. Pi now retains enough ordinary history alongside complete lookup batches when available.
- A timed-out Git push fetch now checks the original commit IDs once more when the delivery is still active. If they remain unavailable, the webhook reports HTTP 504. The admin ingress list shows elapsed time for new events.
- A tag that fails the revision check returns HTTP 409 after a single fetch. Review admission still retries concurrent configuration changes and write conflicts.

## [1.2.8] - 2026-12-27

### Fixed

- Keep timeline and draft expiry running while temporary knowledge waits for repository checks.
- Accept complete array replies in issue diagnosis. Reuse matching paid receipts for unchanged batches and record each batch with its audit history in one transaction.

## [1.2.7] - 2026-12-27

### Added

- Render review diagrams through the built-in output plugin. Inspect delivery hooks, performance, trials and diagram feedback in Admin.
- Offer automatic issue diagnosis through the configured feedback chain. Track recovered requests and pending charges independently, with an optional daily spending cap.

### Changed

- Show file and database revisions in Config. Filter issue cards by workspace, time and status.
- Increase the delay between consecutive resource deferrals for evaluations and shadow knowledge audits.

### Fixed

- Resolve concurrent branch and annotated tag pushes against the requested revision. Record authorized repository and event type on failure.
- Distinguish Feishu webhook rejections from ambiguous receipts without resending historical notifications.

## [1.2.6] - 2026-12-27

### Added

- Allow a deployment to exclude named branches from automatic push reviews across all workspaces.

### Fixed

- Switch to the next eligible model after a review request times out. Keep the original send limit and deadline.
- Commit a review node's reply reference and cost together. After a restart, reuse the reply and settle the same physical call once.
- Separate declined requests from unconfirmed costs in the ledger and review timeline. Show timeouts without inventing an HTTP status.

## [1.2.5] - 2026-12-27

### Fixed

- Allow a complete BillionContext summary to exceed the kernel's default 20,000 characters. Keep the minimum length, evidence checks and final session window checks.
- Match a verifier's extra root cause to a unique candidate only after reading both anchors. Preserve feedback attribution for reviews with only a primary reviewer.
- Keep managed issue history stable when another cause shares a finding's title and location. Preserve published feedback IDs.
- Keep earlier findings open when a partial or skipped review lacks evidence to resolve them.
- Record malformed or truncated shadow routing responses as unavailable. Avoid retrying the same unusable reply.
- Give queued review evaluations and knowledge maintenance a bounded execution window independent of lease renewal. Defer new calls when a full request and settlement no longer fit.
- Stop automatic evaluation and maintenance retries on uncertain charges, including jobs queued before the upgrade. Keep deferred calls out of first-send metrics.
- Bind a periodic knowledge audit decision to its cycle and source unit. A wiki change during takeover cannot turn an unresolved send into a fresh charge. Replaying a decision preserves later edits and deletions.
- Recheck maintenance configuration before sending a request after an administrator changes the active settings.
- Install Subversion for CI repository tests and build workspace packages before validating the documentation on a fresh runner.
- Accept a matching plugin key cutoff confirmed concurrently by a cleanup worker.
- Retry OS-assigned HTTP ports blocked by Fetch on Windows, including 1719, 1720 and 1723.

## [1.2.4] - 2026-12-27

### Fixed

- Validate parallel tool calls against the BillionContext kernel before restoring the original Pi entries for recall. Check the range before generating a summary and avoid paying repeatedly for an unchanged cut during the same execution.
- Reject blank review results with no findings, summary, or authorized skip. Match confirmations to individual root causes when multiple candidates share a location and title. Disambiguate their delivery and feedback IDs.
- Show which checks failed and which candidates lacked supporting reads or confirmation. Keep required checks blocking publication and show their failure reasons in Admin replay.
- Limit extra specialist selection to eligible review turns. Ignore tool requests returned during compaction and finalization.

## [1.2.3] - 2026-12-26

### Fixed

- Keep the original knowledge extraction trial when an audit resumes the same source unit. A changed expiry time or label set no longer fails the audit or schedules another trial. Recheck the original expiration time after budget admission.
- Let reviews with the same authorized base revision share a CodeGraph build even if their heads differ. Recheck access before reading the source and publishing the index.
- Preserve the last valid Pi checkpoint when a model request fails during automatic compaction. Reject incomplete legacy checkpoints without issuing a new request.

## [1.2.2] - 2026-12-26

### Fixed

- Wait for a busy fallback pool within the original review deadline. Release workspace slots during backoff, recheck shared cooldowns and preserve the send count on takeover.
- Account for private tool continuation data when selecting a compaction boundary without exposing the private payload to the summary.
- Reschedule compatible pre-catalog audit timers without sending a model request. Keep shadow evaluations pinned and reject changes to their authorization.

## [1.2.1] - 2026-12-26

### Added

- Admin views for live reviews, paged plugins and routes, model capacity, review feedback, audit progress and targeted recovery.
- Repository membership checks for signed feedback, reusable IM identity links and revocable read-only exceptions.
- Pinned Git integration sources, managed Perforce tickets and resumable evidence manifests for large changes.

### Changed

- Resolve input and output limits for each candidate using verified capabilities, explicit overrides and the available budget. Preserve existing overrides until an administrator confirms a change.
- Stream source evidence and checkpoint audit units individually. Revalidate complete JSON replies and reconcile uncertain charges before another attempt.

### Fixed

- Prevent duplicate correction and maintenance sends across interruption or recovery, reject inconsistent citations and protect feedback when access changes.

## [1.2.0] - 2026-12-26

### Added

- Named model chains, tiered routing, per-candidate reasoning and output settings, shared subscription pools and resumable background decisions.
- Config previews, explicit legacy migration, encrypted revisions, atomic activation across replicas, rollback and reset to file defaults.
- Feedback from verified IM replies and VCS mentions, low-confidence review, independent routing labels, weighted comparisons across five evaluation dimensions, issue tracking and audit views.
- Bilingual dashboard controls for inherited settings, model usage and costs, active subscriptions, review replay, plugin routes and repository search.

### Changed

- Reviews derive output capacity from the selected model, remaining context and budget. Truncated output can continue within the original execution limits.
- Required and high-risk checks can exceed the ordinary specialist count. A simple review may request additional enabled reviewers after required checks finish.
- The server requires explicit model bindings or an explicit endpoint. Existing untyped configuration records require administrator review before activation. See the [upgrade plan](docs/design/plugin-platform/v1.2-upgrade-plan.md).

### Fixed

- Retry counts survive lease changes. A pool-wide cooldown excludes affected bindings, while a single model failure can use another model in the same pool.
- Incomplete checks are identified in the report and notifications. Failed calls retain their own usage and jointly produced results appear under `mixed_fallback`.

## [1.1.0] - 2026-12-26

### Added

- **Admin Dashboard Login Gate & Persistent Sessions**: Unauthenticated `GET /` and `GET /admin` now render only the bilingual `#login-view` with zero leakage of plugin manifests, mounted routes, templates, workspace names, config generations, or runtime metrics. Added `POST /api/admin/login` (supports both `scrypt:<salt>:<hex>` and `sha256:<hex>` hashes, per-IP/user login failure throttling, redacted auth audit logs, and SHA-256-only session persistence in transactional `admin_sessions` with default 28,800s TTL configurable via `plugin_platform.admin.session_ttl_seconds` or `AICR_ADMIN_SESSION_TTL_SECONDS`), `POST /api/admin/logout`, `GET /api/admin/session`, `HttpOnly; SameSite=Lax; Path=/` cookies (auto-`Secure` over TLS or `X-Forwarded-Proto: https`), Same-Origin/CSRF checks for mutating cookie requests, and full Cookie + Bearer dual authentication across all `/api/admin/*` endpoints (including `/api/admin/runs*` and SSE streams).
- **Operational Observation APIs & Shared+Workspace Route Aggregation**: Added redacted `/api/admin/overview`, `/api/admin/workspaces`, `/api/admin/models` (provider bindings with credential env name & injected status only, never secret values, plus complex/simple slot chains), `/api/admin/events` (7-day retention sweep), `/api/admin/queue` with authorized dead-letter retry (`POST /api/admin/queue/:jobId/retry`) and cancellation (`POST /api/admin/queue/:jobId/cancel`), and `/api/admin/config/history`. Upgraded `GET /api/admin/routes` to aggregate both `shared` and `workspace` routes across authorized workspaces (`scope=all|workspace`).
- **Complete Bilingual Plugin Templates (0 MISMATCH)**: Added all 22 missing `zh-CN` prompt/template files across `plugins/knowledge/llm-wiki`, `plugins/policy/skills`, and `plugins/policy/specialists`, exported real manifest scanners (`listLlmWikiTemplates`, `listSkillPolicyTemplates`, `listSpecialistTemplates`, `listImRenderTemplates`), and eliminated hardcoded template parity stubs so `GET /api/admin/templates` dynamically reports `locales: ["zh-CN", "en"]` and `parityOk: true` with safe content previews.
- **Full 11-Tab Responsive Production Admin Console**: Upgraded `@aicr/dashboard` with a global top bar (authorized workspace selector, config baseline badge `File baseline (v1.0.0)` / `文件配置基线 (v1.0.0)` replacing `uninitialized`, in-place `zh-CN`/`en` switcher, user/role badge, sign-out) and 11 responsive tabs (Overview, Projects, Live & Replay, Events & Queue, Models, Plugins & Routes, Skills, Knowledge, Config with live preview/CAS publish/rollback, Templates with safe preview, Budget & Retention), verified with zero horizontal overflow at both desktop (`1440x900`) and narrow (`390x844`) viewports in Chromium.

### Fixed

- Fixed Node `--permission` ESM read-only allowlist in `@aicr/plugin-context-billion-context` so pnpm symlinked `node_modules` and `package.json` paths resolve cleanly inside the isolated context worker.
- Deduplicated default workspace lists in `@aicr/cli` and `@aicr/server` bootstrap and allowed `X-Forwarded-Proto: https` for reverse-proxied manual skill confirmations.

## [1.0.0] - 2026-12-25

### Breaking Changes

- Replaced the legacy monolith packages (`packages/{core,agents,llm,outputs,mcp-output,vcs,store,sandbox}`) and legacy `config.yaml` schema with the standalone plugin platform architecture (`plugin_platform`, `schema_version: "1.0.0"`). No legacy runtime compatibility layer is retained; legacy databases and histories are archived independently and imported read-only via the isolated offline `@aicr/runtime/migration` subpath (`aicr import-legacy`).
- Slimmed `packages/server` into a thin host (`bootstrap`, `http`, `workers`, `health`) with zero hardcoded platform routes. All external webhooks, IM callbacks, VCS hooks, model providers, knowledge stores, sandboxes, and outputs mount dynamically through `@aicr/plugin-host` and `@aicr/plugin-sdk`.

### Added

- Standalone `@aicr/plugin-sdk` (single package with explicit subpath exports, `zod`-only runtime dependency, zero Cordis/host type leakage) and `@aicr/plugin-host` (private Cordis adapter + Wire v1 isolated subprocess executor + lockfile/digest enforcement + dataset migration & 7-day unattended purge lifecycle).
- Lightweight DAG Graph orchestrator (`packages/runtime/src/graph`) with parallel specialists (all 9 roles + 4 targeted subagents), `waiting_retry` slot release, two-version plan revision with `reusedFrom` provenance, independent verification, blind root-cause joining, and shadow specialist isolation.
- Pi Coding Agent SDK 1.9.0 session execution (`plugins/engine/pi`) with single-retry scheduling, context compaction validation, three-segment prompt-cache diagnostics, cross-process checkpoint recovery, unpaired tool-call guards, and official `billion-context` session compression plugin (`delegate: false`).
- Unified SQLite (single-node without Redis) and PostgreSQL (multi-instance shared state/queue) transactional outbox, lease heartbeats, fence validation, and background budget ledger (30% cost / 25% concurrency / 0 default idle allowance).
- First-class LLM Wiki + CodeGraph multi-KB fusion (weighted RRF), unmerged temporary knowledge isolation & merge reverification, periodic partitioned repo audits, skill routing (75%/20%/5%/10% progressive disclosure + suggestion/draft-only self-improvement with HTTP `405` auto-apply block), and shared evaluation/canary optimization infrastructure.
- Split platform integration plugins (`github` with RS256 App JWT installation tokens & shared `/webhooks/github` routing, `gitea`, `gitlab`, `wecom`, `feishu`, `slack`, `discord`, `telegram`), `tgrep 1.2.7` indexed search plugin, controlled HTTP/script outputs with async reconciliation, official MCP `stdio` & Streamable HTTP connectors, and 9 runnable protocol samples (LDAP/SAML/OIDC/Langfuse/S3/RustFS/restricted process sandbox/SAG2/GraphRAG).
- Bilingual (`zh-CN`/`en`) browser-only Admin Dashboard (`packages/dashboard`) implementing live execution details, two-version plan replay, skill routing comparison, knowledge comparison, config preview/publish/rollback, and 7-day detail retention (`410`).

### Fixed

- Normalized versioned OpenAI-compatible (`/v1`, `/paas/v4`) and Anthropic base URLs without doubling version path segments.
- Fixed container startup defaults (`--data-dir /app/data --host 0.0.0.0 --port 8080`), Git cross-UID `safe.directory` & missing-commit `origin` fetch, and `deploy/deploy.sh` model catalog LFS snapshot path.

## [0.7.0]

### Added

- The Admin routing and code-search panels use persistent minute and hour rollups on SQLite and PostgreSQL. Prometheus and OTLP can export from the same source.
- Routing quality shows why classifier input was incomplete, including when evaluation sampling is disabled.
- The Agent Improvement Loop records model interruptions, repeated evidence retrieval and per-channel publication outcomes. Resolved items can reopen when verified evidence shows recurrence in the applicable scope.

### Fixed

- Redis workers renew locks during long jobs and recover expired claims when a worker exits. IM reviews reuse the durable request when another process takes over.
- Built-in review routing preserves valid terminal assessments. Admin issue status badges fit on one line in the Chinese narrow layout.

## [0.6.0]

### Added

- Built-in Agent review orchestration with tiered model routing and persistent evaluation records. Tiered reviews enable evaluation by default and sample eligible decisions at 100% unless configured otherwise. The daily comparison budget remains separately configurable.
- Browser language detection and language selection in the Admin dashboard. Code search metrics include exact snapshot reuse, incremental build coverage, and index validation and quarantine counts.
- Optional cross-revision tgrep indexing on supported Linux hosts. Each review keeps a fixed-revision snapshot, and incremental builds default to off.

### Fixed

- Managed code search detects structural index failures independently of query-plan sampling and withholds results from an invalid index.
- The CLI reads its reported version from its package manifest.

## [0.5.0]

### Added

- OpenCode v2 support (`@opencode/cli`). The adapter reads the CLI major version from `opencode --version` in the target sandbox with run-local HOME and XDG directories and threads the resolved contract through isolation, bundle materialization, and command generation. v2 runs `opencode run --format json --standalone --auto --model provider/model#variant`, declares protocol-appropriate model `variants` so configured reasoning efforts avoid `VariantUnavailableError`, keeps `aicr-output` MCP tools directly callable, disables web search and automations, omits unsupported legacy fields (including boolean `interleaved`), and disables background `models.dev` refreshes and file watching on one-shot runs. v2 runs are also isolated from the host: `PWD` is pinned to the bundle, the bundle config is passed explicitly with project discovery disabled, and the combined `AGENTS.md` is mirrored into the run's isolated config directory, so OpenCode v2 no longer pulls config, skills or plugins from ancestor directories of the agent directory.
- Persistent per-workspace `tgrep` code search index cache (`<instanceRoot>/.tgrep-cache/`, read-only mounted into container sandboxes) and the `aicr.search_code` tool across native MCP and direct-LLM follow-up paths, with automatic fallback to `rg` when indexing is unavailable.
- The offline models.dev snapshot now contains 326 providers and 10182 models and includes GLM-5.4, suggested by the Zhipu and Z.AI GLM Coding Plan presets. Provider presets also update recommended models for Kimi Code, Kimi Open Platform (`kimi-k3.1-pro*`), Alibaba Cloud Model Studio / Token Plan (`qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, `kimi-k2.7-code`, `glm-5.3`, `deepseek-v4-pro`, `deepseek-v4.1-flash`), Tencent Token Plan / TokenHub (`hy4`), and DeepSeek (`deepseek-flash`).

### Changed

- Updated workspace dependencies to the latest compatible releases, including Playwright 1.65.1, Vitest 5.1.1, ESLint 10.15, typescript-eslint 8.74, Astro 7.4.13, Starlight 0.43.1, better-sqlite3 13.2, undici 8.13.1 and `@slack/socket-mode` 3.2, and refreshed pinned runtime-image CLI tools (`kubectl` v1.37 source, `yq` v4.54.3, `dust`, `xh`, `doggo`, `jaq`, `difftastic`, `ouch`, `watchexec`, and `tgrep` v1.2.7). TypeScript remains at 6.0.3 because the typescript-eslint and `@astrojs/check` peer ranges exclude 7.x. Run `pnpm exec playwright install chromium` once after pulling this change; the upgraded Playwright pins a new browser revision.

### Fixed

- OpenCode probes now use each run's writable sandbox directories. Docker and
  Podman attach stdin when sending a review prompt, and explicit OpenCode
  reasoning effort takes precedence over the model default.
- OpenCode / Kilo non-zero exits now always extract the JSON stream's last `error` event (retaining OpenCode v2 `error.type` and bounded `error.response.body`) even when `stderr` carries warnings, fall back to bounded plain-text `stdout` when both are empty, preserve context-overflow detection, and trigger model-chain fallback on durable OpenCode v2 quota/budget error types (`provider.quota`, `provider.budget-limit`, `provider.free-limit`, `provider.go-limit`, etc.).
- Review orchestration now continues context verification across model fallback, fixes managed-issue source verification and WeCom recovery, and avoids `Premature close` and MSYS/BSD `tar -C` path-parsing failures during `tgrep` cache archive extraction.

## [0.4.0]

### Fixed

- Slack, Discord and Telegram callbacks return a sanitized HTTP 409 when a delivery key is reused with different content instead of acknowledging it as a duplicate. Telegram enforces safe-integer IDs and preserves multiline command rejection; Discord snowflakes remain exact strings.
- Slack Socket Mode bounds the full handshake through verified `hello`, stops stale transports before reconnecting, drains pending handshakes, and sends an empty ACK after durable admission when response payloads are unsupported.
- Legacy and versioned reply outbox sends use owner/fence checks before POST, reject stale workers after lease expiry, retain uncertain outcomes, use credentials from the final config generation, retry pre-send failures, and emit notifications for retry-exhausted terminal states. PostgreSQL status lookups are cancellable, and GitLab `web_url` receipts survive journal recovery.
- Slack and Telegram preserve balanced link parentheses, multi-backtick code tokens, uppercase HTTP schemes and Slack blockquotes during conversion and truncation. Managed consolidated issue bodies have a 65,536-unit budget with staged resolved-detail reduction and grapheme-safe excerpts; required fingerprint overflow fails before publication or closure.
- Problem-resolution rejects valid verdicts duplicated by invalid entries in either order and includes initial and confirmation triage calls in the review's cumulative model budget. Zod 4 config parsing preserves nested defaults and rejects custom prototypes and explicit `__proto__` keys.
- Git fetch no longer invokes the system credential helper when the adapter already supplies a token, preventing Git for Windows' interactive helper selector from blocking the run before agent startup. Repositories that rely on helper-provided credentials retain the existing behavior.

- Docs site dev/preview servers now bind `127.0.0.1` instead of `localhost`: on hosts where the resolver returns `::1` first, the default produced an IPv6-only `[::1]` listener that was unreachable wherever the IPv6 loopback is broken, so the printed `http://localhost:4321` URL never opened.

### Changed

- Updated workspace dependencies to the latest compatible releases, including Zod 4, Undici 8, OpenTelemetry 0.300 and Astro 7.4. TypeScript remains at 6.0.3 because the current typescript-eslint peer range excludes 6.1 and 7.x. Node.js is now `>=22.23.4`; the root `packageManager` again pins pnpm 10.20.0 to match CI and the deployment image.
- Refreshed the offline models.dev snapshot to 230 providers and 8888 models. The Kimi Coding preset now resolves through `kimi-code-plan-cn` after the upstream provider split, preserving existing model IDs and endpoint behavior.

- Docs site wide-screen layout: content column cap raised from 45rem to 96rem on docs pages and 120rem on the splash landing page so 2.5K/4K viewports are used, while running text stays capped at a 62ch prose measure (~62 Latin / ~39 CJK characters per line, within WCAG 1.4.8); tables, code blocks, and card grids keep the full column width, and full-width component boxes (Aside/Card/LinkCard) let their inner text fill the frame. The previous full-bleed experiment (100% width plus root font-size scaling) produced ~229-character lines at 2560px and is removed. Landing pages no longer duplicate the site title in the browser tab (`Home | AICodeReviewer` / `首页 | AICodeReviewer`).

## [0.3.0]

### Added

- Auto-commit batch per-target publication recovery: the `publication_pending` checkpoint now carries the analysis payload plus per-channel receipts (`pending`/`published`/`failed`/`unknown`), so a resumed batch skips LLM/analysis, never re-calls channels with a confirmed `published` receipt, and only retries unfinished channels. Payload exceeding the checkpoint size cap degrades to full replay. The admin batches API returns each batch's `publications` receipts for operator inspection.
- Config-example test sweep: every `yaml` code block in docs matching a config namespace is schema-validated, plus negative tests for type errors, unknown keys, forbidden keys, and trigger reference validation.
- De-AI writing guidance for repository prose consolidated in `.agents/skills/ai-agent-maintenance/references/writing-guidance.md` (current-version-only statements, bilingual banned-word lists, sentence and structure rules); `docs-writing-style` and the bilingual site validator now point there.

### Fixed

- Publication recovery now fences each channel, persists receipts before continuing, retains analysis usage/cost, and keeps failures across later messages. Redis preserves checkpoint arrays; overflow removes stale snapshots and corrupt payloads fail closed. Config-example discovery no longer silently skips malformed YAML or mixed known/unknown root keys.
- Publish image workflow now creates the gitignored `deploy/docker-static` placeholder before the Docker build (mirroring `deploy.sh`), fixing tag builds that failed with `"/deploy/docker-static": not found`.
- Vitest `testTimeout` raised to 15s: live-service suites exceeded the 5s default under full-suite worker load on many-core hosts, causing rotating flakes that passed standalone.
- Timing-sensitive tests use fake timers or event gates instead of wall-clock sleeps: LLM gateway backoff/give-up cases assert exact timer ticks; runtime-config drain cases advance the fake 25ms poll loop; the stale-run-dir overlap case holds the first spawn until the second spawn call; the SQLite lock-TTL reclaim case advances the fake clock past the TTL; native sandbox kill cases wait for the grandchild's first heartbeat before the timeout cascade; the replica process matrix reaps orphaned postgres `--forkchild` workers after a forced kill and retries same-datadir restarts on the transient "pre-existing shared memory block is still in use" error (500ms interval, 60s deadline).

## [0.2.0]

### Added

- `aicr.get_review_commits` and `aicr.get_review_context`: host-backed Git/SVN/P4 review queries, per-commit files/diffs, paginated file unions, optional authors and fork source/target metadata; native MCP state and JSON/stream follow-up paths share the implementation.
- `review.pull_request.include_target_branches`: receive-side target (base) branch allowlist for PR/MR analysis, layered global → workspace defaults → instance with wholesale replacement (`[]` clears back to all branches). `ReviewEvent` gains `targetBranch`, mapped from Gitea/GitHub `pull_request.base.ref`, GitLab `target_branch`, and comment-command PR-detail `base.ref`; PRs/MRs targeting unlisted branches are ignored at receive time (webhook log decision `ignored`, reason `target_branch_not_watched`) with no run produced, events with an unknown target branch fail open, and push/issue/manual flows are never filtered.
- `review.auto_commit.include_branches`: receive-side branch allowlist for automatic commit events (push / P4 change-commit / SVN post-commit), layered global → workspace defaults → instance with wholesale replacement (`[]` clears back to all branches). Pushes to unlisted branches are ignored before receipt persistence (webhook log decision `ignored`, reason `branch_not_watched`); PR/MR/comment flows are unaffected and branchless P4/SVN hooks bypass the filter. The resolved list stays out of `policyVersion`, so sealed receipts remain valid.
- Dashboard Live tab: responsive worker cards with task/run identity, revision, phase, model, start/elapsed time, tokens, cache hit/miss/write counts, requests, retries/fallbacks, cost, and usage update time. Kilo/OpenCode and pi/omp report completed turns through advisory sandbox stdout callbacks. Refresh defaults to manual; optional polling is serialized, pauses when hidden, and marks failed snapshots stale. Execution IDs isolate overlapping attempts.
- Run VCS stamp: `review_runs` gains `vcs_kind` and `head_committed_at` (migration `009_review_run_vcs_stamp`); the orchestrator resolves the head commit time via the new advisory `VcsAdapter.fetchRevisionCommittedAt` (git `git log --format=%cI`, svn `svn log --xml`, p4 `p4 -ztag describe -s`), and the Overview recent-activity and Runs tables show branch + short revision (git short sha, SVN `r<N>`, P4 `CL <N>`) + commit time.
- GitLab webhook branch mapping: push events map `ref` to `ReviewEvent.branch` and merge-request events map `object_attributes.source_branch`.
- **M16**: `review.pull_request.schedule` — optional weekly execution window for PR/MR analysis (including comment review commands), same shape as `review.auto_commit.schedule`, resolved across global/defaults/instance layers with wholesale replacement; falls back to the resolved auto-commit schedule when unset at all layers.
- **M16**: Persistent deferral registry (`ReviewDeferralManager` + `review_deferrals` store table, migration `008`): webhook events arriving outside the execution window are persisted by dedup key and resume after a restart (claimed rows reset to pending); without the observability store deferrals fall back to in-process memory timers.
- **M16**: Deferred comment review commands now post a reply on the PR/MR stating the scheduled start time (`bypassNoProblemsPolicy`, once per deferral).
- **M16**: Webhook event log (`webhook_events` store table, migration `007`, retention 100) recorded across all webhook processors with dispositions (processed/deferred/deduplicated/rejected/ignored/error), exposed via `GET /api/admin/events` and a new Dashboard Events tab (20 per page).
- **M16**: Dashboard Overview recent-activity table gains a Tokens column (total tokens + cache hit rate).
- **M8**: OTel OTLP HTTP trace exporter configuration in `@aicr/core` (`createOtelSdk` reads `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`).
- **M8**: Prometheus metrics endpoint (`/metrics`) with counters (`aicr_reviews_total`, `aicr_reviews_skipped_total`, `aicr_reviews_failed_total`, `aicr_problems_total`) and histogram (`aicr_review_duration_seconds`).
- **M8**: Run snapshot persistence to `runs/<run_id>/run.json` via `saveRunSnapshot`, configurable through `ServerAppOptions.runsDir`.
- **M9**: `docker_socket` factory test confirming it maps to the docker backend implementation.
- **M9**: `k8s_pod` and `firecracker` sandbox backend skeletons with descriptive error messages.
- **Docs**: Podman rootless `invalid internal status` troubleshooting guide in `docs/podman.md`.
- **Docs**: Test environment isolation guidelines in `development/README.md`.
- **M9**: Sandbox backend capability matrix documented in `docs/ai/architecture.md` §3.8.1 (`native`, `docker`, `podman`, `docker_socket`, `k8s_pod`, `firecracker`).
- **M9**: `docker_socket` configuration example added to `example/README.md`.
- **M9**: Release checklist created at `docs/ai/milestones/M9-checklist.md`.
- **M5**: Kilo Code end-to-end acceptance verified via production log analysis (agent sandbox execution, MCP state file read, stdout stream parsing, structured output conversion all confirmed working).
- **M6**: GitHub production e2e verified (`github-atframework` / `github-owent` triggers running, auto-created issues and PR analysis records confirmed).
- **M8**: OTel SDK now wired into `aicr serve` command; starts automatically when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **M8**: `aicr eval` CLI command added — runs evaluation benchmarks from `eval/` directory JSON fixtures against configured LLM, outputs structured pass/fail summary.
- **M8**: Baseline eval fixture `eval/baseline-sql-injection.json` added as a seed test case.
- **M8**: Eval fixtures expanded to 6 total covering security (SQL injection, hardcoded secrets), correctness (null dereference, silenced errors), style (naming convention), and performance (N+1 query pattern).
- **M7**: `review.output_language` now injected into the review task context as `Output language: <lang>` directive when set to a non-English value (`packages/server/src/review-orchestrator.ts`, `packages/server/src/bootstrap.ts`).
- **M7**: Barrel export tests added for `@aicr/core`, `@aicr/cli`, `@aicr/server`, `@aicr/llm`, `@aicr/vcs`, `@aicr/outputs`, `@aicr/mcp-output`, `@aicr/store` (each package now has `test/index.test.ts` verifying exports per AGENTS.md pitfall #10).
- **M9**: `deploy/deploy.sh` now includes `--storage-driver=overlay` on all `podman` commands and a preflight `podman system migrate` check (addresses rootless Podman 5.x storage corruption).
- **M9**: `.dockerignore` added to reduce Docker build context size.
- **M9**: `deploy.sh` converted to use environment-variable overrides (`AICR_DEPLOY_DIR`, `AICR_IMAGE_NAME`, `AICR_HOST_PORT`, `AICR_CONTAINER_NAME`, `AICR_ENGINE`) instead of hardcoded paths.
- **M9**: `deploy/Caddyfile.example` added as a sample reverse proxy configuration for TLS termination.
- **M9**: `deploy/Dockerfile` now copies `sandbox` and `eval` node_modules for forward compatibility.
- **Docs**: `example/README.md` P4 authentication table row corrected — P4 uses server API key, not webhook HMAC.
- **Docs**: `example/.env.sample` updated with missing env vars (`AICR_WORKSPACE_API_KEY`, GitHub multi-profile, Feishu issue notification).
- **Docs**: `example/config.yaml` queue section updated with commented `rate_limit`, `retry`, `dead_letter` examples.
- **Docs**: `.agents/skills/remote-deployment/SKILL.md` env var names aligned with `example/.env.sample`.

### Changed

- **M16**: Execution-window deferrals (the M15 in-memory behavior) are now persisted when the observability store is configured, so deferred PR/MR events survive restarts and never resume earlier than the next allowed instant; the comment-command deferral notice is posted once per deferral.
- **Repo**: `packages/llm/assets/models-dev.json` is now tracked via Git LFS (`.gitattributes` + history rewrite); fresh clones require `git lfs` installed.
- **M5**: `Plan.md` current execution package updated to reflect actual delivery status (runtime bundle, MCP config injection, agent repair, MCP state file reading marked delivered).
- **Plan**: `Plan.md` milestone table updated: M5→基本完成, M6→部分完成 (GitHub e2e 验收, GitLab/SVN→Backlog), M8→大部分完成 (OTel 接入, eval CLI 添加), M9→进行中. Low-priority items moved to explicit Backlog section.
- **Docs**: `Note.md` moved to `development/README.md`; all references updated across skills and docs.
- **Skill**: `.agents/skills/remote-deployment/SKILL.md` stripped of hardcoded deployment targets (IP, ports, directories, domains); values replaced with placeholders. Concrete environment info lives in `development/README.md`.

### Fixed

- GitHub/Gitea managed issues resolve head-commit authors before the retained push pusher, including automatic Git batches with only name/email metadata. Fixed Gitea's `/git/commits/{sha}` lookup and empty webhook usernames, preserved email blacklists, and cached concurrent lookups. Creation retries without assignees only for explicit 422 assignment validation errors. GitLab issue creation/assignment remains unimplemented (`gitlab_mr_review` publishes discussions/notes).
- Dashboard lands on the Overview tab again instead of the Live worker view; Live is now the second tab and only polls while selected.
- GitLab `Push Hook`/`git_push` now use automatic commit branch filtering and receipt persistence; all-zero branch creation/deletion ranges are ignored consistently across Git providers. PR webhooks reject malformed `base.ref` values instead of treating them as unknown targets. Configuration example checks now include standalone PR policies.
- **M15**: `review.auto_commit.schedule` now also gates asynchronous PR/MR, issue, and comment processing. Previously only automatic-commit batches were window-gated, so PR events ran immediately at any hour (observed in production: a `pull_request` run executed 13:54–14:31 inside a configured 13:40–18:00 gap). Outside the windows the first attempt and every retry now defer to the next allowed instant, logged as `trigger processing deferred by execution window`; deferral is in-memory like the rest of the async trigger path.
- **M8**: Prometheus review duration histogram now keeps cumulative bucket/sum/count values while bounding only the raw duration sample buffer.
- **M15**: Auto-commit metadata expansion for git receipts failed terminally in production (`EACCES: permission denied, rmdir '/app'`). The scheduler's metadata adapter cloned into the process working directory (read-only `/app` inside the runtime image) instead of the per-workspace source root, fetched only once per cached adapter, and never resolved GitHub App installation tokens. The adapter now clones under `workspaces/<workspaceId>/source/<repo>`, re-fetches every sync (`alwaysFetch`), and re-resolves tokens per sync (`tokenProvider`). The scheduler adapter cache is additionally keyed by workspaceId so two workspaces watching the same repo never share a clone directory. Affected production receipts can be recovered by clearing `metadata_terminal_error`/`metadata_attempts` so the scheduler re-expands them.
- **M8**: Inline webhook review processing now records metrics and persists run snapshots consistently with async processing.
- **M9**: Podman `invalid internal status` root cause identified and fixed on production server (`podman --storage-driver=overlay system migrate`).
- **M8**: `EvalUnexpectedProblem` missing `category` field in eval package interface.
- **M8**: Eval `runEval` missing/unexpected problem matching now symmetrically checks `file + line + severity + category + messagePattern`.
- **M8**: Eval `messagePattern` interface field now actually used in matching logic (RegExp and string support).

## [0.1.0]

### Added

- Initial AICR monorepo with workspace packages: `@aicr/core`, `@aicr/cli`, `@aicr/server`, `@aicr/llm`, `@aicr/vcs`, `@aicr/outputs`, `@aicr/sandbox`, `@aicr/agents`, `@aicr/store`, `@aicr/mcp-output`, `@aicr/eval`.
- Review orchestration pipeline: VCS adapter → prompt preparation → LLM gateway → output collector → publisher dispatch.
- Multi-provider LLM gateway with bounded retry, fallback chain, and budget controls.
- VCS adapters: Git, Perforce (P4), Gitea webhook.
- Output channels: Gitea PR review, GitHub PR review, GitLab MR review, Gitea/GitHub problem issues, Feishu/WeCom IM bots.
- Agent runtime bundle with Kilo Code adapter and native MCP tool manifest.
- Sandbox backends: native, docker, podman.
- Config schema with Zod validation, workspace instances, and channel routing.
- Review deduplication and async queue support (in-memory, Redis).
- Structured logging with pino and secret scrubber.

[Unreleased]: https://github.com/atframework/AICodeReviewer/compare/v1.2.12...HEAD
[1.2.12]: https://github.com/atframework/AICodeReviewer/compare/v1.2.11...v1.2.12
[1.2.11]: https://github.com/atframework/AICodeReviewer/compare/v1.2.10...v1.2.11
[1.2.10]: https://github.com/atframework/AICodeReviewer/compare/v1.2.9...v1.2.10
[1.2.9]: https://github.com/atframework/AICodeReviewer/compare/v1.2.8...v1.2.9
[1.2.8]: https://github.com/atframework/AICodeReviewer/compare/v1.2.7...v1.2.8
[1.2.7]: https://github.com/atframework/AICodeReviewer/compare/v1.2.6...v1.2.7
[1.2.6]: https://github.com/atframework/AICodeReviewer/compare/v1.2.5...v1.2.6
[1.2.5]: https://github.com/atframework/AICodeReviewer/compare/v1.2.4...v1.2.5
[1.2.4]: https://github.com/atframework/AICodeReviewer/compare/v1.2.3...v1.2.4
[1.2.3]: https://github.com/atframework/AICodeReviewer/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/atframework/AICodeReviewer/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/atframework/AICodeReviewer/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/atframework/AICodeReviewer/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/atframework/AICodeReviewer/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/atframework/AICodeReviewer/compare/v0.7.0...v1.0.0
[0.1.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.1.0
[0.2.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.2.0
[0.3.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.3.0
[0.4.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.4.0
[0.5.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.5.0
[0.6.0]: https://github.com/atframework/AICodeReviewer/releases/tag/v0.6.0
[0.7.0]: https://github.com/atframework/AICodeReviewer/compare/v0.6.0...v0.7.0
