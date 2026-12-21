---
title: Dashboard and logs
description: Enable the admin dashboard, navigate it, read /metrics, and find run logs and snapshots.
---

AICR ships a built-in admin dashboard and a Prometheus metrics
endpoint. The dashboard pairs observability (statistics, live runs, events)
with configuration management (the **Config** tab) and complements an
external time-series system when you have one. This page expands on the
[Quick start](/en/start/quick-start/) health check with how to enable admin
login, navigate the dashboard, read `/metrics`, and locate run logs and
snapshots.

## Enabling admin login

The dashboard has a separate super-admin login that is **independent** of
webhook HMAC and trigger API keys. Set the admin env vars to turn it on:

```bash
# .env
AICR_ADMIN_USERNAME=admin
AICR_ADMIN_PASSWORD=<strong-password>
# Or use a hash instead of the raw password (takes precedence):
# AICR_ADMIN_PASSWORD_HASH=sha256:<hex>
```

Corresponding config (defaults shown):

```yaml
admin:
  username_env: AICR_ADMIN_USERNAME
  password_env: AICR_ADMIN_PASSWORD
  password_hash_env: AICR_ADMIN_PASSWORD_HASH   # optional, takes precedence
  session_ttl_seconds: 86400                      # 24 hours is the default; the field unit is seconds, not minutes
```

:::note[Use `session_ttl_seconds`, not minutes]
The session TTL field is `session_ttl_seconds` (default `86400` = 24 hours).
A `session_ttl_minutes` field is silently ignored. Password comparison uses
a fixed-length SHA-256 digest and `timingSafeEqual`; the server never prints
or persists the raw password.
:::

When admin auth is configured, AICR initializes the statistics store selected by
`storage.database.kind`: SQLite uses `storage.database.sqlite.path` (default
`/app/data/aicr.sqlite`); PostgreSQL uses the URL named by
`storage.database.postgres.url_env`. The Config API can remain available when
statistics initialization fails, provided its own configuration store is available.

## Navigating the dashboard

The English browser title and page heading are **AICodeReviewer Admin**.
The Admin UI uses the first supported language in the browser's preference list,
with English as the fallback. Choose **Language** before or after signing in to
save a preference in this browser, or choose **Browser language** to follow the
browser again. The dashboard supports English, Simplified Chinese, Traditional
Chinese, Japanese, Korean, Spanish, French, German, and Brazilian Portuguese.
Configuration field descriptions and server diagnostics may appear in English.

Config editors are visible only on their current page. Switching Config subpages closes clean
or read-only drawers; dirty drawers require discarding changes or cancelling the
switch. Switching a top-level tab hides the editor and preserves its draft.
Literal credentials use password inputs: leave a stored value untouched to keep
it, enter a replacement, or choose **Clear stored value** to remove it. Search
credential rows let you choose an environment variable or a literal value.

Visit `http://<aicr-host>:8080/dashboard` (or `/`). Even before admin env is
configured, the route returns the dashboard shell with a setup-required
prompt instead of a 404; if `path_prefix` is set, the root paths redirect to
the prefixed entry.

After logging in, the dashboard lands on the **Overview** tab and provides these top-level tabs:

- **Overview** — the landing tab: total reviews, success/failure/skip counts, runs that found
  problems, total problems, issues created, code analyzed, LLM requests,
  input/output/total tokens, prompt cache hit rate with the hit/miss token
  split, estimated cost, average duration. A time-window
  selector switches between today / this week / this month / all (all in
  UTC). The Recent activity table includes the same per-run token total,
  cache hit/miss split, and hit rate as the Runs tab, plus the branch and
  short revision with the commit time.
- **Live** — analyses running right now in this server process. Responsive cards show
  the worker slot, run ID, task title, attempt, workspace/trigger/repo, branch and revision (git short sha,
  SVN `r<N>`, P4 `CL <N>`; hover for the full revision) with the commit time
  when resolved, the model and agent, the phase (preparing → analyzing →
  publishing), the start time with a live elapsed counter, cumulative tokens
  with input/output and cache hit/miss/write counts (or `~N est. prompt` when
  usage is unavailable), cache hit rate, LLM request count, retry/fallback counts,
  estimated cost, and the usage update time. Worker numbers identify active
  analysis slots in this process; a released slot can serve a later run.
  Kilo/OpenCode and pi/oh-my-pi update usage after each completed model turn;
  other agents and direct LLM calls update when the invocation finishes.
  Entries disappear when an execution
  settles or the server restarts. A Refresh button reloads on demand, and the
  auto-refresh selector (default **Off (manual)**) polls every 5/15/30/60
  seconds after the previous request finishes. Polling pauses outside the Live
  tab and while the browser page is hidden; logout resets it to manual.
  A failed refresh labels retained data as stale.
- **Projects** — per-project aggregates (`workspaceId + triggerName +
  repoRef`): review/success/failure/skip counts, problem totals, issues
  created, files changed, lines added/deleted, LLM requests, tokens, cache-hit
  tokens and hit rate, cost, average duration. Soft-deleted projects stay
  visible during their grace period and are flagged `isActive`.
- **Providers** — per-provider+model aggregates: request count, input/output
  tokens, cache-hit tokens and hit rate, cost, retry/fallback/failure counts,
  average latency.
