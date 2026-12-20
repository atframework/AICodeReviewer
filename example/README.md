# AICodeReviewer Deployment Example

This directory contains a ready-to-edit deployment configuration.

The [built-in Agent routing proposal](builtin-agent-orchestration.md) shows
the proposed light, complex and hardest tiers and a worked dispatch example.
The deployable routing settings are documented in [config.yaml](config.yaml).

After building, run `node packages/cli/dist/index.js eval --validate-only` from
the repository root. Compare the [missing guard](../eval/correctness-null-deref.json)
and [restored guard](../eval/correctness-null-guard-restored.json) fixtures.
The command checks patch lengths and finding locations offline. A model run
is required to measure whether the reviewer distinguishes the two cases.

For a PR review, commit a short rule such as “Check cursor compatibility”
in the base branch's `src/REVIEW.md`. In a later PR, change a file under
`src/` and include a `## Goal` section in the description. The review prompt
should include both the base rule and the author's stated goal. For an
embedded feedback receiver, see the [signed requests and callback example](../packages/server/test/review-feedback.test.ts).

Managed issue verification fetches missing candidate files at the reviewed VCS
revision. WeCom bot reports and mobile reminders retain separate publication
receipts during recovery. These behaviors require no additional configuration.

Use [slack-app.yaml](slack-app.yaml), [discord-bot.yaml](discord-bot.yaml) or
[telegram-bot.yaml](telegram-bot.yaml) for Bot API reports. Replace synthetic IDs
and set the token environment variable; merge your existing VCS/LLM configuration
before enabling review commands. The [Slack](../docs/site/src/content/docs/en/integrations/slack.md),
[Discord](../docs/site/src/content/docs/en/integrations/discord.md) and
[Telegram](../docs/site/src/content/docs/en/integrations/telegram.md) guides cover
HTTP callbacks and persistent command execution. Registration is a separate
dry-run/apply operation through `scripts/register-social-im.mjs`.