- **Routing quality** — deployment-wide or per-workspace strategy counts, sample coverage, misrouting estimates, and background comparison costs.
- **Code search** — tgrep snapshot hit/miss rates, query outcomes, latency, incremental build metrics, and cache inventory.
- **Improvement** shows library capacity, separate counts for open, reopened, resolved, closed and withdrawn cards, and the diagnostic backlog. Filter by library, status, component or keyword. Open **Details** to inspect samples, causes, checks and prior decisions. With the loop enabled and a retained exported task, operators can mark a fix, close for insufficient evidence or withdraw a card. Saved reports remain readable when the loop is disabled.
- **Runs** — retained run details, fetched 20 at a time with Prev/Next. Each row
  shows real token usage when captured: total tokens with the cache-hit and
  non-cached input split and the hit rate; `—` when the run reported no
  parseable usage. The Revision column shows the branch, the short revision,
  and the commit time when the VCS adapter could resolve it.
- **Events** — retained received webhook/trigger events, fetched 20
  at a time. Each row shows the receipt-time decision: `executed` (execution
  accepted), `queued`/`duplicate` (auto-commit receipt), `deferred`
  (execution window, with the scheduled resume instant), `deduplicated`
  (merged into a pending re-review), `ignored` (label, unsupported event, or
  unconfigured repository), or `rejected` (bad signature, invalid payload,
  missing configuration), with the reason and details such as matched labels
  or the receipt id.

- **Config** — database configuration, field sources, routing preview and version
  history. Enable `config_sources.database.enabled` to use configuration management.

Events labels `queued` as **queued at receipt**, `executed` as **execution
accepted**, and `deferred` as **deferred at receipt**, with neutral badges.
The API retains the original decision values. Completed work can still have a
`queued` receipt; batch execution does not update that admission decision.
Queue shows current batch states, while Live shows a snapshot of running analyses.
The admin batches API exposes per-channel `publications` receipts while publication
is pending. Recovery with a valid saved payload skips analysis and confirmed
channels, retaining the original model usage and cost. Partial or uncertain writes
can duplicate messages on retry. Legacy or oversized checkpoints replay fully;
corrupt recovery data stops execution. Receipt `attempts` counts executor attempts,
not individual HTTP calls. Completed checkpoints retain local accounting only.
Refresh Live or enable auto-refresh before comparing its count with current work.
A new Recent Runs entry appears after its review result is stored. If none
appears, inspect receipt members, batch and stream state in the configured
auto-commit store, including execution windows and retry times. An unreadable
pinned configuration snapshot can prevent receipt expansion. A successful health
check or an old receipt decision alone does not establish queue progress.

Usage is aggregated across the complete review run, including the initial model
call, context or format-repair calls, and any final direct-LLM fallback. For
Kilo, each `step_finish` model turn counts as one request. The locally estimated
prompt size is kept separate and is shown only when real usage was unavailable;
it is never mixed into provider token totals.

With persistent SQLite or PostgreSQL, the built-in agent also records each
model request in the business database, scoped to the workspace and review run.
A rejected or interrupted request can have unknown usage. A request cancelled
before transport starts is recorded as unsent if it was already reserved. The
ledger ages out using the Recent Runs retention period. The dashboard still
uses the completed-run totals described above.

Cached tokens are part of the input total: the hit rate is
`cached tokens / input tokens`, and the non-cached input is
`input - cached - cache-write` tokens. The rate shows `—` until a provider
reports usage with a non-zero input.

The Projects and Providers tabs each call their own time-windowed API
(`GET /api/admin/stats/projects?since=` and `.../providers?since=`). The Runs
tab uses `GET /api/admin/runs?limit=20&page=1`; Events and Queue use the same
server-side paging contract. Recent Runs and Events retain up to 2000 entries
by default, and Queue retains 1000 terminal batches, each for at most six calendar
months. Configure count and age independently under
[`storage.retention`](/en/configuration/storage/#storageretention). Cleanup keeps
aggregate statistics and protects active/retrying Queue work.
The Live tab polls `GET /api/admin/runs/live`, which reads an
in-memory registry of the current process. Completed runs are available in
Recent Runs, subject to its retention limit. The dashboard queries real-time aggregation
as the source of truth.

On an active built-in review, choose **Send input** in Live to steer the next
turn or queue a follow-up after the current work. If delivery is unconfirmed,
retry the same message to check the original request. The control applies to
the displayed execution.

Branch, revision, and commit time come from the run's VCS stamp: the branch
travels with the webhook event; the analyzed head revision and VCS family
come from the adapter's resolved range and kind. The commit time is resolved
best-effort by the VCS adapter after the scoped fetch (`git log`, `svn log`,
or `p4 describe`). Git uses the committer date; SVN uses `svn:date`; P4 shows
the submit time only for submitted changelists. Times display in the browser's
local timezone. Unavailable commit times show `—`; legacy or unknown VCS kinds
retain the full revision without guessing a hash format.

## Managing configuration

The Config editor's JavaScript loads on first activation. Each configuration page
then requests its own records, field values and reference options. Provider presets,
built-in templates, built-in prompts and the weekly-schedule module load when their
pages need them. Common form modules and the navigation schema are shared.
Page reads must share one revision and file digest before entering the cache;
a revision change retries the whole page once. **Retry** reloads failed pages.
Switching pages ignores late responses from the previous page. New revisions clear
clean form sessions while unsaved drafts retain their original conflict baseline.

In **Config**, edit providers, model groups, triggers, channels, routes, workspaces
and global settings. File-owned records have a **View** action. **Copy as new database
config** requires a distinct name. Database values supplement explicit file
configuration. A shadowed database record can be deleted; edit its file owner to
change the effective value. The `agent`, `review` and
`queue.workers|rate_limit|retry|dead_letter` prefixes are the exception: database
values win over file values, the Agent/Review/Queue pages stay editable, and
**Reset database overrides** clears the database overrides and falls back to the
file or default values.

For a file-defined workspace, open **Workspaces → View → Workspace compaction
overrides**. Save `auto`, `threshold_percent` (1–100), `trigger_tokens` (built-in Agent), or `prune` for that
workspace. The panel shows the effective value and the file value. **Clear
override** restores the file value or the inherited default. Repository binding,
working paths and sandbox settings still come from the file.

Set deployment-wide tiered routing under **Review → Review routing**. For a
file-defined workspace, **Workspaces → View → Workspace review routing** can
override the classifier, simple and complex model groups and the enable switch.
Save the required classifier and simple groups before enabling the feature.
Clearing a workspace override restores its file value or the inherited value.
An admin retry of an automatic commit batch keeps the same run ID and uses the
current configuration. If the generation changes, the classifier runs again.
A retry can also classify again after an earlier attempt exhausted its budget.
Quality evaluation is enabled by default when tiered routing is enabled. Set
`review.routing.evaluation.sample_rate` to control the primary sample for both
initial tiers. The default is 1 (100%). Set `simple_shadow_rate` to override
the simple tier. The system records the sampling decision before dispatch.
Sampled reviews initially assigned to the complex tier are asked to provide an
internal assessment in the built-in agent's final review response, including
when it reports no findings. The host reads the assessment from the final tool
call or its structured text fallback. Missing or invalid assessments remain
unknown, and review publication continues. Open **Routing quality** to see sample coverage,
misrouting estimates and sampling intervals across all workspaces or one workspace.
The same view counts review routing decisions and admitted v2 tasks by recorded
strategy name, including when evaluation sampling is disabled. Set
`review.routing.strategy_name` or `review.routing.orchestration.strategy_name`
in the configuration or the workspace's **Workspace review routing** panel.
The view omits the overall point estimate when reference coverage is incomplete
or the effective sample size is below the configured minimum. In that case it
shows each tier's effective and required sample sizes, unknown-outcome reasons,
and rates computed only from decisive samples. The interval is explicitly marked
as a sampling and partial-identification interval; unknown outcomes widen it
rather than being dropped silently. Set `shadow_daily_budget_usd`
and the sampling rates to enable background comparisons for built-in reviews
from fixed-revision Git webhooks or machine API requests on Git, SVN, or Perforce.
The workspace panel also lets you override the daily shadow budget and maximum
number of concurrent shadow jobs.
The page lists completed jobs and recorded costs for each comparison direction.
To disable evaluation, set `review.routing.evaluation.enabled: false`.
Decisions recorded while evaluation was disabled still count toward strategy use.
Review reports publish independently of comparison jobs. The routing export family
includes rolling job counts and recorded costs in millionths of a US dollar.

**Candidate verification** has a separate workspace limit under `review.routing.evaluation.candidate_daily_budget_usd`. Leave it at zero to keep verification off. To opt in, enable evaluation, configure the same `AICR_CONFIG_SECRETS_KEY` on each replica and migrate persistent storage through `037_candidate_shadow`. For numeric budgets, use a priced model with token limits. For eligible GitHub and Gitea PR webhooks, the service queues one finding from the fixed patch and checks it independently. The worker removes encrypted input on settlement or expiry. Results leave published comments unchanged and are excluded from routing statistics.

**Data integrity checks** can run even when the primary reviewer finds nothing. After migration `039_specialist_shadow`, use the same storage, key, evaluation and pricing settings as above. Set a separate positive `review.routing.evaluation.specialist_daily_budget_usd` for the workspace. The candidate budget can stay at zero. Enter additional repository-relative files or directories under **Additional data paths**, one per line, such as `db/ledger`. Inherited paths still apply.

Leave `specialist_timeout_seconds` and `specialist_max_attempts` empty to follow the effective agent timeout and the provider, LLM or queue attempt limit. The first attempt counts. Discovery and verification each share one timeout across retries. The workspace reserves the cost of both phases for each role at the maximum number of attempts.

Expand specialist details in recent runs. Queue time ends at the first request reservation. Dispatch time starts at the beginning of each attempt. Headers, first byte and total time all start at dispatch. Do not add them together. ↻ marks a retry. Output tokens can already include reasoning. A dash means no measurement. Channel delivery is separate because a completed review can still have publication failures. GitHub 403 diagnostics use explicit rate, retry and permission signals and otherwise remain unknown.

Improvement cards distinguish new samples after closure for insufficient evidence, recurrence in a verified scope and unclassified reopenings. Recovered host cancellations have a separate count. The high request count rule groups requests by review attempt, using individual invocations for legacy receipts.

The AI audit summary shows costs with receipts and the count of unpriced runs. It breaks out sampling coverage for zero-finding reviews and those assigned specialists.

**Independent AI audit** is optional. After migration `050_blind_audit`, enable evaluation and `blind_audit_enabled`. Give `blind_audit_daily_budget_usd` a positive number. Use persistent storage, the same sealing key and a priced model with token limits. Set `blind_audit_sample_rate` from 0 to 1 (default 0.1). Set `blind_audit_model_chain` to an existing model group or leave it unset to inherit the final review chain after routing and escalation. The worker sends only numbered patch rows to the first model. Each audit allows one request, with no retries on another model. The sample shows the chain and model used. It can sample completed reviews with no findings. Dry runs, sensitive inputs, unpinned revisions and patches or row payloads over 64 KiB are excluded.

Under **Review sample audits**, compare sampled, completed and unknown runs. A new location (file number and line) may still describe an existing finding. Human follow-up is optional. Only human audits contribute to precision and recall. The worker never publishes findings or fills historical runs.

For eligible built-in GitHub and Gitea PR reviews, migration and destructive changes trigger parallel migration and recovery checks. Transactions and configured paths trigger recovery checks. Each selected role can request one independent verification. Results stay internal and never change published comments. Set the budget to zero to stop new calls.

A unique match across three consecutive distinct heads on the same PR and baseline prompts a design review. The hint leaves human labels and issue status unchanged.

With `serve --trusted-ci <file>`, the quality page counts reported checks by run as passed, failed, pending or skipped, or unavailable. Each record contains `workspace`, `trigger`, `provider`, `repository`, `base`, `head`, `source` (always `host-ci`), `attempt`, `issuedAt` (with time zone) and `checks`. Use a JSON array of up to 256 records and 256 KiB. Each check has a `kind` of `build`, `test` or `static_analysis` and an `outcome` of `passed`, `failed`, `pending` or `skipped`. Keep only the latest attempt per target and one entry per kind. Future results, results older than 15 minutes, forks and revision mismatches are unavailable. Review any gaps in specialist coverage.

Enable `specialist_extended` to add access, deployment, memory safety, concurrency, compatibility, configuration or performance checks after migration and recovery, with up to four roles per batch by default. Set `specialist_max_roles` from 1 to 9. Memory safety checks cover C/C++ storage and views, Rust raw pointers and Go `unsafe` operations. They use patch evidence for lifetimes, pointer validity, bounds and initialization. Results stay in shadow evaluation. A zero budget prevents requests.

Both candidate and specialist budgets accept `unlimited`. This allows calls without a daily cost limit, including unpriced models. Request limits, timeouts and provider quotas still apply.

On **Overview**, narrow the latest 20 runs to failures and timeouts or runs with findings, or sort by token use. The time selector applies to the totals. The skipped count shows how many reviews finished with no findings and skipped publication. Failure and timeout counts appear separately, alongside the average recorded run duration. **Code search** shows how often a snapshot was reused and how often a query returned matches. A reused snapshot can still yield an empty result.

Recent diagnostic jobs stay expanded across refreshes and filter changes. Filter recent activity by workspace or model. Select a signal to inspect failures, high token use or request counts. The count above 64 covers runs with usage records and only flags a group worth inspecting. The improvement card covers all libraries. The audit shortcut names its workspace and opens that sample. Assignment coverage uses all runs in this filtered list. Execution coverage counts roles with a provider receipt among assigned roles. Expand **Details** for valid checks, distinct candidates, duplicate candidates, verifier outcomes, failure reasons (such as truncated output, invalid JSON/schema, timeouts, or HTTP status codes), budget blocks and uncovered roles. Time covers the whole specialist job including verification. Requests and token totals include verification with an input/output split when usage is recorded. Missing usage stays unknown.

After migration `047_specialist_assignments`, **Recent Activity** and **Recent Runs** show the specialist roles assigned to each run. A role moves to **Model request completed** when the journal records a completed model response. Check the actual evidence before assuming the review succeeded. A dash means no role information was recorded or retained.

**User-reported false positives** divides findings with an explicit false positive report by all findings in scope. Each finding counts once per report version. No reply means no reported false positive and leaves correctness unverified. Conflicting statements also show as disputed. Refresh after withdrawal or revocation to recompute. Model suggestions and manual decisions are separate.

The audit page shows review and finding counts automatically. Expand **Audited runs** for optional sampling. Unaudited runs require no action. Expand failures to distinguish timeouts, agent exits, service restarts and other failures. The 30-day view also counts listed incidents from the last seven days. Every server review can trigger specialists, including pushes, P4 and SVN commits, PRs, MRs, manual, scheduled, IM and API reviews. The service requires a pinned diff, matching risk and an enabled budget. Dry runs are excluded. Large patches can receive partial coverage.

The user-reported rate on this page counts explicit false positives among findings with a reply receipt. Mirrored findings count once per run. Silence adds no false positive or manual decision.

Under **Review quality**, use **Check reported findings** to judge individual reports and **Review sample audits** to look for misses. Without an eligible feedback workspace, audits open first. Select a count to narrow the list. The cards keep their full scope. For example, if a report has three real defects and one false positive, and you find two more defects in the change, enter 3, 1 and 2. Sample recall is 60% and the false positive share is 25%.

**Review sample audits** appear under Review quality for workspaces with evaluation enabled after migration `046_review_run_audits`. Check up to 100 recent completed reviews per workspace within 30 days. A clean review can skip publication. Audits include successful runs and zero-finding skips marked `lgtm` or `no_problems_suppressed`. Other skips, such as unchanged files, stay outside the sample. Compare each change with its report. Enter confirmed findings, false positives and verified misses, counting each defect once. You can correct or withdraw an audit. Sample recall divides confirmed defects by confirmed plus missed defects. False positive share divides false positives by confirmed plus false positive findings. A dash indicates an empty denominator. These rates describe audited runs only. A feedback channel is optional.

Within that sample, filter by model and 7 or 30 days. **Sample precision** divides confirmed findings by confirmed plus false positives. **Miss rate** divides verified misses by confirmed plus missed defects. Audit both empty reports and PRs flagged for specialist checks. Review failures and timeouts separately (latest 20). The small-sample reminder appears below ten audits or ten observations in either denominator. Larger samples can still be biased. Export the daily counts and coverage, then compare runs with the same scope, model and sampling method. Record the version separately. Follow-up fixes, CI and specialist results can guide inspection. Only manual decisions change these rates.

After migration `048_search_delivery`, **Code search** separates first matches, retry recoveries and truncated responses. The citation rate counts tracked matches where the host later read a matching line and the final report cited it at the pinned revision. A match alone gives no guarantee of correctness. Search token counts estimate returned text only. Provider usage and catalog cost estimates appear separately. Older events without measurements do not enter these denominators.

Embedded hosts can supply revision-bound CI outcomes via `trustedReviewChecks`. Enable `candidate_context_enabled` for previously read and explicitly cited lines, up to 64 lines and 8 KiB. Both switches default to off.

**Check reported findings** requires migration `045_review_issue_closures`. Select a feedback-enabled workspace and filter by PR or the last 7, 30 or 90 days. The view covers at most 100 recent confirmed reports with scope and date metadata. Each reported occurrence counts separately. Expand the daily trend for denominators by report date. A dash means no denominator. Shadow costs cover only retained candidate and specialist jobs linked to these reports.

Use **Publication type** to mark a new finding or a channel mirror. To compare two reports, select the earlier reference first and the later one second, or follow a moved-line or rewrite suggestion. Check the two distinct commits on the same PR and save **Same defect**. You can then classify the later occurrence as a repeat without new evidence, a recurrence after a fix, or an item retained in the summary. Verify both the fix and the reintroduction before marking a recurrence. Changing the pair invalidates its previous classification. These decisions leave public reports unchanged.

Check classification coverage first. The cross-round duplicate rate divides repeats without new evidence by the sum of classified new findings, repeats and recurrences. One commit may have multiple reports. Reports without snapshots appear separately.

Choose **Export summary** to download `review-quality.json`. The server recalculates the last applied workspace, PR and day range, ignoring pagination and the local status filter. The file includes cross-round counts, daily UTC counts, truncation, stale decisions and separate candidate and specialist costs. Unknown costs are counted separately. It omits workspace names, PR numbers, accounts, references and text.

Compare feedback and model suggestions, then save or withdraw separate defect and fix decisions. Compare two references to record whether they describe the same defect. Refresh and recheck if evidence changes. Withdrawals recalculate the original report date without editing published comments.

**Decisions with incomplete classifier input** counts decisions that went straight to the
complex tier because the classifier could not use a complete diff. A decision
can count under more than one reason, such as `file_limit`, `input_budget`, or
`incomplete_hunk`. Older decisions without recorded reasons appear as
`unrecorded`. These counts are available with evaluation sampling disabled.

The routing and code search panels read the deployment's configured database.
They can display stored windows without a Prometheus or OTLP connection. Code
search also offers a separate live view of the current server process.
Both panels open to **Trends** for the last 24 hours. Choose a workspace, a
time range, a metric group, or a granularity. Hover over a point to inspect
its time bucket and sample counts. Use the arrow keys and Enter to open the
same details from the keyboard. **Zoom to this bucket** uses that period for
the charts and summary. The summary describes the full selected window.

Routing trends show an interval where the available samples support one.
Buckets with insufficient coverage leave a gap in the estimated misrouting
line. Switch to hourly or daily buckets to see whether a larger sample supports
an estimate. Unknown assessment reasons and incomplete classifier inputs have
separate metric groups.
Stored windows reuse complete UTC hour buckets and, for recent window edges,
minute buckets. Partial buckets are read from the original records. Late
assessments and reference costs update the original decision window. Hourly
rollups follow `observability.review_metrics.retention_days` and recent minute
buckets are retained for 48 hours.
`storage.retention.recent_runs.max_age_months` sets the retention age for route
decisions and their shadow jobs. In-progress classifications, live shadow jobs
and records that still count against the current day's shadow budget are kept.

Open **Code search** for snapshot hit and miss rates, query outcomes, latency,
and plan coverage. Incremental build coverage and success rates show both
counts used in each percentage. Snapshot checks, runtime index warnings, and
quarantines are recorded even when query-plan sampling is off.
Select **Hourly cache inventory** in the metric selector to chart capacity,
ready snapshots, and measured roots. Gaps mark hours without a completed
measurement. Coarser capacity points show the latest measured hour in each
interval, whose timestamp is visible in the details.

For each repository, compare **full controls** and **adaptive full builds** with incremental updates. Both full counts represent planned builds. They share a latency histogram and are excluded from failure fallbacks. Exact hits and first builds do not train the policy.

After at least two updates and two controls, AICR prefers full builds if the fastest update takes over 5% longer than the median full build. For this check, use the higher of the two middle values for an even sample count. Otherwise it collects up to eight samples of each type. It favors incremental builds when p50 drops at least 10% and p95 does not increase. After seven consecutive builds of one type, it probes the other again.

Cross-revision indexing defaults to on. Set `search.tgrep.incremental: false` and restart to disable it. **Code search** distinguishes exact snapshot hits from incremental builds. Coverage divides incremental publications by all preparations requesting this strategy. Success divides them by publications plus full fallbacks, including failed fallbacks. The fallback rate uses the same denominator and counts both successful and failed fallbacks. Compare p50 and p95 bucket upper bounds for initial and updated indexes.

With migration `049_search_expiry`, TTL miss rate counts lookups that failed due to age divided by lookups with recorded outcomes. The inventory share divides expired snapshots by ready snapshots at sampling time. Missing data stays unavailable. A lease can retain an expired snapshot. Track retention removals separately.

For a controlled default-policy evaluation, run
`node packages/server/scripts/evaluate-tgrep-strategy.mjs --repository /path/to/repository --output /path/to/knowledge/evaluations/tgrep/repository-a.json --pairs 8`.
It compares full and incremental preparation on the same two revisions and query in isolated cache directories,
without model calls, review publication, or changes to existing caches. Use `--query` and `--query-expect` for repositories
that need a different fixed search term. Reports contain only hashes, revisions, entry/byte counts, timings,
fallbacks, and query equality. Offline comparison filters by repository, build, tool, environment and strategy, then removes duplicate digests. Individual reviews do not inherit these reports. A candidate requires consistent results,
at least 8 pairs per repository, no fallback, at least 10% p50 improvement, and no p95 regression before it suggests
an enable candidate. A query mismatch or a p50 regression above 5% prompts a recommendation to disable updates. Other outcomes
are inconclusive. Reports guide diagnosis only and never change configuration automatically.

Choose a time window and optionally enter a workspace ID
to read activity from the business database. The window view also shows current
recorded cache capacity for the selected scope, with incomplete and stale roots
identified. Choose **This server process** for the latest local inventory.
Capacity uses logical bytes with hard links counted once per cache root.
Open **Hourly cache inventory** in a stored window to see the last complete
sample per root each hour, the measured root count, and the number of roots
whose latest sample was incomplete.
Replicas that share the physical cache must use the same business database and
namespace. Cleanup preserves snapshots covered by an active review lease. The
active lease count in the process view is local to that process.
Under **Config → Review → Code search index**, set
`observability.review_metrics.retention_days` for recorded activity and cache history or
`observability.review_metrics.query_plan_sample_rate` for hosted query-plan sampling.
The defaults are 30 days and zero, respectively.

In **Config → Review → Metrics export**, select metric families and configure
Prometheus or an OTLP/HTTP Protobuf destination. Use **Metrics export status**
to check the last successful push or test the active destination with a
single diagnostic gauge. `/metrics` serves global shared metrics when enabled.
Use `/api/admin/metrics/review` with admin authentication for workspace labels
from the allowlist. Configure a single scrape target for shared gauges in each
namespace.

In **Workspaces → View → Workspace web search overrides**, set whether search
is enabled, the provider order, the excluded providers, or the timeout. For a
listed credential provider, choose **Use environment variable** for a
deployment-authorized reference or **Set new key** to enter a secret. The panel
masks saved secrets.
**Clear search key override** restores that provider's file or inherited key.
Select `searxng` in the provider list to show its endpoint and filter settings.
With database config format 4, you can set the endpoint and its key here or in
the deployment YAML. Changing to a different endpoint or clearing the override
removes SearXNG keys stored at that override layer. Saving the inherited endpoint
only pins that destination and keeps them. Set the key required by a new endpoint;
after a clear, a file or inherited key may apply again. Switching between bearer
and Basic removes the other scheme at that layer.

Use **Advanced → Machine review API** to manage global machine credentials,
or **Workspaces → View → Workspace review API credentials** for a single
workspace. The editor preserves saved, masked secrets by token ID. Workspace
records use `id`, `principal`, `scopes`, and either `secret_env` or `secret`.
Global records additionally require `workspaces`. New literals use
`{"secret":{"value":"…"}}` and are sealed in the configuration database.
Save `[]` to clear the token list at that scope. The editor reloads it as an empty array.
Enable the API with a persistent SQLite or PostgreSQL business database. The
service accepts a request after it has stored its fixed VCS target and queued it
for execution. It returns 503 when persistent dispatch is unavailable.
For API reviews using the built-in agent, set `AICR_CONFIG_SECRETS_KEY` on all
workers that share the business database. A replacement worker can then resume
from an encrypted checkpoint saved before a follow-up call. During key rotation,
keep the previous key in `AICR_CONFIG_SECRETS_KEY_PREVIOUS` while those reviews
are still active.
For Git requests, the same key also enables encrypted retention of eligible
source bundles for a replacement worker. Larger repositories can still be
reviewed using the fixed object IDs available from the Git source.

Reserved Queue settings (`workers.lock_ttl_seconds` and `dead_letter.*`) remain
read-only because they have no runtime consumer. A reset also discards unsaved
page edits; a revision conflict shows the current database values before retry.
Reserved Queue settings (`workers.lock_ttl_seconds` and `dead_letter.*`) remain
read-only because they have no runtime consumer. A reset also discards unsaved
page edits; a revision conflict shows the current database values before retry.
Secret controls accept authorized environment variable
names. Replace or clear redacted legacy values before saving them.

The **Templates** and **Prompts** pages manage named template
(`outputs.templates`) and system-prompt (`prompts.system`) documents: the markdown
body is the runtime content, optional frontmatter only feeds the UI metadata.
Below the record table, read-only built-in assets (the built-in problem/summary
templates per channel kind and the built-in base prompt) offer **Copy as new
database config** to start a managed draft from their body. Channels reference
template names via `templates.{problem,summary}`; workspaces reference prompt
names via `prompt.system_prompt`/`prompt.extra_system_prompt`.
Document text round-trips unchanged, including URL fragments, credential-shaped
examples and names ending in `_env`. Preview and version history include these
entities. Delete or disable a referenced document only after removing its
references, or remove both in one staged publication.
Document text round-trips unchanged, including URL fragments, credential-shaped
examples and names ending in `_env`. Preview and version history include these
entities. Delete or disable a referenced document only after removing its
references, or remove both in one staged publication.

New providers can start from a **Platform preset** (Kimi For Coding, Kimi Open
Platform, Zhipu, Z.AI, Alibaba Cloud, Tencent Cloud, DeepSeek), which prefills
the endpoint, the wire protocol (OpenAI- or Anthropic-compatible), and the
catalog mapping. Presets only prefill the draft; every field stays editable
until you save. Endpoint tables and plan caveats live in
[LLM Providers and Models](/en/configuration/llm/#platform-presets-dashboard).

Use **Save** for one record or **Save page changes** for global settings. For
related edits, use **Stage changes** or **Stage page changes** on each page, then
**Publish staged changes**. For example, stage a provider, select it in a new model
group, and publish both together. Staged edits share one revision and remain in
browser memory; reloading the page discards them.

Reopen a staged record or page to continue editing its draft. Staging again keeps
earlier changes; returning a field to its published value removes that change.
**Discard staged changes** also clears the corresponding editor drafts.

Routing **Preview** includes staged changes without publishing. Stage open edits
first. Workspace path completion starts with `{{`, inserts `segment` expressions,
and uses `default` for nullable variables; choose a suitable fallback before
publication. Weekly schedules support multiple weekdays and time windows.

A successful save shows its revision. A conflict keeps the draft and offers a
comparison before retrying. If the response is lost, check the operation status;
**Resubmit** retries the original request. **Stored, activation pending** means
the write is durable but the runtime has not activated it. Resolve that status
before submitting another edit. **Versions → Restore** creates a new revision;
it retains file locks and validates references. Newly accepted tasks use the
published revision; already accepted tasks retain their original configuration.

## The admin API

Queued commit events show a **not before** time: receipt delay and execution
windows set the earliest eligible start; existing work can postpone it further.

All endpoints except `/login` require `Authorization: Bearer <token>`.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/admin/login` | Verify username/password, return session token + expiry |
| `POST /api/admin/logout` | Revoke the session token |
| `GET /api/admin/stats` | Overview + today/this-week/this-month windows, projects, providers, recent runs |
| `GET /api/admin/stats/projects?since=` | Per-project aggregates |
| `GET /api/admin/stats/providers?since=` | Per-provider+model aggregates |
| `GET /api/admin/runs?limit=&page=` | Retained runs (limit 1..100, page from 1), with token usage, cache split and VCS stamp; page requests return `{items,page,hasMore}`, otherwise an array |
| `GET /api/admin/runs/live` | Currently running analyses from the in-process registry: phase, elapsed start time, cumulative tokens/requests/cost |
| `GET /api/admin/events?limit=&page=` | Received events with the same paging contract, receipt-time decision and reason |
| `GET /api/admin/quality` | List workspaces or filter by `workspace`, `days` and `pull`. Add `previous` and `current` to compare versions. Use `format=summary` without a comparison to export totals. |
| `POST /api/admin/quality` | Record or withdraw a decision using an expected revision and operation ID. Conflicts return 409. |
| `GET /api/admin/improvement/reports` | Agent Improvement Loop issue reports, library quota, diagnostic job summary, and recent jobs; supports `library`, `workspace`, `status`, `component`, `q`, `sort`, `page`, and `limit` |
| `GET /api/admin/improvement/libraries/:libraryId/issues/:issueId` | Full issue card details (observations, analysis, suggested check, notes, resolution/reopen history) and its reference exported task |
| `GET /api/admin/config` | Configuration shell: head, `fileDigest`, provenance, per-collection counts |
| `GET /api/admin/config/collections/:kind` | One collection's records, paginated with `limit`/`offset` |
| `GET /api/admin/config/fields`, `/globals` | Page/prefix-scoped field values and globals subtrees; redaction preserves full path ancestry |
| `GET /api/admin/config/builtin-assets?kind=templates\|prompts`, `/provider-presets` | Built-in documents for one page, or provider presets |
| `GET /api/admin/config/schema`, `/options/:source` | Form specification and dynamic options |
| `POST /api/admin/config/changesets` | Atomic publication with `baseRevision`, `operationId`, and `operations` |
| `POST /api/admin/config/preview-route` | Read-only event preview; optional `draft` contains `baseRevision` and `operations` |
| `POST /api/admin/config/validate` | Side-effect-free changeset validation; returns the redacted preview report without writing |
| `GET /api/admin/config/revisions/:revision` | One revision's document plus its audit entries |
| `POST /api/admin/config/revisions/:revision/restore` | Publish a new revision restoring an old one; requires `baseRevision` and `operationId`, keeps file locks and reference validation |
| `GET /api/admin/config/operations/:id`, `/revisions`, `/status` | Operation recovery, version history and activation status |

### Historical sequential tasks

Use `GET /api/admin/review-long-tasks/{task_id}?workspace_id=…` to inspect an
existing task and its receipts. Resending the original request with its operation
ID retrieves the existing receipt. New submissions to the old endpoint return
`410 use_v2`.

## v2 long tasks

Configure `review.routing.orchestration` with `enabled: true` and `mode: execute`.
`POST /api/admin/review-long-tasks/v2` accepts the existing long task identity,
deadline and budget fields with `acceptance: [{id, criterion}]` in place of
`steps`. The planner saves a versioned plan. Ready nodes can read the pinned
revision in parallel, and results stay in the Admin receipt. Inspect or cancel
a task at `/api/admin/review-long-tasks/v2/{task_id}` with `workspace_id`, using
the `/cancel` suffix for cancellation.
The task response includes `planning_strategy`. Each model-generated plan includes `planner_model_chain`.
When enabled, memory extraction for completed tasks also runs while the task
executor is at its concurrency limit.

In a workspace with `review.routing.orchestration.mode: execute` and v2 enabled,
new machine API and IM command reviews use a fixed v2 review node and the built-in agent.
Use the original machine or IM request ID when querying the v2 task endpoint.
New Admin requests to the sequential long-task endpoint return HTTP 410 with
`use_v2`. Replay, status, and cancellation still work for accepted sequential tasks.

To enable the Agent Improvement Loop, set both `agent.improvement_loop.model_chain`
and `agent.improvement_loop.knowledge_dir` in the global configuration.
The v2 task response shows `improvement_loop`, `improvement_usage`, and
`improvement_requests` after diagnosis is queued. In the configured directory,
open the latest numbered edition's `INDEX.md`, or open the **Improvement** tab in the dashboard, to browse issue cards and recent diagnostic jobs. Webhook
reviews, automatic commit batches, Admin re-reviews, machine API requests, and
IM commands participate when their workspace uses v2 execution. Shadow tasks
and dry-runs keep their preview in the task response. A CLI dry-run prints the
corresponding `orchestration_task_id`.
Repeated observations update the same card. For example, HTTP 429 rejections
from the same model in one project share a card with observations from each
affected phase.

When available, `diagnostic_evidence` shows per-attempt evidence reads and
delivery outcomes by opaque channel ID. The request ledger shows the host's
interruption reason, whether the stream's terminal event arrived, and any
confirmed link to a retried request. A card's suggested check lists missing
evidence, fields to inspect, and the pass condition. Runs with sufficient
receipts and no abnormal signal can complete diagnosis without a model call.

After verifying a fix, resolve its issue card via
`POST /api/admin/review-long-tasks/v2/{task_id}/improvement/issues/{issue_id}/resolve?workspace_id=…`.
Use an execution-mode task that exported a diagnosis for the same project.
Send the index's `expected_edition`, a `fix` identifier, and a short
`verification` result. The current build and configuration snapshot define
the default verification scope. To record a separately verified scope, send
`verified_scope` with its `build` fingerprint and optional `snapshot`.
A verified run exposes those values as `diagnostic_build` and `diagnostic_snapshot`.
A subsequent occurrence in the verified scope can reopen the card.

For an open or reopened card, expand **Close for insufficient evidence** in **Details**. Describe the missing evidence in up to 256 characters, confirm, then check the **Closed** status and reason. A version conflict reloads the latest edition for review before resubmission. Closed and resolved totals are separate.

If the original task's configuration snapshot has expired, an administrator can
use `POST /api/admin/improvement/libraries/{library_id}/issues/{issue_id}/resolve`
with the same fields. When the evidence is insufficient, use `/close` on the
same library and issue with `expected_edition` and `reason`. Closed cards retain
their evidence, appear under **Closed**, and reopen when a new occurrence of
the same issue carries supporting host evidence. Late receipts from runs
started before the card was closed or resolved contribute to history.
The library must already be published and have a retained exported task to
queue the updated files. Check the issue details for export completion.

To withdraw a card, use the `/withdraw` suffix with `expected_edition`. Once
the export finishes, the index and retained editions omit that card.

For a rollout check, submit a machine API review with `dry_run: true`, wait for
`succeeded` or `skipped` and use its request ID as `source_request_id`. The
workspace must have v2 `shadow` mode enabled. The original request and the
planner have separate receipts. The plan stops before any node is dispatched
or any report is published. An execution-mode v2 task requires a regular source
request. Complete the machine dry run with the configuration generation used
for the subsequent shadow submission.

## `/metrics`

`/metrics` exposes low-cardinality, process-lifetime Prometheus counters and
histograms. It covers both sync and async review runs. High-cardinality
queries (per-project, per-provider) belong to the SQLite store behind the
dashboard, not `/metrics`. Histogram buckets, sums, and counts accumulate
over the process lifetime; only raw duration samples are windowed.

The dashboard stores only run and usage metadata — never prompts, full
diffs, secrets, or un-redacted output.

## Where run logs and snapshots live

Per-run artifacts live under the workspace directory:

```text
workspaces/<workspace_id>/runs/<run_id>/run.json
```

`run.json` is the audit snapshot for a run: target/workspace, provider/model,
`triggerName`, output and error summaries, resolved model-catalog source,
token estimates, and dispatch counts. The materialized agent runtime bundle
for the run lives under `workspaces/<workspace_id>/agent/` (instructions,
skills, MCP config, `manifest.json`, `.aicr-output-state.json`).

Server-level logs go to the `aicr-logs` volume (`/app/logs` in the
container); tail them with `docker compose logs -f` or your container
runtime's log driver.

## Next steps

- [Configuration fields](/en/reference/config-fields/) — the `admin` and
  `storage` namespaces.
- [Troubleshooting](/en/troubleshooting/) — diagnosing skipped runs and
  dispatch failures using the dashboard and run snapshots.

## Check specialists, delivery and issue cards

In recent runs, check the primary review and orchestration states, then expand channel receipts. For GitHub 403 responses, check the permission and rate limit diagnostics. Confirmed messages need no replay. A completed model request means a reply arrived. Check the specialist's verdict, references and coverage gaps separately. Simple P4 samples that cannot be replayed safely count as a coverage gap.

Search match rate divides matches by matches plus empty results. Error rate uses all queries. Inspect the first attempt and fallback by reason, including regex, glob, process, I/O, index, cancellation and timeout. Snapshot hit rate uses hits and misses. Same-revision opportunities also include expired, out-of-scope and invalid snapshots of that revision.

To resolve an improvement card, enter a fix identifier and verification evidence. Check the verified build and configuration snapshot in the details. Wait for background export and check the index and card. Close insufficient evidence separately. You can record a verified fix later. When checking recurrence, compare the evidence time, build and configuration scope.