For Feishu custom application reports, merge [feishu-app.yaml](feishu-app.yaml).
It configures the application credentials, report recipient, source group and
explicit identity mappings. Both Feishu transports share templates.
The optional [feishu-author-model.yaml](feishu-author-model.yaml) demonstrates
global and workspace model groups for otherwise unmatched directory identities.
Permissions, matching rules and tenant acceptance are documented in the
[English](../docs/site/src/content/docs/en/integrations/im-bots.md#feishu-custom-application)
and [Chinese](../docs/site/src/content/docs/zh-cn/integrations/im-bots.md#飞书自建应用) guides.

To receive @-mention message commands (`aicr help` etc.), merge
[im-receive-connections.yaml](im-receive-connections.yaml). It demonstrates all
three receive modes — the WeCom smart robot event callback, the WeCom smart
robot WebSocket long connection, and the Feishu application event callback —
plus the disabled command-binding draft that gates review commands.

The [documentation directory](../docs/README.md) links the bilingual user guides,
Workspace design, and configuration management reference.
For synthetic Gitea/SVN analysis and PostgreSQL/Redis deployment acceptance, see the
[temporary service guide](../docs/testing-services.md); its runner removes owned
containers and data after the checks.

> **Documentation site:** The user-facing documentation lives in `docs/site/`
> (Astro Starlight, English + 简体中文). It is built with `pnpm docs:build`
> and published from `main` doc changes to the `gh-pages` branch by
> `.github/workflows/docs.yml`; local preview still uses `pnpm docs:dev`. This
> README remains the copy-paste deployment reference.

## Source and candidate evidence

Build the CLI and keep the source manifest outside the fixture directory. Each entry points to a trusted local checkout relative to that manifest. Replace the placeholders with full Git commit IDs and use one entry per case.

```json
[{"exampleId":"first","project":"payments","repository":"../checkout","base":"<full-base>","head":"<full-head>"}]
```

```sh
node packages/cli/dist/index.js eval --eval-dir cases --quality-manifest --quality-sources sources.json
node packages/cli/dist/index.js eval --eval-dir cases --quality-pilot pilot.json --quality-sources sources.json
```

Generate patches with `git diff --abbrev=7 --no-ext-diff --no-textconv --no-color BASE HEAD --`. The first command verifies the complete patch and file set, then binds the fingerprint to the project, commits and trees. Record that fingerprint in all three arms. Use the same project, base, head and patch in `holdout.samples`. Keep authorized Git objects available for later replay. The service never reads repository paths from an adjudication file.

For matched A and B snapshots add a `candidateAudit` array inside each result in [the pilot](../eval/quality/pilot.json). This example keeps a confirmed finding, removes a second report of that mechanism and filters a false positive.

```json
[
  {"id":"f1","verdict":"confirmed","retained":null},
  {"id":"f2","verdict":"duplicate","retained":"f1"},
  {"id":"f3","verdict":"refuted","retained":null}
]
```

Use every original ID once. Surviving findings in B keep their IDs and independent defect labels. Only `duplicate` needs a retained ID. Filtering `confirmed`, `insufficient` or `unknown` has no support. Check `refuted` and `pre_existing` against the independent labels. Omit the array for an unpaired rerun. Such a run can show recall loss but cannot establish which candidates a verifier removed.

## Offline feedback comparison

```sh
node packages/cli/dist/index.js eval --feedback-holdout eval/feedback/holdout.json
node packages/cli/dist/index.js eval --feedback-holdout eval/feedback/holdout.json --feedback-pilot captures.json
```

Use the first command to get fingerprints in input order. The example contains eight eligible messages and four controls. Keep the gold labels away from reviewers and model requests. Record `blinded` as a boolean, `budgetMicrosPer100` in micro-USD and three objects named `rules`, `light` and `strong`. Each object contains a distinct `identity` and a `rows` array with one entry per fingerprint. The following row shows a completed response for the first message. Use the original response string including its half-open UTF-8 byte offsets.

```json
{
  "fingerprint": "<fingerprint>",
  "binding": "correct",
  "decision": ["confirmed"],
  "reviewSeconds": 35,
  "requests": 1,
  "costMicros": 25,
  "status": "completed",
  "response": "{\"items\":[{\"targetRef\":\"t1\",\"label\":\"confirmed\",\"reasonCode\":\"accepts_defect\",\"start\":0,\"end\":12}]}"
}
```

The independent reviewer records the final labels in `decision` and assesses the target as `correct`, `wrong` or `unbound`. For rules use `manual` with zero requests and cost. For controls use `skipped`, `unbound`, an empty decision, zero requests and zero cost in every arm. Keep `failed` and `timeout` attempts. Set `response` to null unless completed. Use null for unknown measurements. Inspect [the executable example](../packages/cli/test/feedback-pilot.test.ts) for all three arms. No command sends feedback to a model.

## Host CI file

Use `aicr serve --trusted-ci /run/aicr/ci.json` with an operator-owned, read-only mount outside the reviewed repository. Only a trusted CI publisher may replace the file. Publish the latest attempt for each exact target, with the actual time of observation. This example uses a historical timestamp and will expire.

```json
[{
  "workspace":"ws","trigger":"git","provider":"github","repository":"org/repo",
  "base":"1111111111111111111111111111111111111111","head":"2222222222222222222222222222222222222222",
  "source":"host-ci","attempt":"ci-42-1","issuedAt":"2026-01-01T00:00:00Z",
  "checks":[{"kind":"build","outcome":"passed"},{"kind":"test","outcome":"failed"}]
}]
```

Use `build`, `test` or `static_analysis` once each, with outcome `passed`, `failed`, `pending` or `skipped`. Do not include logs or commands. Missing, ambiguous and stale checks leave a coverage gap. The switch only supplies evidence to an already enabled specialist job.

## Replies to delivered reports

Leave `review_feedback` unset to accept replies from any participant through existing
verified callbacks and a persistent database. No command binding is needed.
Match-rule workspaces use the admitted repository path. A numeric GitLab
`project_id` must match the event's project ID and namespace path.
Reply to a Feishu group or Telegram report with `误判` for a single finding or
`#2 误判` for the second one. On a managed PR or MR quote the finding line
including its code and write `误判` separately. Silence counts as no false positive.
The optional policy below replaces this default. An empty or omitted
`allowed_user_ids` allows all senders under that policy.

## Signed feedback for one repository

Merge this block into an existing GitHub, Gitea, Forgejo or GitLab trigger with a webhook
secret, a single static workspace and a persistent database. Replace the
IDs and login with those from that instance before enabling collection.
Keep the publishing account and repository identical on the managed PR channel.
Set `base_url` outside GitHub. Forgejo must send Gitea-compatible events.
For GitLab use the numeric project ID, `gitlab_mr_review` and MR Note Hooks.
Set `pullNumber` to the MR IID. Each new report creates a separate note.

```yaml
review_feedback:
  enabled: false
  repository_id: "1001"
  bot_id: "2002"
  bot_login: aicr
  allowed_user_ids: ["3003", "4004"]
  analysis:
    mode: rules_only
    # model_chain: feedback-small
    # daily_budget_usd: 2
    # global_daily_budget_usd: 8  # Optional shared daily limit across feedback workspaces.
```

After enabling it, copy a reference from an open issue in the PR summary
and send a comment such as `@aicr F-0123456789ABCDEF fixed`. The
[integration test](../packages/server/test/review-feedback-store.test.ts)
shows how to verify the original version after a summary update.
After checking workspace access, a trusted host can read the signed
statements with the options returned by `bootstrapServerApp`.

```ts
const target = {
  triggerName: "github-main", workspaceId: "project", repositoryId: "1001", pullNumber: 17,
};
const rows = await options.readReviewFeedback?.(target);
```

To backfill a target, an authorized host can call
`options.backfillReviewFeedback?.(target, archive, signal)`. Give the archive
a stable `id`. Implement `read(after, limit, signal)` to return
`{ deliveries, more }` in strictly increasing order. Each delivery needs a
positive integer `position`, event `name`, original JSON string `body` and
`credential` (signature or GitLab token). Keep these in memory during replay.
On `more`, call again. On `interrupted`, check permissions and the source
before retrying from the saved cursor. Replay cannot dispatch commands.

After migration `045_review_issue_closures`, use one confirmed reference
from each version of the same PR summary. The authorized host can
[compare reports](../docs/design/review-feedback.md#按版本比较问题)
without changing publication or feedback. Use actual short references
in place of these sample values. A missing snapshot returns `undefined`.

```ts
const comparison = await options.compareReviewFindings?.(
  target, "F-0123456789ABCDEF", "F-FEDCBA9876543210",
);
if (comparison) {
  const { matches, ambiguous, unmatched, unavailable } = comparison;
  console.log(matches.length, ambiguous.length, unmatched.current.length, unavailable.current.length);
}
```

On the [quality dashboard](../docs/ai/review-observability.md#评审质量与裁决),
confirm the pair before classifying a repeat or recurrence. For example,
one new finding, one repeat without new evidence and one recurrence
give a duplicate rate of 1/3. Keeping a finding in the next summary
leaves that rate unchanged.

Removing an author or sender from the allowlist hides their statements
on subsequent reads. This leaves the stored records intact.

Use `reviewFeedbackQueue(rows ?? [])` from `@aicr/server` on this authorized
projection to find conflicts, unbound messages and claims requiring review.
For an optional [shadow trial](../docs/design/review-feedback.md#单仓库影子分析),
apply migration `038_feedback_analysis`, configure `AICR_CONFIG_SECRETS_KEY`,
define an approved, priced model group, set both commented fields above
and switch to `shadow`. A new single-line comment such as
`@aicr F-0123456789ABCDEF This is guarded by the caller.` can then send
the sentence to that group. Explicit labels and IM commands stay on rules.

## Data integrity shadow reviews

For any server review with a pinned diff, apply migration `039_specialist_shadow`
and configure the same `AICR_CONFIG_SECRETS_KEY` on each replica. Use a persistent
store and a configured review model. For numeric budgets configure prices and token limits. In an approved
workspace set `review.routing.evaluation.enabled` to true and set a positive
`specialist_daily_budget_usd` under that section. Zero stops new requests.
Optional `specialist_data_paths` extend recovery checks to specific files or
directories. See [job accounting](../docs/ai/review-observability.md#数据完整性专项作业).

For built-in automatic commit reviews with persistent model receipts, you can set
`review.max_task_requests`, `review.max_task_tokens` and `review.max_task_seconds`
independently. Omit them to keep the existing limits only. A token threshold
stops the next request once reported usage reaches it. It cannot limit an
in-flight answer or account for missing usage. Recovery time counts, including
delays between attempts. Publication recovery skips analysis.

Leave `specialist_timeout_seconds` and `specialist_max_attempts` unset to
inherit the selected primary agent timeout and attempt limit. Provider and
LLM limits take precedence over the primary queue. A numeric budget must
cover both phases for every role and every allowed attempt.

After migration `050_blind_audit`, opt in separately with `blind_audit_enabled: true`
and a positive `blind_audit_daily_budget_usd` in the same evaluation section.
Use a priced model. Set `blind_audit_model_chain` to an existing model group
or omit it to inherit the final review chain. Only the first model is called.
`blind_audit_sample_rate` defaults to 0.1. The reviewer
gets a fresh conversation containing only numbered patch rows. New locations
appear under Review sample audits. Human verification remains optional.

Git cross-revision indexing is enabled by default. Each repository compares
recent full and incremental build times and periodically retries the alternative.
Code search lists full controls and policy choices separately from fallbacks.
After `049_search_expiry`,
compare lookup expiry and current inventory in Code search. Set
`search.tgrep.incremental: false` and restart for full builds.

For no daily cap, set `specialist_daily_budget_usd` and/or `candidate_daily_budget_usd`
to `unlimited`. Unpriced calls are allowed and unknown costs remain visible.
Set `specialist_extended: true` to enable all nine roles. The default
`specialist_max_roles: 4` selects up to four per batch. Use 1–9 to adjust the
limit. Allow at most one verification per selected role.
Data checks take priority over access, deployment, memory safety, concurrency,
compatibility, configuration and performance. A changed C++ buffer view can
trigger a memory check even when the main review has no findings. The result
stays in shadow evaluation. Set `candidate_context_enabled: true` only when
the verifier may reuse cited caller lines. Both options default to false.

## Reopen a confirmed recurrence

After migration `045_review_issue_closures`, use a persistent database and the
[authenticated trigger](#signed-feedback-for-one-repository) for the same
static repository and bot. Merge this example into an existing issue channel.
Use the same settings for Gitea-compatible or GitLab problem issue channels.

```yaml
name: findings
kind: github_problem_issue
trigger: github-main
issue_mode: consolidated
resolved_action: close
reopen_on_recurrence: true
```

The switch defaults to off. Check one numbered PR with a reported finding,
a verified fix, then the same fingerprint in a later commit. Replaying the
third review should leave one open issue with the original number. A change
to the closed report invalidates the receipt. Keep manual matching separate.

An issue published for a numbered change by the same bot and trigger has
its own codes. Post `@aicr F-0123456789ABCDEF fixed` on that issue using
the actual login and code. Enable issue comments on the webhook. For
GitLab include issue notes. The server checks both issue ID and number
before resolving the original PR or MR. Use a summary code for IM feedback.

## IM feedback on a published PR

On an existing Slack connection, add `feedback_messages: true` only if
you need [channel feedback](../docs/site/src/content/docs/en/integrations/slack.md#channel-feedback).
Subscribe to message events and grant `feedback` to specific Slack users
in that channel. Send `aicr feedback F-0123456789ABCDEF fixed` with the
actual summary code. Edit the label, then delete the message and check
that no statement remains. Ordinary messages cannot start reviews.

For Feishu group feedback, subscribe to `im.message.recalled_v1` to process
owner recalls. Keep `im.message.receive_v1` for the original feedback.
Moderator recalls and private chat recalls do not retract statements.

After migration `045_review_issue_closures`, enable the signed trigger above and
publish a managed PR summary. Merge this example into your existing
`im` configuration. Replace the Feishu app, tenant, actor, workspace,
trigger and repository with the exact values in your deployment. If the
connection already exists, reuse its name and add only the binding.

```yaml
im:
  connections:
    feishu-team:
      kind: feishu_app
      app_id: cli_example
      tenant_key: tenant-example
      app_secret_env: AICR_FEISHU_APP_SECRET
      callback:
        enabled: true
        verification_token_env: AICR_FEISHU_VERIFICATION_TOKEN
        encrypt_key_env: AICR_FEISHU_ENCRYPT_KEY
  command_bindings:
    feedback_team:
      enabled: true
      connection: feishu-team
      actors:
        - {type: feishu_open_id, id: ou_example}
      conversations:
        - {kind: app_direct}
      commands: [feedback]
      repositories:
        service: {workspace: project, source_trigger: github-main, repo_ref: org/service}
```

With the explicit policy, for a managed PR or MR finding marked `needs_confirmation`, reply only if it is incorrect.
Use `@aicr F-0123456789ABCDEF 误判` in a new comment with the actual login and code.
Silence records no false positive. No manual decision is required.

Send `aicr feedback F-0123456789ABCDEF false_positive` as one line with
the actual reference. Check the authorized rows from the preceding example
with `summarizeReviewFeedback(rows ?? [])` from `@aicr/server`. An IM and a
VCS statement about the same finding count as two messages and one finding.
See the [feedback contract](../docs/design/review-feedback.md#im-单行反馈与按问题汇总).

Use `aicr feedback F-0123456789ABCDEF withdraw` in the same chat to retract
your earlier statements on that reference. Open **Review quality** in Admin
to compare versions and record separate defect and fix decisions.

In Feishu, reply to your own earlier feedback with `aicr feedback fixed`
or `aicr feedback withdraw`. The original feedback must still be active
in the same chat under the same grant. Forwarded text cannot supply a reference.

In Telegram groups, reply to your own active feedback with
`/aicr@YourBot feedback fixed`. You can also reply to a single-finding bot report
in that chat when the PR and IM receipts match. Feishu app channels need
`receive_id_type: chat_id`. Use a short code for ambiguous reports.
The optional `--telegram-feedback-edits`
registration flag adds `edited_message` to the default `message` subscription.
Check the [Telegram setup](../docs/site/src/content/docs/en/integrations/telegram.md#reply-to-feedback-and-edit-a-statement)
before applying a change. Use a separate withdrawal command for deleted messages.

## Review metadata queries

Review agents can query their current scope and commit metadata with
[mcp-review-queries.json](mcp-review-queries.json). This is a tool-call example,
not service configuration. Native MCP requests are filled by the host in a
follow-up pass; see the [MCP reference](../docs/site/src/content/docs/en/integrations/mcp-tools.md).

## Dynamic configuration

The optional `config_sources` block in [config.yaml](config.yaml) enables the
admin API at `/api/admin/config` (under `server.path_prefix` when configured).
Use an admin Bearer session; the API works without the statistics store.
Changesets and restore require `baseRevision`; legacy request `fileDigest` is ignored.
Query the operation after a lost response or `committed_activating` result.

File-owned values stay read-only in the API. Edit `config.yaml` and restart to
apply them with the current database revision. Before adding a database credential reference or
changing its destination, authorize the exact env, target path and destinations
in the file's `secret_refs`. Existing file references authorize their original
use. Accepted tasks retain their configuration version across publication;
legacy unpinned tasks use a persisted baseline.

Channels without an explicit `trigger` can inherit credentials from every
compatible event profile. A database channel needs a `secret_refs` grant for
each effective credential/destination pair; specify `trigger` to restrict it.

The dashboard **Config** tab manages providers, model groups, triggers, channels,
workspaces, routes and global settings. Use **Stage changes** across pages to
create related records together, then **Publish staged changes** once. Routing
**Preview** includes staged changes without saving them. Drafts stay in this
browser page and are lost on reload. See the [dashboard guide](../docs/site/src/content/docs/en/start/dashboard.md)
for conflicts, activation status and version restore.

## Quick Start (Docker Compose)

```bash
cd example/

# 1. Create .env from sample and fill in secrets
cp .env.sample .env
# Edit .env: set AICR_LLM_API_KEY, AICR_GITEA_TOKEN, AICR_WEBHOOK_SECRET

# 2. Edit config.yaml: set your Gitea URL, repo, and model

# 3. Build and start
docker compose up -d

# 4. Verify
curl http://localhost:8080/healthz
```

## Quick Start (Local Node.js)

```bash
# From the repository root:

# 1. Install and build
pnpm install
pnpm build

# 2. Set environment variables
source example/.env   # or export them manually

# 3. Start the server
node packages/cli/dist/index.js serve \
  --config example/config.yaml \
  --port 8080
```

## Workspace and configuration management

Multi-project workspaces, database-published configuration, and the migration
tooling from the design proposal are implemented in this release; this section
expands on the dynamic configuration summary above.

### Management UI

Open the dashboard **Config** tab (requires the admin auth env vars and the
optional `config_sources` block in [config.yaml](config.yaml)). It manages
providers, model groups, triggers, channels, workspaces, routes, and global
settings. Use **Stage changes** across pages to group related records, then
**Publish staged changes** once — publishing is one atomic revision. Reopening
and staging a record again preserves earlier edits; returning a field to its
published value removes that change. Drafts stay in the browser page and are lost
on reload. **Discard staged changes** also clears the corresponding editors. See the
[dashboard guide](../docs/site/src/content/docs/en/start/dashboard.md) for
conflicts, activation status, and version restore.

New providers can start from a **Platform preset** (Kimi For Coding, Kimi Open
Platform, Zhipu, Z.AI, Alibaba Cloud, Tencent Cloud, DeepSeek) which prefills
`kind`, `base_url`, `api_key_env` and `catalog_provider` — including the
Anthropic-compatible endpoints those platforms document. The endpoint table and
plan-key caveats are in
[LLM Providers and Models](../docs/site/src/content/docs/en/configuration/llm.md#platform-presets-dashboard);
the matching env var names are listed at the bottom of [.env.sample](.env.sample).

### Route preview

The routing **Preview** panel explains how an event would resolve — matched
workspace, layout, template variables, analysis and outputs — without saving
anything. It evaluates the durable head plus the currently staged draft, so
new rules can be verified before publishing. The same semantics are available
as `POST /api/admin/config/preview-route` with `{ "event": ..., "draft": ... }`;
the draft is optional, and a draft based on an older revision is answered
`409 revision_conflict` with the current `headRevision`.

### Store upgrades

The deployment database keeps a checksummed migration ledger for config and
PostgreSQL business tables; SQLite business tables retain their name-only
legacy ledger. Inspect or apply both namespaces
without starting the server:

```bash
# Read-only ledger report (JSON), exit 0
node packages/cli/dist/index.js migrate --status --config example/config.yaml
# Read-only gate: exit 0 clean, 1 when migrations are pending, 2 on drift
node packages/cli/dist/index.js migrate --check  --config example/config.yaml
# Apply pending migrations; exit 2 when the ledger is unsafe
node packages/cli/dist/index.js migrate --apply  --config example/config.yaml
```

Exactly one flag is required. `storage.database.migrate` controls the startup
behavior (`auto` / `verify`); `verify` refuses to boot a behind or drifted
ledger. Checksum drift and newer unknown schemas are never auto-repaired.

Before the first upgrade, stop ingress and claims on every old instance, drain
accepted work, confirm every old process has exited, and back up the database.
The current `serve` command handles SIGTERM/SIGINT by draining before closing;
wait for `AICR server drained and closed.` and process exit. A forced process
termination does not prove drain. Migration JSON reports reader/writer protocol
requirements (currently 1/1); database configuration documents accept v1/v2 only.

### Conflict precedence

File values win over database records: an entity whose id exists in the file
is locked there, and the database record for the same id is shadowed. Publishing
is compare-and-swap on the durable head: a changeset based on an older revision
fails with `409 revision_conflict` and the current `headRevision` — rebase the
staged changes and resubmit with the same `operationId`. Resubmitting an
already-committed operation with identical content returns the original
revision instead of forking; the same id with different content fails with
`operation_conflict`. A `202 committed_activating` result means the revision
is durable but not yet active locally — query
`GET /api/admin/config/operations/:operationId` before retrying anything.

## Automatic commit scheduling

Git push, P4 `change-commit`, and SVN `post-commit` notifications receive a
`202` response with `processing.receiptId` after storage accepts them. The
default delay is 300 seconds from first receipt; duplicate notifications do
not restart it. Use `queue.kind: sqlite` or `redis` to retain pending work
across restarts. The memory backend loses its queue on process exit.

The following schedule allows weekday evenings and mornings, plus all weekend:

```yaml
review:
  auto_commit:
    delay_seconds: 120
    queued_timeout_hours: 72 # terminal-skip queue entries/batches older than this; 0 disables
    schedule:
      timezone: Asia/Shanghai
      rules:
        - days: [mon, tue, wed, thu, fri]
          windows:
            - { start: "00:00", end: "13:00" }
            - { start: "18:00", end: "24:00" }
        - days: [sat, sun]
          windows:
            - { start: "00:00", end: "24:00" }
    exclude_sources:
      - id: git-ci
        vcs: git
        match:
          author_email: { regex: "^ci@", ignore_case: true }
      - id: p4-ci-client
        vcs: p4
        match:
          client: { glob: "ci-*" }
```

Set the same `review.auto_commit` fields under `workspaces.defaults` or
`workspaces.instances.<id>` to override global settings. `schedule` and
`exclude_sources` each replace their inherited value as a whole. An empty
`schedule.rules` removes time restrictions; an empty `exclude_sources` removes
exclusions. Omitted schedules allow all times; omitted timezones use UTC.
Windows include their start and exclude their end. An overnight window belongs
to its starting weekday. Already running reviews may finish after a window closes.

Queue expiration defaults to 72 hours from first acceptance, including metadata
preparation and initial delay. Waiting IM review requests share this bound and
notify their original conversation on expiration. Live executions are preserved.
Admin Queue supports Cancel/Requeue; Runs and Live support Terminate, and terminal
Runs support Re-review with the saved event and current configuration.

Enable `cancel` in an IM binding's command list to use `aicr cancel service abcdef12`,
`aicr cancel service before 3d`, or `aicr cancel before 2026-09-01T00:00:00+08:00`.
An explicit repository alias stays scoped even with `allow_all_repositories`.

To skip generated site deployments, exclude the branch before receiving a push or a PR/MR
targeting it. The nearest workspace or global list applies. An empty list clears inherited exclusions.

```yaml
review:
  exclude_branches: [gh-pages]
```

`include_branches` restricts automatic commit analysis to the listed branches
(it never touches PR/MR, comment, or issue flows):

```yaml
workspaces:
  instances:
    atframe-utils:
      review:
        auto_commit:
          include_branches: [main] # pushes to other branches are ignored at
                                   # receive time; [] clears an inherited list
```

Branchless P4/SVN hooks are never filtered by this list.
Use exact, case-sensitive branch names without `refs/heads/`; glob patterns and
regular expressions are not expanded. GitLab `Push Hook` uses the same filter
and receipt queue. All-zero before/after SHAs for branch creation/deletion are ignored.

`review.pull_request.include_target_branches` does the same for PR/MR analysis
based on the target (base) branch — `[main]` analyzes only PRs/MRs that merge
into `main`:

```yaml
workspaces:
  instances:
    atframe-utils:
      review:
        pull_request:
          include_target_branches: [main] # [] clears an inherited list
```

PR/MR events whose target branch cannot be determined (a failed PR-detail
fetch for a comment command) are allowed through.
Target branches use the same exact matching. A supplied empty or non-string
webhook target ref is invalid. Both lists apply only at reception; already
accepted receipts and deferred reviews retain their original admission.

The window gates every execution path. Outside it, automatic-commit batches
do not start, and asynchronous pull-request, issue, and comment processing
defers the first attempt and every retry to the next window (logged as
`trigger processing deferred by execution window` with the resume instant).
Repeated events for the same target merge into one pending re-review while a
run is deferred. With the observability store configured (`storage.database`
plus `admin`), deferrals persist and resume after a restart; otherwise they
are held in process memory and a restart drops them.

Pull-request events can use their own window via `review.pull_request.schedule`
(same shape as `auto_commit.schedule`, no receive delay or commit batching; unset everywhere
falls back to the auto-commit schedule). A deferred `/aicr review` comment
command posts a reply on the PR/MR stating the scheduled start.
Repeated outside-window events replace the pending target's envelope. The timer
and each actual attempt check the window; an already running analysis may finish
after it closes. The Events panel shows receipt decisions and scheduled times;
queued commits show an earliest eligible time, not a guaranteed start time.

A **submission source** means raw Git author name + email, P4 changelist
User + Client, or SVN `svn:author`, within one configured repository and stream.
One Git push stays one review unit, including multiple authors and merge commits.
Continuous, due single-author pushes may coalesce across deliveries up to 50
members; this bound never splits a push. A 550-commit push forms one batch, while
40-commit and 20-commit pushes stay separate. Mixed-author, merge and rewrite
pushes stay isolated. The atomic store limit is 4,096 members; oversized pushes
fail with `push_batch_too_large`. Internal exclusion gaps fail with
`exclusion_scope_conflict`; a continuous allowed suffix/prefix can still run.
Each commit belongs to one batch within its branch stream; another watched branch
has independent coverage. Queue lifetime counts from push admission rather than
commit dates. P4/SVN retain continuous same-source grouping up to 50 members;
hooks cover only the named revision, without discovering unnotified revisions.

Exclusion rules use OR between rules and AND between fields. Git accepts
`author_name`, `author_email`, `committer_name`, and `committer_email`; P4 accepts
`user` and `client`; SVN accepts `author`. Each field uses either `glob` or
RE2 `regex`. Missing required evidence is retried with a bounded budget, then
marked failed; it never silently passes an exclusion rule.

Completed execution checkpoints recover local result accounting without
repeating analysis or remote publication. An execution interrupted before
analysis finished replays fully; one interrupted during publication resumes
per-channel from persisted receipts, skipping the LLM and any channel with a
confirmed delivery and retaining original model usage (see `docs/output-channels.md`).
Remote operation journals query Git report markers and reuse Feishu application
UUIDs within their validity window. Unknown webhook sends are held for inspection.
An oversized journal stops publication; manual Retry retains its operation IDs.
Legacy checkpoints without a payload replay analysis and cannot reconstruct lost
remote identities. A terminal failure consumes one automatic recovery, then a
second terminal failure skips the batch and releases its stream. Inspect the
batch API's `publications` and `publicationOperations` before manually retrying.
Use SQLite/Redis for restart recovery; this does not guarantee exactly-once delivery.

## Eval Fixture Validation

The root CI pipeline validates benchmark fixtures without requiring LLM secrets:

```bash
pnpm build
pnpm eval:validate
```

`pnpm eval:validate` runs `aicr eval --validate-only`, which checks `eval/*.json`
shape and expected-problem contracts only. A full `aicr eval` run still loads the
configured review orchestration and calls the configured LLM, so keep that as a
separate environment-specific benchmark job with the required secrets.

## Model metadata catalog (M10 — available, opt-in)

AICR reads model parameters (context window, max output tokens, input/output/cache
pricing, and tool-call / vision / reasoning / structured-output capability flags)
from [models.dev](https://models.dev/) so you do not have to maintain them by hand.
It is disabled by default; enable it with `llm.model_catalog.enabled: true`. See
the commented `llm.model_catalog` block in [config.yaml](config.yaml) for the full
schema and `docs/ai/architecture.md` §3.13 for the contract.

How the lookup behaves:

- The refresh cache is stored in `storage.database` (SQLite by default) as a
  keyed `model_catalog` table, or in Redis via `storage.cache.redis` when
  `llm.model_catalog.cache.backend: redis` is selected. Redis requires
  `storage.cache.kind: redis` and a resolvable `redis.url_env`; use a unique
  `key_prefix` when sharing Redis across environments. The full `api.json` is
  parsed only at refresh time and upserted row by row, never re-parsed on each
  read.
- It only fetches `api.json` from the network when source-level refresh metadata
  is missing or older than `refresh_interval_hours` (default `24` = once per day);
  unknown model IDs do not trigger repeated remote fetches within the interval.
  Set `offline: true` to never touch the network.
- On a failed fetch it falls back to the stale cached row, then to a read-only
  snapshot bundled at build time from `github.com/anomalyco/models.dev` (seeded
  into the cache on demand).
- The resolved metadata fills compression thresholds, replaces the legacy flat
  cost estimate in `llm.budget` accounting, and feeds the model config handed to
  the built-in worker. Values you set on `llm.providers[]` and `model_catalog.overrides`
  always win over catalog data; missing fields are never fabricated. Set
  `catalog_id` on either a provider or a per-model override to map custom aliases
  to a specific models.dev entry.

The built-in worker requires context and output limits for each model. Keep the
catalog enabled, or give private aliases explicit limits in `model_catalog.overrides`.

### Model-chain quota failover

`llm.model_chain` defines named, ordered model groups.
`llm.default_model_chain` selects the global main group (default: `default`).
Both `workspaces.defaults.model_chain` and
`workspaces.instances.<id>.model_chain` can select another group, with the
instance taking precedence. Direct LLM calls and agent-backed reviews use
only the selected group for failover. When a provider explicitly reports an exhausted
account balance, billing-cycle allowance, spend limit, or plan quota, AICR
skips another attempt on that model and retries the same task with the next
entry. Agent-backed reviews rematerialize the complete runtime bundle for that
entry, so provider credentials, model limits, reasoning settings, and pricing
stay aligned with the model that actually runs. The completed run reports that
provider/model and increments `fallbackCount`.

A bare HTTP 429 is not enough to identify depleted quota. Providers also use
429 or `RESOURCE_EXHAUSTED` for short-lived rate limits and shared-capacity
pressure; those errors keep the configured `llm.retry` and `Retry-After`
behavior before model-chain fallback.

### Dedicated lifecycle-analysis model chain

Set `llm.triage_model_chain` when Git-service issue triage and
resolved-problem verification should use a different default model or fallback
order from code analysis. Set it to a group name in `llm.model_chain`.
`workspaces.defaults.triage_model_chain` overrides the global selection;
`workspaces.instances.<id>.triage_model_chain` overrides both. If omitted
at every layer, AICR reuses that workspace's main model and client.
To override a global triage group with the workspace main group, select the
same name explicitly.

```yaml
llm:
  model_chain:
    default:
      - { provider: my-llm, model: gpt-4o, role: heavy }
      - { provider: my-llm, model: gpt-4o-mini, role: light }
    fast:
      - { provider: my-llm, model: gpt-4o-mini, role: any }
    lifecycle:
      - { provider: my-llm, model: gpt-4o-mini, role: light }
      - { provider: my-llm, model: gpt-4o, role: any }
  default_model_chain: default
  triage_model_chain: lifecycle

workspaces:
  defaults:
    model_chain: default
  instances:
    service-a:
      model_chain: default
      triage_model_chain: lifecycle
    service-b:
      model_chain: fast
      triage_model_chain: fast
```

The snippet omits providers and source bindings. Each group must be non-empty;
its first entry is primary. Compression summaries select the first entry
matching `compression.summarize_model_role` within the workspace main group
(default: `light`), or use that group's first entry. Group declaration order
does not select the default. Missing groups and empty references fail
validation. Retry, budget, provider overrides, and model catalog remain global.

For migration, move the old main array to `llm.model_chain.default`. Move a
triage array to `llm.model_chain.lifecycle` and set
`llm.triage_model_chain: lifecycle`; remove an old empty triage array to
inherit. Both old array fields now fail with migration guidance.

The lifecycle chain covers issue/PR triage, Resolved markers in incremental
Gitea/GitHub PR summaries, and close/mark-resolved actions for
`gitea_problem_issue`, `github_problem_issue`, and `gitlab_problem_issue`.
Fingerprint disappearance,
reviewed-file coverage, and commit ancestry only select candidates. Missing
source, invalid model output, an LLM failure, or any decision other than an
explicit confirmation keeps the problem open.

## Context management (diff compression + agent auto-compaction)

AICR uses two complementary layers to prevent context-window overflows on large
PRs and changelists:

1. **Diff compression (AICR-side):** when the task context (diff + instructions)
   exceeds a token budget, AICR first tries to keep every changed line using
   local compression. If the complete textual diff cannot fit, AICR ranks files
   by hunk priority and uses up to 16 summary model requests, including retries and fallback. Files
   without a model summary retain their change status and hunk count within the
   compact diff's input budget. Raw hunks are selected using the same scoring.
   Sensible defaults are derived from the model's context window when the
   `compression` section is omitted; tune the commented `compression` block in
   [config.yaml](config.yaml) for production. See `docs/ai/architecture.md` §3.3.1.

2. **Agent auto-compaction (runtime-side).** `agent.context_compaction` lets the
   built-in Agent summarize its conversation during a review. It triggers at the
   lower of `threshold_percent` of the model's context window and `trigger_tokens`.
   Set `llm.model_catalog.overrides` for models whose catalog entries lack a
   context window or output limit.

## Auxiliary context repositories (multi-source context)

Reviews often depend on code outside the primary repository (shared libraries,
protocol definitions, internal SDKs). Declare auxiliary repositories per
workspace and AICR materializes a fresh read-only copy each review:

```yaml
workspaces:
  instances:
    my-repo:
      context_repositories:
        - alias: shared-lib            # path-safe, unique per workspace
          kind: git
          url: "https://github.com/my-org/shared-lib.git"
          ref: main                    # branch/tag pin (default: remote HEAD)
          token_env: SHARED_LIB_TOKEN  # http(s) only; injected via http.extraHeader, never persisted
        - alias: protocol-spec
          kind: svn
          repository_url: "https://svn.example.com/repos/protocol/trunk"
          revision: 1234               # optional pin
        - alias: perforce-lib
          kind: p4
          port: "ssl:p4.example.com:1666"
          user_env: P4USER
          ticket_env: P4TICKET
          depot_path: "//depot/lib/..."
```

Behavior contract (see `docs/ai/architecture.md` §3.2.2):

- Materialization runs once per review after changed files are known:
  git `clone --depth 1`, svn `export --no-auth-cache`, p4 `files -e` +
  `print -q` (never `p4 sync`). Auxiliary repositories are materialized per review.
- Container sandboxes get each repository as a read-only mount at
  `/workspace/context-repos/<alias>`; the native sandbox reads the host path
  directly. The task prompt lists the available aliases and revisions.
- The review worker reads these repositories through its sandbox.
- A failing repository is isolated (warning + `status: failed` in the run
  result); the review continues without it. `max_mb` (default 512) caps the
  materialized size.
- Connection details come only from `config.yaml`; webhook payloads cannot
  inject or rewrite auxiliary repositories. Reported problems must still
  reference files changed in the primary repository — auxiliary repositories
  are supporting evidence only.
- `workspaces.defaults.context_repositories` sets a default list; an instance
  list replaces it wholesale.
- SVN resolves an omitted revision before export and pins the exported content
  to that revision. Each retry starts with an empty directory; unresolved HEAD
  fails that alias. Local Podman and opt-in Feishu/LLM acceptance commands are in
  [the service guide](../docs/testing-services.md).

## Agent web search

`agent.web_search` is disabled by default. When enabled, the built-in Agent can
send public-source queries through Brave, Exa, Tavily, or a configured SearXNG
server. The AICR host tries eligible providers in the configured order and keeps
their credentials. Set workspace overrides for projects that use different
providers or keys. See the [Agent configuration guide](../docs/site/src/content/docs/en/configuration/agent.md#agentweb_search--agent-web-search-control).

## Runtime Image Baseline

The deployment image intentionally uses `debian:trixie-slim` as the distro base
and copies the Node LTS userspace from the official `node:lts-trixie-slim` image
(currently Node 24), so both stages share one Debian trixie baseline. Perforce
only publishes Ubuntu APT repos; its noble `p4-cli` build runs unchanged on
trixie's newer glibc, so the official Perforce package stays installable.

The runtime tool baseline includes:

- VCS: `git`, `git-lfs`, `subversion`, `p4`
- Search and inspection: `rg`, `fd`, `bat`, `eza`, `jq`, `tree`, `erd`,
  `dust`, `duf`, `hexyl`, `universal-ctags`
- Text and structured data: `sd`, `ugrep`, `yq`, `jaq`, `miller`
- Diff and logs: `delta`, `difft`, `lnav`, `tspin`
- Download and network: `aria2`, `xh`, `doggo`
- Process, watch, and benchmark: `procs`, `watchexec`, `hyperfine`, `fzf`
- Compression and archives: `pigz`, `zstd`, `ouch`
- Kubernetes and YAML: `kubectl`, `helm`, Mike Farah `yq`; use
  `kubectl kustomize` for Kustomize overlays when a standalone `kustomize`
  binary is not required
- Container clients: `podman`, `buildah`, `skopeo`, plus an optional Docker
  static CLI for Docker-compatible socket workflows
- Build and static analysis: `build-essential`, `cmake`, `ninja`,
  `pkg-config`, `clang`, `clang-format`, `clang-tidy`, `cppcheck`
- Python: `python3`, `python`, `pip`, `venv`, Python headers, setuptools,
  and wheel support
- Debugging and troubleshooting: `gdb`, `valgrind`, `shellcheck`, `strace`,
  `lsof`, `inotify-tools`, `curl`, `wget`, `dnsutils`, `iputils-ping`,
  `iproute2`, `tcpdump`, `netcat-openbsd`, `openssl`
- Data and sync helpers: `sqlite3`, `rsync`, `xxd`, `bsdextrautils`
- Patch and archive helpers: `diffutils`, `patch`, `unzip`, `zip`, `xz`,
  `tar`, `gzip`, `bzip2`, `zstd`, `lz4`

Most modern CLI tools come from the Debian trixie apt repositories. Tools that
trixie does not package (`doggo`, `jaq`, `difftastic`, `ouch`, `watchexec`,
`erdtree` → `erd`) or packages only in older versions (`dust`, `xh`, `procs`,
`tailspin` → `tspin`) are installed as pinned upstream GitHub release static
binaries on `amd64`/`arm64`; other architectures skip that layer. `tokei` is
intentionally absent (upstream publishes no binaries since v13 and the trixie
package is stuck at the 2023 release 12.1.2), `qsv` is absent (its ~100 MB
static binary is too heavy; `miller` covers CSV work), and `plocate` is absent
(its `updatedb` index is never built inside a container).

The Debian packages expose `fdfind` and `batcat`. The image adds
compatibility symlinks so agent guidance can consistently refer to `fd` and
`bat`. The container also ships `p4` directly, so deployment no longer depends
on bind-mounting a host-side Perforce binary.

Optional build args for `deploy/Dockerfile` / `deploy.sh`:

- `BASE_IMAGE=debian:trixie-slim`
- `NODE_IMAGE=node:lts-trixie-slim` (optional; omit this when the target host already rewrites registry pulls through a global mirror)
- `APT_MIRROR=http://mirrors.ustc.edu.cn/debian`
- `PERFORCE_APT_DISTRO=noble`
- `NPM_REGISTRY=http://mirrors.tencent.com/npm/`
- `PIP_INDEX_URL=https://mirrors.tencent.com/pypi/simple`
- `KUBERNETES_APT_REPO_BASE=https://mirrors.tencent.com/kubernetes_new/core:/stable:`
- `KUBERNETES_APT_REPO_VERSION=v1.36`
- `HELM_APT_REPO=https://packages.buildkite.com/helm-linux/helm-debian/any/`
- `HELM_APT_KEY_URL=https://packages.buildkite.com/helm-linux/helm-debian/gpgkey`
- `YQ_VERSION=v4.53.2`
- `YQ_DOWNLOAD_BASE=https://github.com/mikefarah/yq/releases/download`
- `GH_RELEASE_PREFIX=` (empty = direct GitHub; set a ghproxy-style prefix or
  internal cache root for networks that cannot reach github.com — applies to
  the pinned static CLI tools; yq still uses `YQ_DOWNLOAD_BASE`)
- `DOCKER_DOWNLOAD_MIRROR=https://mirrors.tencent.com/docker-ce/linux/static/stable/x86_64`

`deploy.sh` still accepts the old `APK_MIRROR` environment variable as a
compatibility alias, but new setups should use `APT_MIRROR`.

If the deployment host already exposes an HTTP proxy on TCP `3128`, `deploy.sh`
now auto-detects it and uses it for host-side downloads plus `podman build` /
`docker build` fetches. Explicit `HTTP_PROXY` / `HTTPS_PROXY` /
`NO_PROXY` environment variables still take precedence, and a loopback-only
proxy automatically switches the build to host networking so Dockerfile
downloads can still reach `127.0.0.1:3128`.

`APT_MIRROR` points at the Debian main archive root (for example
`http://mirrors.ustc.edu.cn/debian`); `deploy/Dockerfile` derives the security
entries by appending `-security` (`http://mirrors.ustc.edu.cn/debian-security`)
and rewrites both the deb822 `debian.sources` format and a legacy
`sources.list` before the first `apt-get update`, so the HTTP mirror works
without a pre-bootstrap CA fetch. All Debian release architectures share one
archive root — there is no `ubuntu-ports`-style split.

Tencent mirrors provide the Kubernetes `kubernetes_new` apt path used above.
No dedicated `mirrors.tencent.com/helm/`, `mirrors.tencent.com/yq/`, or GitHub
release endpoint was verified; for fully internal builds, point the Helm/yq
args at an internal cache that preserves the same repository layout, and set
`GH_RELEASE_PREFIX` to a mirror prefix (or rely on the `deploy.sh` build-proxy
autodetect) for the pinned static CLI tools downloaded from GitHub releases.

If your deployment host reaches external HTTPS repositories through a corporate
proxy or local mirror with a private root CA, copy the required `.crt` files
into `deploy/extra-ca/` before building. `deploy/Dockerfile` installs those
extra certificates before fetching external keys, npm packages, or release
artifacts.

If the target host already configures Podman/Docker registry mirrors globally,
leave `NODE_IMAGE` unset and let the default `node:lts-trixie-slim` pull flow
use that host-level configuration.

## Built-in Agent deployment verification

Use the release image with `AICR_REQUIRE_AGENT_V2=1`, `agent.default: builtin`,
an enabled orchestration profile in `execute` mode, and persistent storage. Load
model credentials from environment variables or managed credentials. See the
[orchestration example](builtin-agent-orchestration.md) for the policy fields.

1. Run the [CLI dry-run](#cli-one-shot-review-dry-run) on a fixed change in an
   isolated workspace. Verify the v2 task ID, selected model, and zero dispatches.
2. Submit the same fixed change from an isolated webhook or trigger with a test
   output channel. Follow the v2 task ID to its node attempt, reviewed revision,
   model request receipts, and report. Check that replaying the event does not
   send a second report.
3. If the Agent Improvement Loop is enabled, check the diagnosis after the task
   finishes. Follow the knowledge directory's `INDEX.md` to a problem card when
   a supported signal is recorded.

## Docker (without Compose)

```bash
# Build
docker build -t aicodereviewer -f deploy/Dockerfile .

# Run
docker run -d \
  --name aicr \
  --env-file example/.env \
  -e AICR_REQUIRE_AGENT_V2=1 \
  -p 8080:8080 \
  -v $(pwd)/example/config.yaml:/app/config.yaml:ro \
  -v aicr-data:/app/data \
  -v aicr-workspaces:/app/workspaces \
  -v aicr-logs:/app/logs \
  aicodereviewer
```

### Docker Socket backend

`docker_socket` uses the same container contract as `docker` but identifies runs that access the Docker daemon through a Unix socket. Configure it when the service itself runs inside a container that mounts `/var/run/docker.sock`:

```yaml
agent:
  sandbox:
    kind: docker_socket
    engine: docker
    image: ghcr.io/owent/aicr-agent:latest
```

No additional Docker Engine API client is required; AICR still invokes the `docker` CLI and relies on the host socket being available to the service container.

### Agent timeout and process cleanup

`agent.timeout_seconds` is a hard cap on an agent run. When it fires, the sandbox kills the **whole process tree** (the agent binary plus its worker subprocesses), not just the direct child, so a run cannot overrun the budget by leaving orphaned workers behind. If reviews ever appear to hang or get progressively slower across retries, restart the AICR container — the runtime reaps any lingering agent processes.

### Nested container sandbox (AICR inside a container)

When AICR itself runs inside a container and you want sandbox-spawned child containers for agent isolation, enable the nested container sandbox in `deploy.sh`:

```bash
AICR_ENABLE_CONTAINER_SANDBOX=true bash deploy/deploy.sh
```

This tells `deploy.sh` to:

1. Download a Docker static binary into the build context when Docker-compatible
  socket clients are needed.
2. Mount the host user-level Podman socket into the AICR container.
3. Set `CONTAINER_HOST` for the native `podman` CLI and `DOCKER_HOST` for the
  Docker CLI so both route to the host Podman service.
4. Add `--userns=keep-id --group-add keep-groups` so the container user can access the socket.

When nested container sandboxing is disabled, `deploy.sh` still creates an empty `deploy/docker-static` placeholder in the source build context so clean syncs do not fail the Dockerfile's optional `COPY` step. The runtime image removes this empty placeholder rather than installing a zero-byte `docker` executable.

Requirements on the host:

```bash
# Enable user-level Podman socket (rootless)
systemctl --user enable --now podman.socket
```

Prefer native Podman when reviewing containerized workloads through the host
Podman socket:

```yaml
agent:
  sandbox:
    kind: podman
    engine: podman
```

For Docker-compatible workflows, set `sandbox.kind: docker` and let the Docker
CLI inside the container talk to Podman through `DOCKER_HOST`:

```yaml
agent:
  sandbox:
    kind: docker
    engine: auto
```

See `docs/podman.md` for full details and troubleshooting.

## Configuring Gitea Webhook

After the server is running, add a webhook to your Gitea repository:

1. Go to **Repository → Settings → Webhooks → Add Webhook → Gitea**
2. **Target URL**: `http://<aicr-host>:8080/webhooks/gitea`
3. **Content type**: `application/json`
4. **Secret**: the same value as `AICR_WEBHOOK_SECRET` in your `.env`
5. **Events**: check `Pull Request`. For active re-review when a reviewer is
   requested, also enable the Gitea/Forgejo pull request review request event
   (`pull_request_review_request`); AICR triggers on the `review_requested`
   action and ignores `review_request_removed`.
6. Save

For GitHub repositories using a **GitHub App**, configure the App's webhook URL to
`http://<aicr-host>:8080/webhooks/github` (or the public reverse-proxy URL), set
its webhook secret to the same value as `AICR_GITHUB_APP_WEBHOOK_SECRET`, and
select the repositories you want AICR to access. Subscribe the App to **Pull
requests**, **Push**, **Issues**, and **Issue comment** events. AICR handles the
`pull_request` `review_requested` action as a PR re-review trigger.

If you continue to use a personal access token (PAT) instead of a GitHub App, point
a repository webhook at the same URL, set the same HMAC secret as
`AICR_GITHUB_WEBHOOK_SECRET`, and subscribe to **Pull requests**.

---

## Manual Re-review Comment Commands

On supported PR/MR comment events, users can request a fresh review without
changing the branch:

- `/aicr review`
- `/review`

The server translates those comments into normal `ReviewEvent` objects. In async
mode, repeated commands for the same target are coalesced: the current review
finishes first, then AICR runs one final re-review using the latest event.

For GitHub PR comments, configure a trigger `token_env` (or a GitHub App `app`
block — see below) so AICR can fetch PR head/base SHA and branch details. If
that fetch is unavailable, AICR still uses the PR URL from the comment payload
as the deduplication identity instead of collapsing unrelated PRs into an
`unknown` target.

For GitHub output channels that write back to the repository, the same
`token_env` (or GitHub App `app` token, or a channel-level override) must be an
outbound API credential, not the webhook secret. `github_problem_issue`
specifically needs repository Issues read/write permission. Selecting **Issues**
or **Issue comments** in the GitHub webhook event list only controls which
inbound events are delivered to AICR; it does not grant REST API permissions.
If you use a GitHub App, update the repository permission and reinstall/refresh
the installation before retrying.

For GitLab output channels, the trigger/channel `token_env` must hold a PAT with
the `api` scope (`read_api` is insufficient for `gitlab_problem_issue`, which
creates/updates issues). Assignee handling is GitLab-specific: assignees who are
not project members are silently dropped, and GitLab CE effectively supports a
single assignee (the plural `assignee_ids` field is a Premium feature; AICR
sends one assignee via `assignee_id`). A user becomes assignable only after
GitLab finishes its asynchronous member-authorization propagation, so a review
published seconds after adding a project member may lose the assignee.

### GitHub App authentication (M12)

GitHub outbound auth accepts either a static string via `token_env` (a personal
access token) or a native GitHub App `app` block. The `app` block lets AICR
sign an RS256 App JWT with `node:crypto` (zero new dependencies), exchange it
for an installation access token, and auto-refresh that token before it expires
(~1 hour). This replaces the impractical approach of pasting an externally
minted installation token that expires.

Configure a GitHub trigger with `app` auth:

```yaml
triggers:
  - name: github-app
    kind: github
    base_url: https://github.com            # GHE: set to your host; API derived as {base_url}/api/v3
    app:
      app_id: "123456"                       # numeric App ID (or use client_id)
      # client_id: "Iv1.0123456789abcdef"    # alternative issuer (GitHub-recommended)
      private_key_env: AICR_GITHUB_APP_PRIVATE_KEY   # PEM or base64 PEM in env
      # private_key_path: /run/secrets/github-app.pem  # alternative: mounted .pem file
      # installation_id: "7890123"           # optional; auto-resolved per repo if omitted
    webhook_secret_env: AICR_GITHUB_APP_WEBHOOK_SECRET
    repos:
      - { match: "my-org/my-repo", workspace: github-my-repo }
```

`app` and `token_env` are mutually exclusive on the same trigger. If a channel
has its own `token_env`, it takes priority over the trigger-level `app` token.

The trigger `base_url` is the **host** (`https://github.com` or a GHE host); AICR
uses it for the App JWT and git clone, and automatically derives the REST API
base (`https://api.github.com` or `{host}/api/v3`) for GitHub output channels
routed through this trigger. Configs that already point `base_url` at the API
URL (for example `https://ghe.example.com/api/v3`) keep working unchanged.

**App permissions** (minimum): Contents `Read`, Pull requests `Read/Write`,
Issues `Read/Write`, Metadata `Read`. **Subscribe to events**: Pull request,
Push, Issue comment, Issues. Webhook signature verification
(`x-hub-signature-256` + webhook secret) works for both Apps and PATs.
`installation` and `installation_repositories` webhook events are not review
events and return `202 unsupported_event`.

#### Creating the GitHub App

1. Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub
   App**. (For organization-owned repos, use **Organization settings → Developer
   settings → GitHub Apps → New GitHub App** so the App installs org-wide.)
2. **GitHub App name**: any name (e.g. `my-org-aicr`).
3. **Homepage URL**: your AICR public URL or any valid URL.
4. **Webhook → Active**: check it.
5. **Webhook URL**: `http://<aicr-host>:8080/webhooks/github` (or the public
   reverse-proxy URL).
6. **Webhook secret**: generate a strong secret (`node -e
   "console.log(require('crypto').randomBytes(32).toString('hex'))"`) and paste
   it. This value goes into `.env` as `AICR_GITHUB_APP_WEBHOOK_SECRET`.
7. **Repository permissions**:
   - Contents: **Read-only**
   - Pull requests: **Read and write**
   - Issues: **Read and write**
   - Metadata: **Read-only** (required, auto-selected)
8. **Subscribe to events**: check **Pull request**, **Push**, **Issue
   comment**, **Issues**.
9. **Where can this GitHub App be installed?** — choose **Only on this account**
   (or **Any account** if repos span multiple accounts/orgs; the App must be
   made public first).
10. Click **Create GitHub App**.
11. On the resulting **General** page, note **App ID** (numeric) and **Client
    ID** (`Iv1.…` or `Iv2.…`). Either can be used as `app_id` / `client_id`.
12. Scroll to **Private keys → Generate a private key**. A `.pem` file downloads
    automatically — this is the **only** time GitHub shows it. Keep it safe.
13. **Install the App**: visit the App's install URL (or **Settings → Integrations
    → Applications → Install**) and select the repositories AICR should review.
    A repository that is not selected will return `404` when AICR resolves the
    installation token.

#### Using the private key (PEM)

AICR accepts the private key as either a mounted `.pem` file or a base64-encoded
environment variable:

- **`private_key_env`** (recommended for `.env`-based deployments): base64-encode
  the `.pem` and store the result:

  ```bash
  # Linux / macOS
  base64 -w0 app.private-key.pem        # Linux
  base64 -i app.private-key.pem         # macOS

  # Windows PowerShell
  [Convert]::ToBase64String([IO.File]::ReadAllBytes('app.private-key.pem'))
  ```

  Put the output in `.env`:

  ```bash
  AICR_GITHUB_APP_PRIVATE_KEY=LS0tLS1CRUdJTi...
  ```

- **`private_key_path`** (alternative): mount the raw `.pem` file into the
  container and reference its path. Useful when you prefer not to base64-encode.

AICR accepts either raw PEM text or base64-encoded PEM in the env var, so both
`-----BEGIN RSA PRIVATE KEY-----...` and `LS0tLS1CRUdJTi...` work. If you rotate
the key, regenerate it in GitHub, update the env var, and restart the container.

#### GitHub PAT authentication (legacy)

A personal access token (PAT) is simpler to set up but does not auto-refresh and
must be rotated manually. Use it when you cannot deploy a GitHub App:

```yaml
triggers:
  - name: github
    kind: github
    base_url: https://github.com
    token_env: AICR_GITHUB_TOKEN
    webhook_secret_env: AICR_GITHUB_WEBHOOK_SECRET
```

**Creating a classic PAT:**

1. Go to **GitHub → Settings → Developer settings → Personal access tokens →
   Tokens (classic) → Generate new token (classic)**.
2. Select the **`repo`** scope (covers Contents, Pull requests, Issues,
   Metadata).
3. Generate, copy the token (`ghp_…`), and store it in `.env` as
   `AICR_GITHUB_TOKEN`.

**Creating a fine-grained PAT** (recommended over classic for least-privilege):

1. Go to **GitHub → Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token**.
2. **Repository access**: select **Only select repositories** and pick the repos
   AICR will review.
3. **Permissions → Repository permissions**:
   - Contents: **Read-only**
   - Pull requests: **Read and write**
   - Issues: **Read and write**
   - Metadata: **Read-only**
4. Generate, copy the token (`github_pat_…`), and store it in `.env` as
   `AICR_GITHUB_TOKEN`.

> **Note**: when using a PAT instead of a GitHub App, you must add a
> **repository-level webhook** to each repo (pointing at
> `/webhooks/github`, with the HMAC secret) because a PAT has no App-level
> webhook. A GitHub App's webhook is configured once on the App and covers all
> installed repos.

See `docs/ai/architecture.md` §3.2.1 for the contract and `docs/ai/milestones/M12.md` for delivery evidence.

## PR/MR Summary Update Strategy

`gitea_pr_review` and `github_pr_review` default to
`review_update_strategy: update_existing`. AICR manages one scoped summary
comment per channel, identified by hidden `aicr:managed`, `aicr:scope`, and
`aicr:problems` markers. Later runs update the same comment, keep still-open
issues visible, and ask the lifecycle-analysis model to verify disappeared
fingerprints against current source before moving them into a Resolved section.

Set `review_update_strategy: always_new` on a PR review channel if you prefer a
new summary comment for every run.

---

## Authentication & Secret Configuration

AICodeReviewer supports **three layers** of authentication:

| Layer             | Scope         | What it protects                                              | Config location                              |
| ----------------- | ------------- | ------------------------------------------------------------- | -------------------------------------------- |
| Webhook HMAC      | Per-trigger   | Verifies inbound webhook is from the real VCS (`/webhooks/*`) | `triggers[].webhook_secret_env`              |
| Server API key    | Global        | Protects `/triggers/*` routes (P4, custom scripts, etc.)      | `server.auth.api_key_env`                    |
| Workspace API key | Per-workspace | Same as server, but with workspace-specific keys              | `workspaces.instances.<id>.auth.api_key_env` |

The observability dashboard has a separate super-admin login (`admin.*`) and
does not reuse webhook HMAC or trigger API keys.

### Admin dashboard and storage

Set `admin.username_env` plus either `admin.password_env` or
`admin.password_hash_env` to enable the built-in dashboard:

- `GET /dashboard` and `GET /` serve the embedded SPA.
- `POST /api/admin/login` returns a Bearer session token.
- `GET /api/admin/stats` returns all-time, today, this-week, and this-month
  statistics, plus project/provider/recent-run data.
- `GET /api/admin/runs` lists recent runs with branch, revision, and commit
  time; `GET /api/admin/runs/live` lists analyses currently running in this
  process (worker slot, run ID, task, phase, cumulative tokens/requests/cost).
  Live cards show usage as the built-in worker reports it. Refresh defaults to manual, with
  optional 5/15/30/60-second polling while Live is visible.

The current built-in store is SQLite + Drizzle at
`storage.database.sqlite.path` (default `/app/data/aicr.sqlite`). The schema
already reserves Postgres, Redis cache, and S3-compatible object storage config
under top-level `storage.*`, but the M8 dashboard runtime currently uses SQLite
only. Keep secrets in `.env`; `config.yaml` should contain env var names only.

> **Important**: `/webhooks/*` routes (Gitea, GitHub, GitLab) are protected **only by HMAC**.
> `/triggers/*` routes (P4, etc.) are protected by **API key**.
> These two layers are independent — webhook HMAC and API key are never combined on the same request.

### Layer 1: Webhook HMAC (per-trigger, recommended)

Each trigger kind uses a specific verification mechanism:

| Trigger kind            | Config field         | Mechanism        | HTTP header             | How to set on VCS side        |
| ----------------------- | -------------------- | ---------------- | ----------------------- | ----------------------------- |
| **gitea** / **forgejo** | `webhook_secret_env` | HMAC-SHA256      | `x-gitea-signature-256` | Gitea webhook → Secret field  |
| **github**              | `webhook_secret_env` | HMAC-SHA256      | `x-hub-signature-256`   | GitHub webhook → Secret field |
| **gitlab**              | `webhook_secret_env` | Token comparison | `x-gitlab-token`        | GitLab webhook → Secret token |
| **p4**                  | `server.auth`        | API key          | `x-api-key`             | p4-trigger.sh sends API key   |
| **svn**                 | `server.auth`        | API key          | `x-api-key`             | svn-trigger.sh sends API key  |

GitHub and GitLab can each define **multiple trigger profiles on the same route** (`/webhooks/github` or `/webhooks/gitlab`). Use separate trigger names when repositories need different outbound tokens, webhook secrets, or file filters; AICR picks the final profile by the verified credential plus the repository identity from the webhook payload.

**Generate a secret:**

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Config example:**

```yaml
triggers:
  - name: gitea
    kind: gitea
    webhook_secret_env: AICR_WEBHOOK_SECRET  # env var holding the secret
```

**If `webhook_secret_env` is omitted, webhook signature verification is skipped** (not recommended for production).

### Layer 2: Server-level API key (triggers only, optional)

Protects `/triggers/*` routes with a shared API key. VCS webhooks (`/webhooks/*`)
are NOT affected — they use HMAC instead (see Layer 1).

Callers of trigger endpoints must send `X-API-Key: <key>` or `Authorization: Bearer <key>`.

```yaml
server:
  auth:
    api_key_env: AICR_API_KEY    # env var holding the global API key
    enabled: true                 # set false to temporarily disable
```

### Layer 3: Per-workspace API key (optional override)

Individual workspaces can have their own API keys:

```yaml
workspaces:
  instances:
    my-repo:
      source_repo: { trigger: gitea, repo: "org/repo" }
      auth:
        api_key_env: AICR_MY_REPO_API_KEY
        enabled: true
```

Both global and workspace keys are accepted — a request is allowed if it matches **any** configured key.

### P4 trigger script with API key

The P4 trigger endpoint (`/triggers/p4`) requires an API key when `server.auth`
is configured. Use the bundled `p4-trigger.sh`; it includes the `X-API-Key`
header and does not run `p4 describe` by default:

```bash
export AICR_URL="http://<aicr-host>:8080"
export AICR_API_KEY="<same value as server.auth.api_key_env>"

/path/to/p4-trigger.sh 12345 submitter-user submitter-client
```

`AICR_DEPOT_PATH` is optional. Leave it unset to use the P4 `depot_path`
configured in AICR server `config.yaml`; set it only when one script must
override the server-side depot for a special case.

Register the trigger with `%change% %user% %client%` so the script can forward
submitter metadata without needing to query P4 from inside the p4d process.
AICR treats the configured P4 client/workspace as the analysis workspace only;
it does not display that value as the submitter workspace when `%client%` is
omitted.

### Quick reference: which secrets go where

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ .env (environment variables — never committed to git)                        │
│                                                                            │
│ ── Inbound: Webhook HMAC secrets (protect /webhooks/*) ──                │
│ AICR_WEBHOOK_SECRET=7f3a...              ← shared with Gitea webhook     │
│ AICR_GITHUB_APP_WEBHOOK_SECRET=b2c1...       ← shared with GitHub App      │
│ AICR_GITLAB_WEBHOOK_SECRET=d4e5...           ← shared with GitLab webhook  │
│                                                                            │
│ ── Inbound: API key (protects /triggers/* like P4/SVN) ──                  │
│ AICR_API_KEY=c6d7e8f9...                 ← p4-trigger.sh / svn-trigger.sh  │
│                                                                            │
│ ── Outbound: AICR calls external services ──                               │
│ AICR_LLM_API_KEY=sk-...                    ← AICR → LLM API              │
│ AICR_GITEA_TOKEN=4b5d...                   ← AICR → Gitea API            │
│ AICR_P4USER=p4-ci                        ← AICR → P4 server            │
│ AICR_P4PASSWORD=vUF_...                    ← AICR → P4 server            │
│ AICR_FEISHU_SECRET=3Ob2...                 ← AICR → Feishu API           │
│                                                                            │
│ ── Outbound: GitHub App (recommended for GitHub) ──                        │
│ AICR_GITHUB_APP_PRIVATE_KEY=LS0t...           ← base64 PEM                │
│ AICR_GITHUB_TOKEN=ghp_...                  ← (legacy) GitHub PAT          │
└────────────────────────────────────────────────────────────────────────────┘
```

## File Reference

| File                          | Purpose                                                    |
| ----------------------------- | ---------------------------------------------------------- |
| `config.yaml`                 | Main configuration — LLM, triggers, outputs, workspaces    |
| `.env.sample`                 | All environment variables with descriptions                |
| `docker-compose.yaml`         | Docker Compose stack definition                            |
| `p4-trigger.sh`               | Perforce change-commit trigger script skeleton             |
| `svn-trigger.sh`              | Subversion post-commit hook trigger script skeleton        |
| `../deploy/Dockerfile`        | Multi-stage Docker build                                   |
| `../docs/ai/index.md`         | AI-facing docs map                                         |
| `../docs/output-channels.md`  | MCP report contract and output rendering guide             |

## Adding More Repositories

Add additional entries under `workspaces.instances` in `config.yaml`:

```yaml
workspaces:
  instances:
    my-first-repo:
      source_repo:
        trigger: gitea
        repo: "my-org/first-repo"
      outputs:
        line_comments: [gitea-pr-review]
        summary: [gitea-pr-review]

    my-second-repo:
      source_repo:
        trigger: gitea
        repo: "my-org/second-repo"
      outputs:
        line_comments: [gitea-pr-review]
        summary: [gitea-pr-review]
```

### Per-repo GitHub / GitLab profiles on one webhook route

When two GitHub or GitLab repositories need different auth or filtering rules,
define one trigger profile per repo (or per repo family) and bind each
workspace to the matching `source_repo.trigger`:

```yaml
triggers:
  - name: github-core
    kind: github
    token_env: AICR_GITHUB_CORE_TOKEN
    webhook_secret_env: AICR_GITHUB_CORE_WEBHOOK_SECRET

  - name: github-external
    kind: github
    token_env: AICR_GITHUB_EXTERNAL_TOKEN
    webhook_secret_env: AICR_GITHUB_EXTERNAL_WEBHOOK_SECRET
    include_cr_file: ["**/*.ts", "**/*.tsx"]

workspaces:
  instances:
    core-repo:
      source_repo:
        trigger: github-core
        repo: "my-org/core-repo"

    external-repo:
      source_repo:
        trigger: github-external
        repo: "partner-org/external-repo"
```

This keeps each repo on its own outbound token, webhook secret, and file-filter
set while still using the standard `/webhooks/github` or `/webhooks/gitlab`
endpoint.

## Zero-Problem Output Policy

Use `no_problems.action` to decide whether successful reviews with no actionable
problems should notify each channel. The default sample keeps notification
channels quiet and lets individual workspaces/channels opt in when an audit
trail is required.

```yaml
outputs:
  no_problems: { action: suppress }
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      webhook_url_env: AICR_FEISHU_WEBHOOK
      no_problems: { action: suppress }

workspaces:
  instances:
    critical-service:
      source_repo: { trigger: gitea, repo: "my-org/critical-service" }
      outputs:
        summary: [feishu-code-review]
        channel_overrides:
          feishu-code-review:
            no_problems: { action: publish }
```

If all selected summary channels suppress a zero-problem result, the run is
recorded as skipped with `skipReason="no_problems_suppressed"`.

If an agent repair attempt only returns prose such as “no actionable problems”
or “no reviewable code”, AICR normalizes it to `skipReason="lgtm"` or
`skipReason="no_reviewable_code"` so IM channels do not receive a format-repair
fallback message.

## AICR Label Management

AICR can skip reviews based on labels and auto-tag PRs/MRs/issues when processing.

```yaml
review:
  labels:
    ignore: ["aicr:ignore", "aicr-ignore"]  # skip review if any label matches
    auto_tag: "aicr"                         # fixed tag added when AICR starts
    reviewed_tag: "aicr:reviewed"            # tag added when review completes
```

- **Ignore labels**: Checked at the webhook layer. If a PR/MR/issue carries any
  configured ignore label, AICR returns immediately without scheduling a review.
- **Auto tags**: Applied by output dispatchers (`gitea_pr_review`, `github_pr_review`,
  `gitlab_mr_review`, `gitea_issue`, `gitea_problem_issue`, `github_problem_issue`,
  `gitlab_problem_issue`) when publishing results.
  Tags are created automatically if they do not exist.
- **Workspace override**: Set per-workspace `review.labels` to customize behavior
  for individual repositories.

## Managed Problem Issue Lifecycle Limit

`gitea_problem_issue`, `github_problem_issue`, and `gitlab_problem_issue`
reconcile stale managed issues
by listing only the most recent open issues. Configure the cap globally under
`review.problem_issue.max_recent_issues` and override it per workspace when a
repository needs a tighter or looser lifecycle scan.

Closing and mark-resolved actions use the workspace-resolved
`triage_model_chain` group (or inherit its main group). File coverage and commit ancestry are checked first; the
issue remains open unless the model then confirms the old diagnostic is fixed
in the current source. Same-scope race duplicates are still cleaned up without
model analysis because they represent duplicate managed identities, not a code
resolution decision.

When `issue_mode` is `consolidated` (the default), AICR uses a **target-aware
scope fingerprint** to group problems: push events key by batch (`headSha`),
so different push batches and different committers stay in separate issues;
pull-request events key by pull number, so a single PR issue is updated across
every commit push. Manual, scheduled, and other non-push/non-PR targets fall
back to a repo-wide scope.

If one configured output channel cannot publish, AICR logs the channel failure
and continues trying the remaining routed channels. A run where every dispatch
attempt fails is reported as `skipped` with `skipReason: output_dispatch_failed`
instead of `review_orchestration_failed`, so the review result and failure cause
remain visible without poisoning the trigger queue.

```yaml
review:
  problem_issue:
    max_recent_issues: 30  # default; valid range is 1..200

workspaces:
  instances:
    latency-sensitive-service:
      review:
        problem_issue:
          max_recent_issues: 10
```

If a repository has more open managed issues than the limit, fingerprints
outside the recent window are not deduplicated or closed in that run. Later
runs, or a temporarily raised cap, can be used for large cleanup runs.

## Non-PR Target Links

Built-in templates render `target.markdownLink` / `target.displayText` instead
of assuming every review is a PR. Gitea, Forgejo, GitHub, and GitLab commit
links are derived from trigger `base_url`, repo, and revision. P4/SVN/internal
systems can provide explicit URL templates:

```yaml
triggers:
  - name: p4-main
    kind: p4
    depot_path: "//depot/main"
    change_url_template: "https://swarm.example.com/changes/{{revision}}"
  - name: svn-main
    kind: svn
    repository_url: "https://svn.example.com/repos/project/trunk"  # required for /triggers/svn
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
```

Template variables are URL-encoded before substitution. Use simple revision or
commit variables for path segments, and prefer automatic derivation for Git
providers when possible.

## CLI One-shot Review (dry-run)

Run a single review without starting the server:

```bash
export AICR_LLM_API_KEY=sk-xxx

node packages/cli/dist/index.js review \
  --config example/config.yaml \
  --repo "my-org/my-repo" \
  --provider gitea \
  --source-root . \
  --dry-run
```

### Check findings on evaluation fixtures

With an authorized model chain, run `node packages/cli/dist/index.js eval --config example/config.yaml --eval-dir eval --verify-candidates 8` to allow up to eight extra requests after scoring. Check `verification.lostMatches` for regressions and `verification.results` for separate defect and fix verdicts. Omit the flag to skip verification. Use `eval --validate-only` for a local fixture check without model calls.

---

## SVN Repository Configuration

AICodeReviewer supports Subversion commit triggers through a dedicated
`/triggers/svn` endpoint. The SVN server post-commit hook forwards minimal
metadata (revision, author, optional changed files) to AICR, and the server
uses `triggers[].repository_url` plus its own SVN credentials to fetch the
actual diff. Payload repository URL fields are ignored so an inbound hook cannot
switch the reviewed repository.

The adapter keeps the fetch narrow:

- `svn diff --summarize` lists changed paths.
- `svn cat -r <revision>` materializes only changed files and later
  `aicr.fetch_more_context` related files.
- `svn diff --git` compares explicit base/head trees. The adapter removes SVN
  revision labels and normalizes paths against `svn info` so diff, fetched
  files, and findings share one scope-relative path; copies use their destination.
- `watch_path`, `include_cr_file`, and `exclude_cr_file` use the same filtering
  semantics as P4.

### 1. Configure the SVN trigger in `config.yaml`

```yaml
triggers:
  - name: svn-main
    kind: svn
    repository_url: "https://svn.example.com/repos/project/trunk"  # required for /triggers/svn
    username_env: AICR_SVN_USER       # optional
    password_env: AICR_SVN_PASSWORD   # optional
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
    watch_path:
      - "src/"
      - "include/"
    include_cr_file:
      - "**/*.cpp"
      - "**/*.h"
    exclude_cr_file:
      - "**/*.gen.cpp"

workspaces:
  instances:
    svn-main:
      source_repo:
        trigger: svn-main
        repo: "https://svn.example.com/repos/project/trunk"
      outputs:
        summary: [feishu-code-review]
```

SVN credentials are read from environment variables named in config. The adapter
passes them to the SVN CLI non-interactively and redacts configured passwords
from command errors, but production deployments should still prefer a scoped
read-only SVN service account.

### 2. Register the post-commit hook on the SVN server

In your repository `hooks/` directory, create a `post-commit` executable:

```bash
#!/bin/bash
REPOS="$1"
REV="$2"

export AICR_URL="http://<aicr-host>:8080"
export AICR_API_KEY="<same value as server.auth.api_key_env>"

/path/to/svn-trigger.sh "$REPOS" "$REV"
```

Make it executable:

```bash
chmod +x /path/to/svn/repo/hooks/post-commit
```

### 3. Create the trigger script

Copy [`svn-trigger.sh`](svn-trigger.sh) to the **SVN server host** (not inside
the AICR container) and make it executable:

```bash
cp example/svn-trigger.sh /path/to/svn-trigger.sh
chmod +x /path/to/svn-trigger.sh
```

Set these environment variables on the SVN server:

| Variable              | Required | Description                                                                                              |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `AICR_URL`            | Yes      | AICR server address, e.g. `http://10.64.8.2:8090`                                                        |
| `AICR_API_KEY`        | Yes      | Must match `server.auth.api_key_env` in `config.yaml`                                                    |

The script requires `jq` on the SVN server host to safely encode `svnlook`
metadata as JSON. It uses `svnlook` (always available in the SVN server
environment) to read author, log message, and changed paths, then POSTs JSON to
`/triggers/svn`. It does not send a repository URL; AICR always uses the
server-side `repository_url` configured in `config.yaml`. It logs failures
locally and exits successfully so the async reviewer never blocks the commit
path.

### 4. Test manually

```bash
# Without API key (will fail if server.auth is enabled):
curl -X POST http://localhost:8080/triggers/svn \
  -H "Content-Type: application/json" \
  -d '{"revision":"123","author":"testuser","files":["src/app.cpp"]}'

# With API key:
curl -X POST http://localhost:8080/triggers/svn \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"revision":"123","author":"testuser","files":["src/app.cpp"]}'
```

A successful response returns `{"accepted": true, ...}`.

---

## P4 (Perforce) Trigger Configuration

AICodeReviewer supports Perforce change-commit triggers. When a changelist is
submitted, P4 calls a script on the server that forwards the change details to
the AICR server.

### 1. Configure the P4 trigger in `config.yaml`

```yaml
triggers:
  - name: p4-main
    kind: p4
    port: "ssl:perforce.corp:1666"       # P4 server address:port
    user_env: AICR_P4USER                 # env var for P4 username
    password_env: AICR_P4PASSWORD         # env var for P4 password or ticket
    depot_path: "//depot/main"            # depot or stream path
    workspace: "aicr-p4-main"             # P4 workspace/client name (auto-created if deleted on the server)
    # File filtering (all optional, omit = analyze everything)
    watch_path:
      - "src/"
      - "include/"
    include_cr_file:
      - "**/*.cpp"
      - "**/*.h"
    exclude_cr_file:
      - "**/*.gen.cpp"
      - "**/*.pb.h"
```

When `port` uses the `ssl:` prefix and the server fingerprint is not trusted
yet (first connection or a key rotation), the AICR server-side adapter runs
`p4 trust -y` once and retries the command, so no manual trust step is needed
in the container. A rotated key yields a mismatched fingerprint that
`p4 trust -y` refuses to replace; the adapter falls back to `p4 trust -y -f`.
The fingerprint is written to the runtime user's default trust file; set
`P4TRUST` to override the path. If the configured `workspace` client was
deleted on the server (`Client '<name>' unknown`), the adapter recreates it
with a minimal read-only client spec (`p4 client -i`) and retries the command.

Add a workspace that references the P4 trigger:

```yaml
workspaces:
  instances:
    p4-main:
      source_repo:
        trigger: p4-main
        repo: "//depot/main"
      outputs:
        summary: [feishu-code-review]     # or any other output channel
```

### 2. File filtering fields

All three fields are **optional**. When set, they work as a three-stage filter
pipeline applied to the file list before code review:

| Field             | Type       | Description                                                                |
| ----------------- | ---------- | -------------------------------------------------------------------------- |
| `watch_path`      | `string[]` | Only analyze files under these depot-relative sub-paths. Omit = all paths. |
| `include_cr_file` | `string[]` | Glob patterns — a file **must match at least one** pattern to be analyzed. |
| `exclude_cr_file` | `string[]` | Glob patterns — a file matching **any** pattern is **skipped**.            |

**Filter pipeline**: `all changed files` → `watch_path filter` → `include filter` → `exclude filter` → `files to review`

**Glob syntax**:

- `**/*.cpp` — matches `foo.cpp`, `src/foo.cpp`, `a/b/c/foo.cpp` (any depth)
- `*.md` — matches file basenames at any depth, e.g. `readme.md` and `docs/readme.md`
- `src/**` — matches everything under `src/`
- `**/*.pb.*` — matches `foo.pb.h`, `foo.pb.cc`, etc.

**Example** — only review C++/C# source files, excluding generated protobuf code:

```yaml
watch_path:
  - "Client/Projects"
include_cr_file:
  - "*.h"
  - "*.hpp"
  - "*.cpp"
  - "*.cc"
  - "*.cs"
exclude_cr_file:
  - "*.pb.h"
  - "*.pb.cc"
  - "*.pb.go"
```

### 3. Register the trigger on the P4 server

Run `p4 triggers` and add an entry:

```text
aicr-review change-commit //depot/main/... "/path/to/p4-trigger.sh %change% %user% %client%"
```

Keep `%user%` and `%client%` in the trigger command. They are forwarded to AICR
as the changelist author and submitter client for Feishu/WeCom summaries; the
AICR adapter's configured P4 workspace is only the analysis client and is not
used as display-facing submitter metadata.

### 4. Create the trigger script

Copy [`p4-trigger.sh`](p4-trigger.sh) to the **P4 server host** (not inside the
AICR container) and make it executable:

```bash
cp example/p4-trigger.sh /path/to/p4-trigger.sh
chmod +x /path/to/p4-trigger.sh
```

Set these environment variables on the P4 server:

| Variable                | Required | Description                                                                                                                                     |
| ----------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `AICR_URL`              | Yes      | AICR server address, e.g. `http://10.64.8.2:8090`                                                                                               |
| `AICR_API_KEY`          | Yes      | Must match `server.auth.api_key_env` in `config.yaml`                                                                                           |
| `AICR_DEPOT_PATH`       | No       | Optional depot path override. Leave unset to use the server-side P4 trigger `depot_path` from `config.yaml`.                                    |
| `AICR_P4_COLLECT_FILES` | No       | Default `0`. Keep disabled so the p4d trigger does not run `p4 describe` and does not require local `p4 trust`.                                 |
| `AICR_P4PORT`           | No       | Required only when `AICR_P4_COLLECT_FILES=1`; must be explicit, e.g. `ssl:p4.example.com:1666`.                                                 |
| `AICR_P4USER`           | No       | Optional user override for `AICR_P4_COLLECT_FILES=1`; otherwise the script uses trigger `%user%`, then `P4USER`, but never implicit OS `root`.  |
| `AICR_P4CLIENT`         | No       | Optional client override for `AICR_P4_COLLECT_FILES=1`; otherwise the script uses trigger `%client%`, then `P4CLIENT`.                          |
| `AICR_P4PASSWD`         | No       | Optional password or ticket for `AICR_P4_COLLECT_FILES=1`; use only with an explicit service user if your P4 security level requires login.     |
| `AICR_P4_AUTO_TRUST`    | No       | Optional `1`/`true` for the opt-in file collection mode; default `0`. Otherwise run `p4 trust` once as the trigger OS user.                     |

The script:

1. Posts the changelist number, user, client, and optional depot path to `/triggers/p4`
2. Does **not** run `p4 describe` by default, preventing p4d-side SSL trust prompts from blocking submits
3. Lets AICR fetch changelist details and files using the P4 connection configured in `config.yaml`
4. Warns locally if `%user%` or `%client%` are missing, because AICR will not substitute its analysis workspace as submitter metadata
5. Logs failures locally and exits successfully so the async reviewer never blocks the submit/commit path

During review, AICR keeps the initial P4 fetch scoped to changed files. If the
agent needs more evidence, it must use `aicr.fetch_more_context`: omit `range`
to fetch a full changed file when diff is unavailable, or request a narrowly
related file in the same configured depot when an API contract/call path is
needed. AICR resolves those related P4 files with `p4 print <path>@<change>`;
it does not sync the whole depot. If ownership or revision provenance matters,
the agent should request bounded attribution with `aicr.try_blame`; AICR handles
that through the configured P4 attribution backend instead of model inference.

<details>
<summary>Full script source (p4-trigger.sh)</summary>

See [`p4-trigger.sh`](p4-trigger.sh). The script body is intentionally kept in
one file to avoid documentation drift.

</details>

### 5. Test manually

```bash
# Without API key (will fail if server.auth is enabled):
curl -X POST http://localhost:8080/triggers/p4 \
  -H "Content-Type: application/json" \
  -d '{"change":"12345","user":"testuser","depot_path":"//depot/main","files":["//depot/main/src/main.cpp"]}'

# With API key:
curl -X POST http://localhost:8080/triggers/p4 \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"change":"12345","user":"testuser","depot_path":"//depot/main","files":["//depot/main/src/main.cpp"]}'
```

A successful response returns `{"accepted": true, ...}`.

---

## Feishu (飞书) Bot Configuration

AICodeReviewer can push aggregated review problems to a Feishu group via a
custom bot webhook.

### 1. Create a custom bot in Feishu

1. Open the target group → **Settings** → **Group Bots** → **Add Bot** →
   **Custom Bot**
2. Set the bot name and avatar
3. Copy the **webhook URL** (format: `https://open.feishu.cn/open-apis/bot/v2/hook/...`)
4. If you enable **signature verification** (recommended), copy the signing
   secret shown in the bot settings
5. Click **Save**

### 2. Set environment variables

```bash
# Required
export AICR_FEISHU_WEBHOOK="https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx"

# Required if signature verification is enabled in Feishu bot settings
export AICR_FEISHU_SECRET="your-signing-secret"
```

### 3. Configure the output channel

```yaml
outputs:
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      webhook_url_env: AICR_FEISHU_WEBHOOK   # env var with the webhook URL
      secret_env: AICR_FEISHU_SECRET          # env var with signing secret (required if bot has signature verification)
      mention_author: true                     # @-mention the commit author
      mention_fallback: skip                  # what to do if author can't be resolved: "all" | "skip"
```

### 4. Route review events to Feishu

Use `outputs.routes` to direct specific triggers to the Feishu channel:

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      # Route P4 commits to Feishu
      - match:
          trigger: p4-main
          target_kind: commit
        summary: [feishu-code-review]

      # Route GitHub push reviews to Feishu. Without a summary route, runs with
      # problems can be recorded as skipped with skipReason="no_output_publisher".
      - match:
          trigger: github
          target_kind: push
        summary: [feishu-code-review]
```

Or route at the workspace level:

```yaml
workspaces:
  instances:
    p4-main:
      source_repo:
        trigger: p4-main
        repo: "//depot/main"
      outputs:
        summary: [feishu-code-review]
```

### 5. Signature verification notes

When signature verification is enabled on the Feishu bot, every request must
include a `timestamp` and `sign` field. AICodeReviewer computes the signature
automatically using the secret from `secret_env`. The algorithm is:

```text
string_to_sign = timestamp + "\n" + secret
signature = Base64(HMAC-SHA256(key=string_to_sign, message=""))
```

If you see error `19021: sign match fail`, verify that the `secret_env` value
matches the signing secret shown in the Feishu bot configuration page.

---

## WeCom (企业微信) Bot Configuration

AICodeReviewer can push aggregated review problems to a WeCom group via a
group bot webhook.

### 1. Create a group bot in WeCom

1. Open the target group → **Group Settings** → **Group Bots** → **Add Bot**
2. Set the bot name and avatar
3. Copy the **webhook URL** (format: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...`)
4. Click **Save**

### 2. Set environment variables

```bash
# Required
export AICR_WECOM_WEBHOOK="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxxxxx"
```

WeCom group bot webhooks do not use HMAC signature verification; no secret env var is needed.

### 3. Configure the output channel

```yaml
outputs:
  channels:
    - name: wecom-ops
      kind: wecom_bot
      webhook_url_env: AICR_WECOM_WEBHOOK
      mention_author: false                    # @-mention the commit author
      mention_fallback: skip                   # what to do if author can't be resolved: "all" | "skip"
      no_problems: { action: suppress }
      # mentioned_mobile_list: ["+86-13800138000"]  # optional: @ specific users by phone
```

### 4. Route review events to WeCom

Use `outputs.routes` to direct specific triggers to the WeCom channel:

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      # Route P4 commits to WeCom
      - match:
          trigger: p4-main
          target_kind: commit
        summary: [wecom-ops]
```

Or route at the workspace level:

```yaml
workspaces:
  instances:
    p4-main:
      source_repo:
        trigger: p4-main
        repo: "//depot/main"
      outputs:
        summary: [wecom-ops]
```

### 5. Markdown rendering notes

WeCom group bot messages support a subset of Markdown: headings, bold, links,
inline code, and blockquotes are rendered natively. Tables are flattened to
plain-text rows. Code fences are preserved. AICodeReviewer applies
`toWeComMarkdown()` automatically before dispatch.

Reports retain complete problem text and suggestions up to 4096 UTF-8 bytes.
Only oversized reports are truncated with a notice; native mentions remain.
For native author mentions, configure a platform identity mapping or the
[`wecom-members.yaml`](wecom-members.yaml) file directory. P4 shared accounts
need submitter workspace matching; raw VCS logins are not WeCom user IDs.
