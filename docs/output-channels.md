# Output channels and MCP report specification

For the plugin platform, start with the [current configuration](../example/config.plugin-platform.yaml), [output bindings](../packages/server/src/bootstrap/output-channels.ts) and [review tool contract](#agent-prompt-requirement). The legacy templates and connection examples below describe older installations.

## Plugin platform delivery

Every formal output goes through the same [paired hooks](design/plugin-platform/result-delivery-hooks.md). Only `delivery.prepare.before` can reduce the format list, message count or byte budgets. HTTP, script and hosted plugins keep their existing payloads. An explicit denial stops the operation. Observers receive metadata and cannot issue a second write on failure.

Diagrams default to `auto` for built-in forge and IM channels. Set `diagram.mode` to `off` to disable a channel. One diagram can cover three independently evidenced findings. GitHub and GitLab receive one Mermaid block. Gitea defaults to ASCII until an operator verifies support and selects `mermaid`. Repository and IM diagrams default to `symbols`, keeping qualified function names, types, tables and fields that pass the label checks. Set `diagram.labels` to `masked` for aliases and shorter function names. The setting applies only to the diagram and its caption. Existing deliveries retain any stricter policy in force when admitted.

WeCom sends text followed by a transparent PNG after confirmation. Use `diagram.max_messages: 1` for a single text notice with ASCII. Feishu needs a same-tenant `diagram.feishu_upload` application for [image upload](https://open.feishu.cn/document/server-docs/im-v1/image/create). It posts one card with a confirmed image key. Without upload access it can send ASCII. Slack, Discord and Telegram use text. The host checks encoded sizes and preserves the complete notice before adding any diagram.

Only a previously confirmed image for the same PR, channel and binding can be omitted. Text still goes out each round. Uncertain writes are never repeated to obtain a different format. Use the [report view](design/plugin-platform/review-diagram.md) to inspect the delivered format, evidence at a fixed revision, and separate diagram feedback.

### Feishu application and custom bot delivery

Select one Feishu transport per channel in `plugin_platform.workspaces.<workspace>.outputs.channels`. For a custom bot, set `webhook_url_env` and optionally `webhook_signing_secret_env`. For an application, set `feishu_app` with `app_id`, `app_secret_env`, `tenant_id` (the internal chat's tenant key) and `chat_id` (an `oc_` ID). Keep the secret in the named environment variable. The app needs permission to send messages, read the chat and check membership.

Before each upload or [message](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create), AICR checks that the group is internal, belongs to the pinned tenant and includes the active bot. This route does not query enterprise details. A confirmed send needs a successful business response with the expected chat and a message ID. To send image cards, add `diagram.feishu_upload` with the same app, tenant and secret reference plus the granted upload scope. Webhook delivery with a separate upload app still checks its tenant via enterprise details.

WeCom, Slack and Discord have built-in webhook outputs. Telegram accepts a Bot API send URL and `telegram_chat_id`. A webhook binding alone does not restore legacy application senders, persistent bot connections, command subscriptions or directory synchronization. Verify inbound and outbound support independently.

### Feishu custom bot receipts

The [Feishu webhook protocol](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot) uses a numeric business code inside HTTP 200. AICR accepts `code: 0` or, when `code` is absent, the legacy pair `StatusCode: 0` and `StatusMessage: "success"`. Acknowledgement alone does not identify a message for reply matching. The application message API also requires `data.message_id`.

An explicit refusal produces `rejected` with a reason such as [`feishu_code_19007`](https://www.alibabacloud.com/help/zh/sls/error-codes) (check whether the bot is enabled), `feishu_code_19021` (check the signing key and server clock), `feishu_code_19022` (source IP), `feishu_code_19024` (required keyword), `feishu_code_9499` (request format) or `feishu_code_11232` (rate limit). Missing, malformed or conflicting evidence stays `unknown`. Check the destination before taking action. Changing the parser does not reclassify or resend earlier deliveries.

For unconfirmed HTTP 200 responses, the `feishu_webhook_receipt` warning records HTTP status, final request bytes and a safe reason code. It excludes the webhook URL, signature, report and response text. Text and card requests are checked against 20,000 UTF-8 bytes after JSON encoding and signing. The 3,000-byte notice budget leaves space for escaping and the envelope.

Delivery diagnostics group recognized Feishu codes by stage. For example, `dispatch.feishu_code_19021` is a rejection, while `dispatch.feishu_conflicting_codes` stays unknown. Unrecognized details do not enter the stage name.

## Design goals

Slack/Discord/Telegram use `slack_app`, `discord_bot`, `telegram_bot` channels
referencing `im.connections`. See the [protocol contract](design/slack-discord-telegram.md)
and bilingual [user guide index](README.md#用户文档). Credentials and exact platform
identity belong to the connection; destinations belong to output channels.
Problems buffer into one bounded summary flush, including a line-only route.
When the same review records its report in an issue, issue channels run before
IM notifications. A confirmed issue URL selects a brief Slack/Discord/Telegram
notification: headline, problem count, severity/category/location titles and a
full-report link, with the author mention preserved. Analysis, suggestions and
code stay in the issue. Without a usable confirmed URL, the full IM report is
retained. Recovery reuses the confirmed journal URL without reposting the issue.
Locally collected problems are pending publication; only the actual channel
flush or its durable receipt settles the IM review outcome. Repeated social
summary calls reuse the first flush result without another message.
Slack/Telegram use a 3900 UTF-16-unit budget, Discord 1900; metadata counts toward it.
Author mentions use channel-local `author_mappings` or a configured member directory.
`slack_api` reads destination members and workspace profiles; `discord_api` reads
guild members. Telegram uses mappings or a file directory. API scopes are opt-in:
Slack needs `users:read` and optionally `users:read.email`; Discord needs Server
Members Intent. Threads/topics, buttons and command directory scopes are rejected.
Mappings/directories enable reminders by default; `mention_author: false` disables
resolution. Without a directory, mapping values are native user IDs; API values
must belong to the snapshot; file values are local member keys. `guess_author`
defaults false for these channels; true enables workspace rules and the dedicated
identity model. Blacklisted, ambiguous and unavailable identities emit no mention.
Only `mention_fallback: skip` is accepted. Global Git email mappings are not IM IDs.
The host appends mentions after escaping report content and reserves their space
during truncation. Discord allows only the resolved user ID, Slack inserts `<@ID>`,
and Telegram appends a `tg://user?id=…` text-link entity with UTF-16 offsets.
API snapshots are complete and bounded to 10000 members, 100 pages and 15 seconds;
channel/global TTL resolution defaults to 12h, with zero disabling reuse. Failed
or incomplete refreshes discard the snapshot. Live membership/privacy still
controls actual notifications. File scopes bind team/guild/bot IDs to the connection.

`SocialImClient` checks cached platform identity/destination metadata before sends.
Background checks refresh within 60 seconds of the 300-second expiry. Pending reads
keep the existing deadline; success renews it and failure invalidates the target.
Complete destination-matching receipts are delivered; explicit rejections are
failed; missing/ambiguous receipts remain unknown. PublicationJournal persists
write-ahead identities and replays confirmed receipts without POST. Unknown
unqueryable writes do not authorize resend. Versioned reply outbox payloads are
separate from remote receipts; `sending` is persisted before POST and an expired
lease becomes unknown. Before POST, local config/credential/store errors back
off with a persisted due time and exhaust into `failed` after five attempts.
After POST starts, only explicit 429 due times authorize later reply retries;
unknown sends are never automatically repeated.

HTTP callbacks authenticate bounded raw bytes before admission. Telegram short
replies commit with the inbox/request; Slack/Discord ACK replies are ephemeral.
Source replies contain request IDs/states only; full reports follow workspace routes.
Current authorization is checked before new VCS, analysis and journaled writes,
while the execution snapshot stays pinned. The main reviewer prompt needs no
transport rules: these boundaries are enforced by the host.

- Agent CLIs do the code reasoning; AICR owns the report contract, validation, routing, and rendering.
- Every formal review result must flow through AICR tools, never through free-form stdout.
- The same reported problem must render cleanly as a VCS line comment, an issue entry, or an IM summary card.
- The contract stays small and stable so Kilo Code, Zoo Code, OpenCode, Claude Code, and other adapters can all emit the same shape.

## Feishu application reports

`feishu_app` sends JSON 2.0 reports with a tenant access token from a custom
application. It shares the `feishu_bot` card builder, built-in template files,
workspace webhook template fallback and default `publish_if_summary` policy.
Configure `app_id`, `app_secret_env` (or sealed literal `app_secret`),
`receive_id_type` (default `chat_id`) and `receive_id`. The runnable fragment is
[example/feishu-app.yaml](../example/feishu-app.yaml); setup, permissions and
matching rules are in the [English](site/src/content/docs/en/integrations/im-bots.md#feishu-custom-application)
and [Chinese](site/src/content/docs/zh-cn/integrations/im-bots.md#飞书自建应用) guides.

An optional `member_directory.chat_id` supplies the candidate group. Membership
is paginated completely before contact enrichment. Only authorized identity
fields are retained in a generation-scoped memory cache; they never enter main
review prompts or persistent report state. Snapshots live 12 hours by default;
`outputs.author_resolution.directory_cache_ttl_seconds` sets the global TTL and
the channel's `member_directory.cache_ttl_seconds` overrides it (0–604800
seconds, 0 disables reuse). Exact channel-local mappings take priority.
For P4, submitter workspace segments are matched before full email and exact
author identifiers, since a shared account or email prefix may identify someone
else. A tied workspace match blocks account and model fallback. Other providers
keep full-email then exact-author matching.
Ambiguity and the global email blacklist suppress mentions. A temporary transport,
HTTP 429 or HTTP 5xx failure may reuse an expired snapshot with a warning; each
subsequent call retries the refresh. Permission rejections and incomplete member
lists invalidate the snapshot. Zero TTL keeps no snapshot for fallback. Without
a usable snapshot the report sends without mentions; profile failures preserve
only available fields.
The channel identity abstraction separates native Git identities, directory
channels, and channels without directory capability. Configured file/social
directories also support the dedicated model fallback for unmatched submitters.
For `feishu_app`, `guess_author` defaults to true; false disables workspace
heuristics and LLM association.
`mention_author` separately enables notifications. The identity model group is
selected by instance/defaults `author_resolution_model_chain`, then
`llm.author_resolution_model_chain`, then `llm.default_model_chain`.
These references work through static files and database publication, remain
pinned for each run, and use shared run/daily budgets and provider limits.
The dedicated prompt receives only names, aliases, emails and submitter hints;
opaque candidate keys replace directory IDs. Strict host validation, abstention,
a 15-second deadline and directory/input bounds prevent uncertain model output
from producing individual or all-user mentions. The implementation lives in
`channel-identity.ts`, `author-identity.ts`, and the bootstrap output resolver;
[feishu-author-model.yaml](../example/feishu-author-model.yaml) shows configuration.
The source group can differ from the destination, so live mention delivery
still requires tenant validation.

`ChannelUserDirectory.listUsers()` is the shared host-side directory contract.
TTL resolution is shared; the provider client owns authentication, pagination,
and its generation-scoped cache. A directory MCP tool is not exposed: author
association runs at publication time, while review tools feed model context and
durable tool state. Returning all members there would expand both personal-data
exposure and context size without improving the current matching path. A future
agent use case should first define channel authorization, bounded candidate
lookup and redacted results; tool naming follows that contract. This boundary
follows the [MCP tool security requirements](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#security-considerations).

Application API business failures are publication failures. Transport errors and
successful responses lacking a receipt are unknown delivery outcomes; do not
claim successful publication or blindly retry POST. A token rejection may refresh
once with the same UUID. Automatic commit batches persist a stable operation
identity for the bounded UUID recovery described below. Other review paths use
an in-memory UUID without restart recovery.

## Automatic commit batch publication

Automatic commits publish one review result per sealed batch. The review uses
the batch's fixed run ID, endpoints, and full member list, even when several
webhook receipts contributed members. A receipt URL is reused only when it
names the batch head; other targets are derived by the normal link resolver.

The executor saves a checkpoint before analysis and a result checkpoint after
orchestration returns. A `completed` checkpoint permits local result accounting
to resume without calling the LLM or output publishers again. A `started`
checkpoint replays fully; older checkpoints can include prior remote writes. A `publication_pending`
checkpoint resumes at per-target granularity: the checkpoint carries the
analysis payload, model usage/cost, and per-channel receipts (`pending`/`published`/`failed`/
`unknown`), the resume skips LLM and analysis, and channels with a confirmed
`published` receipt are not re-called. A channel is confirmed only after all of
its calls succeed; a later success cannot erase an earlier failure. Buffered or
locally collected results stay `pending` until flushed. Each channel call is
fenced before sending and its receipt is saved before the next channel starts;
lease loss or checkpoint failure stops publication.

HTTP 4xx rejections except 408 are `failed`. Transport errors, 408 and 5xx are
conservatively `unknown`: a gateway response does not prove that the upstream
write was rolled back ([HTTP semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.6)).
A partially sent channel can also remain `unknown`. Each report write has a
write-ahead operation in `publication.remote` (version 1). Its hash covers the
batch, channel, problem/summary ordinal, method, destination, rendered body and
Feishu application identity.
The journal stores IDs and bounded response metadata, excluding credentials,
webhook URLs, report bodies and member directories. Confirmed operations replay
their local receipt; unconfirmed operations use the channel protocol below.

| Publisher | Recovery protocol |
| --- | --- |
| GitHub/Gitea issue comments, managed issues and PR reviews, plus GitLab managed issues and MR notes/discussions | Write an `aicr:publication` HTML marker. Query the original resource or collection before resuming the dispatch. Exactly one matching result confirms the write. GitLab issues use `description` and discussions use `notes[].body`. |
| Managed issue state changes and deletes | Read the original issue and confirm the requested state or its absence. This verifies a previously authorized action; it does not approve semantic problem resolution. |
| Feishu application | Use a stable UUID, up to 48 characters. Retry the same request within 59 minutes of the first attempt, leaving a margin inside the API's one-hour deduplication window. Confirmation still requires a successful response with a message ID. |
| Feishu/WeCom webhook and managed-issue webhook notification | Replay a confirmed local receipt. An unknown outcome blocks automatic resending because these publishers have no implemented query/idempotency protocol. |

A recovered managed issue reuses its receipt if the same dispatch reaches an
update for that issue. Recovery can continue with other issues in that dispatch.

Queries stay within the configured repository/project, use at most 20 pages of
100 items and a 30-second request deadline, and honor next-page headers even on
a short page. Pagination URLs and redirects cannot redirect credentials.
Missing/ambiguous markers, malformed responses, denied queries and exhausted
query limits leave the operation unknown. Absence from a list is not proof that
a POST failed: a crash between intent persistence and sending can therefore
require operator investigation. Changed uncertain requests and expired Feishu
UUIDs also block a new send. Optional label metadata retains its existing
set-like update behavior and is outside the report journal.

The executor's retry budget and single terminal-failure recovery still apply;
exhaustion skips the batch and releases the stream. Manual Retry uses current
configuration but retains the remote journal and analysis payload. It cannot
erase an unknown send or renew an expired UUID. Inspect `publications` and
`publicationOperations` in the admin batches API: channel `attempts` counts
executor attempts; operation `attempts` counts write submissions and
`reconciliations` counts recovery queries/idempotent retries. Remote operation
metadata is exposed only while publication is pending, without endpoint URLs.

The 1 MiB checkpoint cap includes output, receipts, operations and accounting.
Once a journal exists, overflow stops publication and retains the last durable
checkpoint. An oversized analysis cannot start a journaled remote write. Legacy
checkpoints without a payload still replay analysis, and cannot recover remote
identities that were never saved. Memory storage loses this protection on restart;
use SQLite or Redis for durable recovery. Malformed/version-unknown journals fail
closed. Redis keeps checkpoint JSON opaque, including through manual Retry.
Stop older writers before upgrading; they do not understand this journal.
There is no atomic transaction with the remote service and no exactly-once
guarantee. API evidence is recorded in the [source record](ai/sources/publication-reconciliation.md).
Unfinished publication never counts as successful batch completion.

## Implemented MCP-style tools

The current in-process tool registry exposes these AICR tools to the review executor:

| Tool | Purpose | Required fields |
| --- | --- | --- |
| `aicr.report_problem` | Report one actionable code-review problem anchored to a changed line | `file`, `line`, `severity`, `category`, `message` |
| `aicr.publish_summary` | Publish a structured Markdown review summary | `markdown` |
| `aicr.skip` | Mark the review as intentionally skipped | `reason` |
| `aicr.fetch_more_context` | Request source context for a changed file or narrowly related repository file | `path`, `reason` |
| `aicr.try_blame` | Request VCS-verified, best-effort line attribution without file content | `path`, `reason` |

Memory and skill recall tools are tracked by the roadmap section in `docs/ai/index.md` and detailed in `docs/ai/architecture.md`; do not describe future tools as implemented until they exist in `packages/mcp-output` and tests.

`@aicr/mcp-output` provides the in-process registry used by direct LLM/stdout-compatible runs, the stdio MCP server materialized into agent runtime bundles, and an optional local Streamable HTTP endpoint started with `aicr-mcp-server --transport http`. Runtime bundles still use stdio by default. Both server transports write `.aicr-output-state.json` in the isolated `agent/` directory after tool calls; the orchestrator reads that state, validates review outputs, executes recorded `aicr.fetch_more_context` requests through VCS context fetch, executes recorded `aicr.try_blame` requests through VCS attribution when the adapter supports it, and reruns a final pass with fetched content and attribution when needed.

## Problem schema

`aicr.report_problem` accepts a minimal, channel-neutral shape:

| Field | Required | Meaning | Rendering notes |
| --- | --- | --- | --- |
| `file` | Yes | Repository-relative path to the affected file | Used as PR/MR line-comment path and issue location |
| `line` | Yes | New-file line number for the primary anchor | Must be a changed or diff-commentable line when possible; deleted `-N` diff lines are old-code lines and must not be used as current-code anchors |
| `end_line` | No | End line for a range problem | Rendered as `file:start-end`; line-comment APIs may fall back to a single-line anchor |
| `severity` | Yes | `info`, `low`, `medium`, `high`, or `critical` | Use conservative severity calibration from the system prompt |
| `category` | Yes | Short problem family such as `correctness`, `security`, or `api-contract` | Kept stable for grouping and dedupe |
| `message` | Yes | Problem analysis: what is wrong, trigger scenario, and impact | This is the primary review comment body |
| `suggestion` | No | Smallest plausible fix direction; may include a fenced `diff` patch | Rendered under “Suggested fix” in VCS and issue channels |
| `fingerprint` | No | Stable dedupe key | Preserved in hidden comments where supported |

Git-based output channels may enrich a reported problem with an AICR-derived code reference snippet during publishing. The snippet is taken from the parsed diff around `file:line`, scrubbed for secrets, and rendered by templates as a fenced Markdown code block. This does not add fields to `aicr.report_problem`; agents should still report only the stable problem schema above.

`aicr.report_problem` does not accept agent-supplied attribution. When author or revision context is needed for analysis, the agent must call `aicr.try_blame`; AICR validates the request through event metadata, provider APIs, or the configured VCS adapter before feeding attribution back into a follow-up pass. Attribution remains advisory context for review reasoning and must not become part of the problem fingerprint.

Use `message` for analysis and `suggestion` for the fix. If patch code is useful, place a small fenced diff inside `suggestion` instead of adding a separate field:

```json
{
  "toolCalls": [
    {
      "name": "aicr.report_problem",
      "input": {
        "file": "src/service.ts",
        "line": 42,
        "severity": "high",
        "category": "correctness",
        "message": "The new retry path can return before persisting the failed job. A transient database error would drop the job instead of retrying it.",
        "suggestion": "Persist the failed state before returning from the retry branch. If the change is local, include a small diff fenced as `diff`."
      }
    }
  ]
}
```

Keep patches concise. Large rewrites belong in a summary or a linked follow-up, not in a line comment.

## Summary schema

`aicr.publish_summary` takes Markdown in `markdown` and may also carry a short optional `title`. The title is intended to be concise and channel-friendly; built-in summary templates render it as a secondary heading or top title when appropriate.

`aicr.publish_summary` is used for:

- PR/MR summary comments when a channel supports summary publishing.
- Gitea managed problem issues.
- IM bot aggregated reports (Feishu, WeCom, etc.).
- Push, commit, P4 changelist, and SVN revision events where there may be no line-comment target.

For push/commit/P4 events, publish a non-empty summary when configured channels need an audit trail. The `no_problems` policy decides per channel whether a zero-problem result is published or suppressed.

For agent-CLI reviews, free-form stdout is not treated as the final report. If stdout does not contain a parseable AICR JSON/XML tool payload, the orchestrator asks the agent for a bounded structured repair pass. This prevents interim reasoning such as “let me fetch more context” from leaking into IM cards and ensures problem locations come from `aicr.report_problem` records rather than prose summaries. If the repair output is still prose but clearly says there are no actionable problems or no reviewable code, AICR records a skip (`lgtm` or `no_reviewable_code`) instead of publishing a fallback error summary; otherwise it falls back to direct LLM repair before generating the generic fallback summary.

Likewise, a summary that says issues were found is not a machine-readable finding. When a run has `problemCount=0` but the summary text claims actionable problems, AICR treats the summary as provisional and asks for a structured repair. If the repair still does not produce `aicr.report_problem` records, AICR replaces the claim with a fallback summary instead of publishing or suppressing misleading issue prose without locations. Skip reasons or summaries that ask a human to provide diff/source context, or say the full repository/source cannot be accessed or verified, are also repaired: AICR prompts the agent to inspect materialized source with read-only shell commands, request concrete files through `aicr.fetch_more_context`, or request VCS-verified attribution through `aicr.try_blame`, then feeds the returned context back for a final structured result.

`aicr.fetch_more_context` is the supported way to close source-context gaps during review. Agents should request a changed file with no `range` when the diff is missing or too narrow, and may request a related file outside the change only when it is needed to understand an API contract, call path, schema, generated interface, or configuration that directly affects a changed line. In agent sandboxes, already scoped files may also be inspected with read-only commands such as `rg`, `fd`, `bat --paging=never --style=plain`, `jq`, and `yq`; the runtime image additionally ships `sd`, `eza`, `miller`, `delta`, `difft`, `ugrep`, `dust`, `erd`, and `hexyl`. Prefer these modern tools over `grep`, recursive `find`, raw `cat`, `sed`, or ad-hoc YAML parsing when the runtime image guarantees them, and fall back to the traditional tool only when the modern one is unavailable. Kubernetes and Helm checks should stay local/offline (`helm template`, `helm lint`, `kubectl kustomize`) unless the task explicitly requires live cluster access. Missing files must still be requested through `aicr.fetch_more_context` rather than reported as inaccessible. Adapters keep the initial scoped fetch minimal (only changed files are written to the workspace); when a related file was not already materialized, AICR fetches it from VCS at the reviewed revision and persists it for subsequent reads — git adapters use `git show <revision>:<path>`, P4 adapters use `p4 print <path>@<revision>`, and SVN adapters use `svn cat -r <revision> <repository_url>/<path>`. A request for a path that does not exist at the revision (or is outside the configured repository/depot) is rejected, which is the signal that the agent should stop retrying that path.

`aicr.try_blame` is the supported way to request attribution context. Use it only when ownership, recent-change authorship, or revision provenance materially affects the review. Requests are bounded by repository-relative `path`, optional `range`, and `reason`; results contain `status: ok | partial | not_found` plus line/revision/author metadata when available, never source text. If the active VCS adapter has no attribution backend, AICR returns `not_found` rather than asking the model to infer authorship.

Recommended pattern:

- `title`: one short line, suitable for a summary heading.
- `markdown`: the full structured analysis body.

Example:

```json
{
  "toolCalls": [
    {
      "name": "aicr.publish_summary",
      "input": {
        "title": "发现 1 个高风险问题",
        "markdown": "## Review Summary\n\n发现 1 个高风险问题，建议优先修复事务提交时序。"
      }
    }
  ]
}
```

If a run has problems but records `skipReason="no_output_publisher"`, no summary route selected a publishable channel for that event. Add an `outputs.routes.rules[].summary` rule or a workspace-level `outputs.summary` entry for the trigger/target, for example to send GitHub push reviews to `feishu_bot` and/or `github_problem_issue`.

## Channel mapping

Legacy `outputs.routes.rules[].match.repo_ref` selects an exact, case-sensitive
repository reference and intersects `trigger`/`target_kind`. Place narrower rules
before broader rules and retain their original channels when adding a report
destination. A non-empty list in the first matching legacy rule takes precedence
over workspace output lists; an empty list falls through to the workspace/default
layers, rather than the next rule. Configuration preview and bootstrap publishing share
this matching contract; glob and regex matching belong to v2 `routing.rules`.

| Channel kind | Problem output | Summary output | Notes |
| --- | --- | --- | --- |
| `gitea_pr_review` | One consolidated PR review/comment body | PR review / configured summary publisher | Problems are buffered and flushed into one Markdown body; falls back to one issue comment on 403/422 |
| `github_pr_review` | One consolidated pull request review/comment body | Pull request review / configured summary publisher | Problems are buffered and flushed into one Markdown body; falls back to one issue comment on 403/422 |
| `gitlab_mr_review` | Merge request discussion when `baseSha` and `headSha` are available | Merge request note / configured summary publisher | Falls back to a general MR note when line anchoring is unavailable |
| `gitea_issue` | Collected, then rendered into an issue comment | Aggregated issue comment | Useful for push events or issue-based triage |
| `gitea_problem_issue` | Collected for reconciliation | Creates, updates, or resolves managed problem issues | Fingerprint stability matters most here |
| `github_issue` | Collected, then rendered into an issue comment | Aggregated issue comment | Same as `gitea_issue` but for GitHub repositories |
| `github_problem_issue` | Collected for reconciliation | Creates or resolves managed GitHub issues | Like `gitea_problem_issue` but uses string label names; `resolved_action` supports `close`, `mark_resolved`, and `none` (GitHub has no issue delete API) |
| `gitlab_problem_issue` | Collected for reconciliation | Creates, updates, or resolves managed GitLab issues | Like `gitea_problem_issue` but uses comma-separated label names and numeric assignee IDs resolved through the users API |
| `feishu_bot` | Collected for aggregation | Interactive card Markdown (JSON 2.0 schema) | Renders sectioned `Review target` (including repository link/name) / `Summary` / `Problems` blocks. Cards are sent with `card.schema = "2.0"` so headings, tables, inline code (`code`), and fenced code blocks with language-based syntax highlighting render natively; each problem includes severity, category, `Location: file:line`, and full message/suggestion within platform limits; built-in summaries render `@username (Display Name)` when both are available |
| `wecom_bot` | Collected for aggregation | Markdown message | Renders repository link/name in `Review target`; complete sectioned content up to 4096 UTF-8 bytes; excess text receives a truncation notice while native mentions and detail links remain; built-in summaries render `@username (Display Name)` when both are available; `mentioned_mobile_list` sends one bounded text reminder (mobile mentions exist only on the text message type) and business `errcode != 0` fails the dispatch |
| `wecom_app` | Collected for aggregation | WeCom application `message/send` / `appchat/send` Markdown parts | Connection references `im.connections` (literal/env secrets); shares built-in `wecom-summary.hbs` (with repository link/name) and workspace `wecom_bot.*` template fallback; recipients or one appchat target per channel; reports split into UTF-8-safe 2048-byte parts with per-part publication receipts; only `40014`/`42001` refresh the token once and business rejections never resend |

## IM brief notifications when an issue or PR/MR channel carries the full report

When the summary route also confirms publication on an issue or PR/MR channel
(`gitea_problem_issue`, `github_problem_issue`, `gitlab_problem_issue`,
`gitea_issue`, `github_issue`, `gitea_pr_review`, `github_pr_review`, or
`gitlab_mr_review`), Feishu (`feishu_bot`/`feishu_app`), WeCom
(`wecom_bot`/`wecom_app`), and social IM (`slack_app`/`discord_bot`/`telegram_bot`)
channels run after the issue/PR channel, retain the headline and concise
`Review target` metadata (repository, target, author, branch), and link the
confirmed issue or PR/MR comment/URL instead of duplicating every problem body.
The IM channel retains the full report whenever no link covers the current
report. This includes failed or empty writes, lifecycle-only issue updates, and
`per_problem` routing with multiple findings and no consolidated report link.
With authenticated feedback enabled, a GitLab line receipt identifies the note within the discussion. A fallback note keeps the same short code. Replaying the line and summary in a different order preserves their independent receipts. GitLab note receipts retain their `#note_<id>` anchor during publication recovery.
`outputs.channels[].issue_link_card` (`feishu_bot`, `feishu_app`,
`wecom_bot`, `wecom_app`) selects the linked report content:

- `brief` (default) includes the headline, review-target metadata, problem count,
  and the `Full details` link.
- `titles` adds one title line per problem (`[SEVERITY] category — file:line`).
- `full` includes the complete problem sections and the link.

With zero problems the linked message renders the headline, review-target
metadata, and the link. Platform-native @mentions remain preserved in every
mode (including across truncation).

## PR/MR review summary update mode

PR/MR review channels (`gitea_pr_review` and `github_pr_review`) support
`review_update_strategy`:

- `update_existing` (default): AICR looks for an existing managed PR summary
  comment and updates it through the issue-comment API (`PATCH`). It creates a
  new managed comment only when no same-scope comment exists.
- `always_new`: AICR preserves the original behavior and creates a new
  review/comment for each summary publish.

When `review_feedback` is absent, [replies to delivered reports](../example/README.md#replies-to-delivered-reports)
use existing authenticated platform events. Only a confirmed message or comment can
supply a reply target. An uncertain finding can include an example in the original
report. An omitted reply contributes no false positive. Send-only bots cannot receive replies.

With [signed feedback](../example/README.md#signed-feedback-for-one-repository)
enabled on a matching trigger, the managed PR summary lists a short reference
for each current problem. A buffered problem cannot confirm publication.
The service checks the returned comment ID, author and references before
binding that version. When a write loses its response, retrying the same
run only reads back matching bot comments. An ambiguous result stays pending.
Earlier references remain bound to their own versions after a PATCH.
The `always_new` mode has no feedback mapping.

On numbered changes, [managed issues](design/review-feedback.md#托管工单的反馈) publish their own feedback codes when the trigger has signed feedback enabled. The server confirms the bot, issue ID, number and codes before linking an issue comment to the original PR or MR. A retry with an uncertain write reads back the unique matching issue. Codes remain bound to their original versions across reopening. Use summary codes in IM.

An authorized sender can use `aicr feedback F-0123456789ABCDEF withdraw`
to retract earlier IM statements for that reference in the same conversation.
In Feishu, reply directly to your own active feedback with `aicr feedback fixed`
or `aicr feedback withdraw`. The server resolves the immediate parent under
the same grant, account and conversation and rechecks the reference.
Neither withdrawal nor an [Admin decision](ai/review-observability.md#评审质量与裁决)
changes a published comment or closes a finding.

For [cross-version comparisons](design/review-feedback.md#按版本比较问题),
the first reservation also freezes location evidence when both Git revisions
match the admitted PR. Confirmed versions can be compared by short reference.
Possible moves and renames do not alter the fingerprint, the original
feedback binding or the managed issue lifecycle.

Managed summary comments always include these hidden markers:

- `<!-- aicr:managed=pr-review -->` identifies comments owned by AICR.
- `<!-- aicr:scope=<channel-name> -->` prevents multiple PR review channels on
  the same PR from overwriting each other.
- `<!-- aicr:problems=fp1,fp2 -->` tracks the current problem fingerprints.
- `<!-- aicr:problem-meta=BASE64_JSON -->` stores per-problem metadata
  (severity, category, file, line/range, and a bounded original diagnostic) so
  resolution can be verified against current source and rendered
  with readable titles instead of raw fingerprint hashes.

When updating a managed comment, AICR renders current problems as open issues
with stable anchor IDs and keeps fingerprints that remain. A missing old
fingerprint becomes a candidate only when its file was reviewed; the lifecycle
model selected by the workspace-resolved `triage_model_chain` group must then
explicitly confirm it is fixed in the current source before AICR lists it in
Resolved. Triage inherits the workspace main group when no layer selects one.
Missing legacy diagnostics, missing source, incomplete model output, or an LLM
failure retains the item as open.
The analyzer checks the original failure mechanism independently for each
fingerprint; suggested improvements are not additional acceptance requirements.
Negative or missing verdicts receive one further semantic check. Explicit approvals
from the first pass survive a failed second pass; uncertainty still keeps the item
open. Duplicate verdicts and approvals without evidence are rejected. Resolution
logs identify the run, commit, fingerprint and outcome code without source text,
model prose or credentials.
Each confirmed item shows its original title (`[SEVERITY] category — file:line`)
when metadata is available. Legacy comments without metadata use readable
placeholders instead of raw fingerprint hashes. The fingerprint parser tolerates
legacy marker formatting with whitespace such as `fp1, fp2`.

Problem dispatching for PR/MR review channels is batched: `publishProblem`
buffers each problem internally; `publishSummary` flushes all buffered problems
as one Markdown reply body. This also applies when the PR review channel is only
configured under `outputs.routes.*.line_comments`; the summary flush is still
called so buffered problems are not dropped. Code reference snippets are grouped
inside the same reply body instead of being split across per-problem comments.
Hosted v2 delivery applies the same lifecycle: an intermediate buffered result
is settled only by a later genuinely published result for that channel, not by
local collection alone. Earlier failures remain visible for partial/rejected
accounting. Structured text output accepts dotted `aicr.*`, direct underscore
`aicr_*`, and prefixed `*_aicr_*` aliases; unregistered names are still rejected.

Comment commands can trigger a manual re-review on PR/MR threads:

- `/aicr review`
- `/review`

In async mode, concurrent requests for the same target are deduplicated. If a
review is already running, the latest matching comment command becomes a single
pending re-review and runs after the current review completes.

## Managed problem issue fetch limit

For numbered PR or MR reports the host limits reconciliation to that channel and pull number. A partial review retains missing findings. Multiple open reports for that same scope require manual reconciliation.

With [receipt-based reopening](../example/README.md#reopen-a-confirmed-recurrence), a confirmed close records the issue number and a digest of the remote identity, title, body and timestamps. The publisher reads that specific issue again before considering a new report. Only an unchanged, bot-authored closure with a proven later commit and matching resolved fingerprint can be reopened. The update writes the new diagnostics and state together using [GitHub issue updates](https://docs.github.com/en/rest/issues/issues#update-an-issue), the Gitea-compatible PATCH or [GitLab issue updates](https://docs.gitlab.com/api/issues/#update-an-issue). Other resolved entries remain resolved. The feature is disabled by default.

Managed issue lifecycle reconciliation is intentionally bounded. Before closing or deleting stale managed issues, AICR lists only the most recent open issues up to the effective `review.problem_issue.max_recent_issues` value:

- Default: `30`.
- Supported range: `1` to `200`.
- Precedence: global `review.problem_issue.max_recent_issues`, then `workspaces.defaults.review.problem_issue.max_recent_issues`, then `workspaces.instances.<workspace_id>.review.problem_issue.max_recent_issues`.
- Only open issues are listed (`state=open`).
- GitHub uses the repository issues API with `sort=updated`, `direction=desc`, and pages of up to `per_page=100` until the configured window is covered.
- Gitea/Forgejo uses the repository issues API with `type=issues` and pages of up to `limit=50` (the server default `MAX_RESPONSE_ITEMS`) until the configured window is covered.
- GitLab uses the project issues API with pages of up to `per_page=100` until the configured window is covered.

When a repository has more open managed problem issues than the limit, fingerprints outside the recent window are not deduplicated or closed in that run. Temporarily raise the limit, or run repeated scheduled reviews, when doing a one-time cleanup of a large backlog.

## Problem deduplication

Problems are deduplicated by fingerprint at every layer of the pipeline to prevent duplication in published output:

1. **Collection**: `AicrOutputCollector.reportProblem` computes a fingerprint (explicit `fingerprint` field, or `sha256(file:line:category:message)[:16]` when absent) and skips duplicates. When the agent uses MCP output tools (writing `.aicr-output-state.json`), the orchestrator replays MCP state as the authoritative source and skips text re-parsing, preventing the same problems from being collected twice.
2. **Dispatch**: `github_problem_issue`, `gitea_problem_issue`, and `gitlab_problem_issue` dispatchers call `dedupProblemsByFingerprint` on the input array before building issue bodies, ensuring that even if upstream dedup misses a case, the published issue body stays clean.
3. **Reconciliation**: problem-issue `reconcileProblems` runs at most once per review (guarded by a per-publisher `reconciled` flag), so multiple summary entries in one review cannot trigger duplicate issue creation via a read-after-write gap.

```yaml
review:
  problem_issue:
    max_recent_issues: 30

workspaces:
  instances:
    latency-sensitive-service:
      review:
        problem_issue:
          max_recent_issues: 10
```

## Managed Gitea problem issues

The `gitea_problem_issue`, `github_problem_issue`, and `gitlab_problem_issue` channels reconcile managed issues from problem fingerprints. A fingerprint becomes a resolution candidate when the current review covers its file and no longer reports it; on a genuine empty review (including `lgtm`-classified runs) with lifecycle analysis active, every still-open stored fingerprint becomes a candidate instead. A candidate is resolved only when the lifecycle model explicitly confirms the fix against current source.

Missing candidate files are fetched through the VCS adapter at the review's pinned
revision, even when they are outside the current diff. Files are loaded once per
review and checked within its source directory. Deleted or unavailable files
remain unresolved. Bounded source excerpts retain the complete diagnostic line
and nearby lines; a diagnostic line that cannot fit keeps the finding open.

By default, one review is combined into a single issue (`issue_mode: consolidated`). `per_problem` creates one issue per finding. Consolidated scopes are target-aware: pushes key by `headSha`, PR/MR reviews key by pull number (falling back to `headSha`), and other targets use the repository scope.

After handling the current scope, consolidated mode coordinates older scopes per fingerprint. Commit ancestry must be explicitly confirmed; behind, diverged, failed, or unknown comparisons cannot change an old scope. Current findings are filtered to fingerprints already owned by that issue. Reviewed-and-missing fingerprints go through model verification — on a genuine empty review with lifecycle analysis active, every stored fingerprint does — while unreviewed or unconfirmed fingerprints remain open. The old issue is patched while open fingerprints remain and receives `resolved_action` only when none remain. Its scope marker and historical summary are preserved, and current-scope-only fingerprints are never copied into it. Same-scope race duplicates are still cleaned up deterministically because that is identity reconciliation, not a claim that a code finding was fixed. `per_commit` scopes are independent and never enter this cross-scope pass.

Partial updates retain cumulative resolved fingerprints and bounded diagnostic
metadata in `aicr:resolved_problems` and `aicr:problem-meta` markers. The Resolved
section includes each original location and a diagnostic excerpt. Later updates
preserve that progress. During reconciliation of an open consolidated issue,
current findings can match either its open or resolved fingerprints. A resolved
fingerprint reported again moves back to the open set, even if no other finding
is newly resolved. Resolved fingerprints absent from the current findings keep
their history and do not become verification candidates again. Cross-scope updates
still require confirmed commit ancestry and exclude unrelated current findings;
closed issues are outside the open-issue reconciliation window.
The final close publishes the completed body and empty open-fingerprint marker
with the closed state. Existing unmarked resolved lists cannot be reconstructed
as fingerprint history. Consolidated bodies have a local 65,536 UTF-16-unit
budget, including the `mark_resolved` prefix on closure. When resolved history
makes the body too large, Base64 metadata is
omitted first, followed by visible resolved details; open content and complete
fingerprint markers are never truncated. If required content still exceeds the
budget, creation, update and close fail before a remote mutation or lifecycle
comment. Visible diagnostics are truncated by grapheme.

When updating a consolidated issue:

- The body includes `<!-- aicr:commit={headSha} -->`, `<!-- aicr:open_problems=fp1,fp2 -->`, and `<!-- aicr:fp={fp} -->` markers. Stored headings parse both `file:line` and `file:start-end`.
- For consolidated reports keyed by a PR or MR number, the publisher skips an unchanged replay at the same commit. A changed diagnosis can update that report while preserving missing findings. A later empty review needs a verified successor commit and successful resolution analysis. Older, divergent or unverifiable comparisons leave the report intact. A reported fingerprint from the resolved set becomes active again. Other scopes retain their existing update policy when the comparison is unavailable.
- Cross-scope updates require both commits and a confirmed ancestry result. Compare failures skip the old scope.
- Markerless bodies or entries without the original diagnostic cannot be verified and remain open when lifecycle analysis is active.

### File-scope and model resolution guards

A managed problem is only marked Resolved after the lifecycle model verifies the fix against current source: normally the current review must first re-analyze its file, but a genuine empty review with lifecycle analysis active offers every still-open fingerprint for verification. An unrelated, failed, or uncertain review cannot close valid findings.

- `changedPaths` flows as `reviewedFiles` through `ReviewSummaryPublishOptions` → `publishSummary` → `reconcileProblems`.
- Per-problem bodies embed `<!-- aicr:file=<path> -->`; legacy bodies parse `Location: path:line`. Consolidated bodies store per-fingerprint single-line or range locations.
- Partial updates retain out-of-scope or model-unconfirmed fingerprints in `open_problems` and the body. If retained metadata is incomplete, the rewrite is skipped. Empty reviews use the same per-fingerprint path; with lifecycle analysis active they verify every stored fingerprint rather than only the ones inside the current diff.
- Absent or empty `reviewedFiles` preserves current-scope legacy behavior; it never authorizes cross-scope resolution.
- Trigger-error reports (`publishTriggerErrorReport`, fired when a trigger exhausts retries) never drive lifecycle reconciliation: they pass `ReviewSummaryPublishOptions.skipReconcile`, so the `github_problem_issue` / `gitea_problem_issue` / `gitlab_problem_issue` wrappers skip `reconcileProblems` entirely. A failed/timed-out analysis has an empty problem list but is not a "no problems found" result, so it must not resolve or close managed issues. `bypassNoProblemsPolicy` is still set so the failure notice reaches IM/review-comment channels.
Managed issue titles are generated by the output layer to stay concise in GitHub/Gitea list views. `aicr.publish_summary.title` only affects the rendered summary content in the issue body; it does not replace the managed issue title. Current title policy:

- `per_problem`: `marker_prefix + severity + shortened location + short first-sentence summary`
- `consolidated`:
  - Single problem: same format as `per_problem` (for example, `[AICR] [HIGH] src/app.ts:7 · Issue`)
  - Multiple problems: `marker_prefix + highest severity + problem count + representative summary` (for example, `[AICR] [CRITICAL] 3 problems · SQL query uses unsanitized input`)
  - Retained-only partial reconciliation refreshes the severity/count/location prefix but preserves the existing descriptive suffix, so an out-of-scope placeholder never replaces the issue topic.

Channel fields:

| Field | Meaning |
| --- | --- |
| `marker_prefix` | Title prefix used to identify managed issues; defaults to `[AICR]` |
| `marker_label` | Hidden body marker used to scope managed issues; defaults to `aicr-managed` |
| `label_ids` | Existing Gitea label IDs to attach to every created issue |
| `issue_mode` | `consolidated` (default), `per_problem`, or `per_commit` |
| `resolved_action` | `none`, `close`, `mark_resolved`, or `delete`; defaults to `close` |
| `assign_committer` | Assign the resolved review author to created issues; defaults to `true` (see Assignee resolution) |
| `owners_file` | Repository file to read for path owners; defaults to `OWNERS` |
| `add_owners_as_assignees` | Set to `true` to add matched OWNERS entries as assignees |
| `severity_label_prefix` | When set, auto-create and attach one severity label such as `aicr:problem:high` |
| `severity_label_colors` | Optional severity-to-color map for auto-created labels |
| `notify_feishu` | Optional issue-created notification webhook config |

The OWNERS file uses a small YAML shape:

```yaml
reviewers:
  - admin1
paths:
  "src/auth/":
    - alice
    - bob
```

Path owners use longest-prefix matching. If no path matches, `reviewers` are used as a fallback. Missing or unreadable OWNERS files do not block issue creation.

### Assignee resolution

`assign_committer` (default `true`) adds the resolved review author to newly created GitHub/Gitea/GitLab issues:

1. Use the event author's platform login. Push payloads with head-commit metadata use that commit's author; a Git display name is never a login. Payloads without that metadata retain the legacy pusher identity. GitHub/Gitea PR events prefer the PR author over the delivery sender; automatic Git batches carry only the Git name/email.
2. Resolve the author email through `outputs.author_resolution.email_mappings`.
3. Query the review head commit and use the linked `author.login`: GitHub uses `GET /repos/{owner}/{repo}/commits/{headSha}`; Gitea/Forgejo uses `GET /repos/{owner}/{repo}/git/commits/{headSha}`. The lookup uses the output repository and credentials, runs only for issue creation, and caches both the pending request and its result per dispatcher. GitLab's commit API exposes no platform username for a commit author, so this step does not apply there.
4. Use the push event's retained pusher login only if the lookup found no linked author or failed.

`email_blacklist` blocks author assignment, including API lookup and pusher fallback. `assign_committer: false` also disables those paths. `add_owners_as_assignees` independently adds and deduplicates matched OWNERS entries. Existing issues keep their assignees.

If no identity resolves, creation proceeds without an author assignee. On GitHub/Gitea, only an explicit HTTP 422 assignee validation error causes one retry without `assignees`; authentication, rate limits, other validation failures, and unknown POST outcomes propagate. A failed retry also propagates. GitLab resolves each username to its numeric ID through `GET /api/v4/users?username=`, drops unknown usernames instead of failing, and does not retry creation.

The publishing account must have permission to assign issues, and the assignee must be eligible in the target repository. GitHub can silently ignore assignees without push access; Gitea also ignores assignment without issue write access. GitLab silently drops assignees who are not project members, and GitLab CE silently ignores the plural `assignee_ids` field entirely (multiple assignees are a Premium feature), so a single assignee is sent as `assignee_id`. GitLab membership itself becomes effective for assignment only after asynchronous `project_authorizations` propagation, so an issue created seconds after a member add can still lose the assignee. Successful creation alone does not prove assignment. Private GitHub commit lookup additionally needs Contents read permission. See the [GitHub issue API](https://docs.github.com/en/rest/issues/issues#create-an-issue), [GitHub commit API](https://docs.github.com/en/rest/commits/commits#get-a-commit), [Gitea commit API](https://docs.gitea.com/api/operations/repo-get-single-commit/), [Gitea issue handler](https://github.com/go-gitea/gitea/blob/main/routers/api/v1/repo/issue.go), and the [GitLab issue API](https://docs.gitlab.com/api/issues/#new-issue).

Example (per-problem mode):

```yaml
outputs:
  channels:
    - name: gitea-problem-issues
      kind: gitea_problem_issue
      trigger: gitea
      resolved_action: close
      assign_committer: true
      owners_file: OWNERS
      add_owners_as_assignees: true
      severity_label_prefix: "aicr:problem:"
      notify_feishu:
        webhook_url_env: FEISHU_ISSUE_NOTIFY_WEBHOOK
        secret_env: FEISHU_ISSUE_NOTIFY_SECRET
```

Example (consolidated mode — all problems in one issue):

```yaml
outputs:
  channels:
    - name: gitea-problem-issues
      kind: gitea_problem_issue
      trigger: gitea
      issue_mode: consolidated
      marker_prefix: "[AICR]"
      resolved_action: close
      severity_label_prefix: "aicr:problem:"
```

## Managed GitHub problem issues

The `github_problem_issue` channel works identically to `gitea_problem_issue` but targets the GitHub REST API. It reconciles managed GitHub issues based on problem fingerprints using string label names (not numeric IDs). On every summary publish it creates issues for new fingerprints and applies `resolved_action` only to disappeared fingerprints confirmed by lifecycle analysis.

Like the Gitea variant, it supports `issue_mode: consolidated` to merge all problems from one review into a single issue.

As with Gitea, managed issue titles stay output-generated and concise; `aicr.publish_summary.title` is rendered inside the body summary section instead of replacing the GitHub issue title.

Key differences from `gitea_problem_issue`:

- **Labels**: GitHub uses string names directly (`labels: ["bug", "aicr:problem:high"]`); Gitea uses numeric IDs.
- **Resolved action**: GitHub does not support deleting issues; `resolved_action` can be `close` (default), `mark_resolved`, or `none`. The `delete` option is not available.
- **API headers**: `accept: application/vnd.github+json`, `x-github-api-version: 2022-11-28`, `authorization: Bearer <token>`.
- **Base URL**: Defaults to `https://api.github.com`; for GitHub Enterprise, set to `https://ghe.example.com/api/v3`.
- **Permissions**: the trigger or channel `token_env` must resolve to a token with repository Issues read/write access. Alternatively, a trigger-level `app` block lets AICR sign a GitHub App JWT and auto-refresh installation tokens — see `docs/ai/architecture.md` §3.2.1. Channel-level `token_env` takes priority over trigger-level `app` token. GitHub webhook event checkboxes such as **Issues** or **Issue comments** only subscribe AICR to inbound events; they do not grant REST API permissions. For GitHub Apps, update repository permissions and reinstall/refresh the installation after changing them. For fine-grained PATs, grant at least Metadata read plus Issues read/write for the target repository; add Contents read if AICR should read `OWNERS`.
- **Failure handling**: a GitHub issue API 403/404/5xx is recorded as a failed dispatch result and logged with the channel name. In a routed multi-channel setup, later channels (for example Feishu/WeCom notifications) are still attempted. If every dispatch attempt fails, the review run ends as `skipped` with `skipReason: output_dispatch_failed` instead of failing trigger processing.

Channel fields:

| Field | Meaning |
| --- | --- |
| `marker_prefix` | Title prefix used to identify managed issues; defaults to `[AICR]` |
| `marker_label` | Hidden body marker used to scope managed issues; defaults to `aicr-managed` |
| `labels` | GitHub label names to attach to every created issue |
| `issue_mode` | `consolidated` (default), `per_problem`, or `per_commit` |
| `resolved_action` | `none`, `close`, or `mark_resolved`; defaults to `close` |
| `assign_committer` | Assign the resolved review author to created issues; defaults to `true` (see Assignee resolution) |
| `owners_file` | Repository file to read for path owners; defaults to `OWNERS` |
| `add_owners_as_assignees` | Set to `true` to add matched OWNERS entries as assignees |
| `severity_label_prefix` | When set, auto-create and attach one severity label such as `aicr:problem:high` |
| `severity_label_colors` | Optional severity-to-color map for auto-created labels |
| `notify_feishu` | Optional issue-created notification webhook config |

Example:

```yaml
outputs:
  channels:
    - name: github-problem-issues
      kind: github_problem_issue
      trigger: github
      resolved_action: close
      assign_committer: true
      owners_file: OWNERS
      add_owners_as_assignees: true
      severity_label_prefix: "aicr:problem:"
```

## Managed GitLab problem issues

The `gitlab_problem_issue` channel reconciles managed GitLab issues from problem fingerprints, sharing the gitea/github lifecycle model: issue modes, scope fingerprints, cross-scope coordination, file-scope guards, and title policy all behave the same. On every summary publish it creates issues for new fingerprints and applies `resolved_action` only to disappeared fingerprints confirmed by lifecycle analysis.

Key differences from `gitea_problem_issue`:

- **Project addressing**: the target project is the trigger/workspace `repoRef` (a numeric ID or a URL-encoded `group/subgroup/project` path); set the channel `project_id` to override it.
- **Labels**: comma-separated label names in the create body (`labels: "bug,aicr:problem:high"`); GitLab creates missing project labels automatically. Severity labels are still resolved explicitly through the project labels API (`?search=` then create) so colors apply.
- **Assignees**: numeric IDs via `GET /api/v4/users?username=`. A single assignee is sent as `assignee_id` because GitLab CE silently drops the plural `assignee_ids` field (multiple assignees are Premium-only). Assignees must be project members; GitLab silently drops non-members, and a freshly added member may remain unassignable until asynchronous member-authorization propagation completes.
- **Resolved action**: supports `none`, `close`, `mark_resolved`, and `delete`. Closing and marking resolved use `state_event`; deletion uses `DELETE /projects/:id/issues/:iid`.
- **Ancestry checks**: cross-scope commit order uses the merge-base API (`GET /projects/:id/repository/merge_base`) instead of a compare endpoint; a missing or failed merge-base result skips the old scope like a compare failure.
- **API headers**: `PRIVATE-TOKEN: <token>` (or a project/group access token) against `{base_url}/api/v4`.

Channel fields:

| Field | Meaning |
| --- | --- |
| `marker_prefix` | Title prefix used to identify managed issues; defaults to `[AICR]` |
| `marker_label` | Hidden body marker used to scope managed issues; defaults to `aicr-managed` |
| `labels` | GitLab label names to attach to every created issue |
| `project_id` | Override target project (numeric ID or `group/project` path) |
| `issue_mode` | `consolidated` (default), `per_problem`, or `per_commit` |
| `resolved_action` | `none`, `close`, `mark_resolved`, or `delete`; defaults to `close` |
| `assign_committer` | Assign the resolved review author to created issues; defaults to `true` (see Assignee resolution) |
| `owners_file` | Repository file to read for path owners; defaults to `OWNERS` |
| `add_owners_as_assignees` | Set to `true` to add matched OWNERS entries as assignees |
| `severity_label_prefix` | When set, auto-create and attach one severity label such as `aicr:problem:high` |
| `severity_label_colors` | Optional severity-to-color map for auto-created labels |
| `notify_feishu` | Optional issue-created notification webhook config |

Example:

```yaml
outputs:
  channels:
    - name: gitlab-problem-issues
      kind: gitlab_problem_issue
      trigger: gitlab
      issue_mode: consolidated
      resolved_action: close
      assign_committer: true
      severity_label_prefix: "aicr:problem:"
```

## GitHub and Gitea code references

GitHub and Gitea/Forgejo issue comments both support fenced Markdown code blocks, so AICR renders referenced code as portable Markdown rather than depending on one provider's proprietary review UI. For each problem whose `file:line` can be found in the parsed diff, AICR adds a small fenced code block with nearby context lines below the location in the problem body and, where templates list problems in a summary table, below the table as separate code reference sections.

GitHub also has first-class line anchors and rich selected-line references in its web UI. Gitea/Forgejo has file line anchors and standard Markdown fences, but not a GitHub Copilot-identical rich reference card API. The portable fenced-block rendering keeps GitHub, GitHub Enterprise, Gitea, and Forgejo behavior consistent.

Code reference snippets are bounded and safe by default:

- Source: parsed diff only; no extra repository read is performed for rendering.
- Size: at most 12 lines and 2000 characters per problem.
- Safety: snippets pass through the same output secret scrubber before dispatch.
- Fallback: if the line is outside the diff or unavailable, AICR keeps the normal location text/link and omits the code block.

## No-problems policy

The implemented `no_problems` policy controls whether a successful review with zero actionable problems should publish a summary to each output channel.

Effective policy is resolved in this order, from low to high precedence:

1. Built-in channel defaults.
2. Global `outputs.no_problems`.
3. Per-channel `outputs.channels[].no_problems`.
4. Workspace defaults: `workspaces.defaults.outputs.no_problems` and `workspaces.defaults.outputs.channel_overrides.<channel>.no_problems`.
5. Per-project overrides: `workspaces.instances.<workspace_id>.outputs.no_problems` and `workspaces.instances.<workspace_id>.outputs.channel_overrides.<channel>.no_problems`.

Use positive wording: `no_problems.action: publish|suppress|publish_if_summary`. When nothing is configured, managed problem-issue channels default to `publish` (publishing drives stale issues to close), IM bots default to `publish_if_summary`, and everything else defaults to `suppress`. Lifecycle or audit channels can opt in to `publish` explicitly. The removed `no_findings` spelling is rejected by config validation.

This is an output-layer policy. It does not replace `review.skip_lgtm`, and it must not suppress error reports or problem lifecycle reconciliation: managed problem-issue channels reconcile stored findings on every genuine review outcome even when their zero-problem summary is suppressed (`resolved_action: none` is the lifecycle opt-out).

Example:

```yaml
outputs:
  no_problems: { action: suppress }
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      webhook_url_env: AICR_FEISHU_WEBHOOK
      no_problems: { action: suppress }
    - name: audit-archive
      kind: gitea_issue
      trigger: gitea
      no_problems: { action: publish }

workspaces:
  defaults:
    outputs:
      no_problems: { action: suppress }
  instances:
    critical-service:
      source_repo: { trigger: gitea, repo: "org/critical-service" }
      outputs:
        channel_overrides:
          feishu-code-review:
            no_problems: { action: publish }
```

If every configured summary channel suppresses a zero-problem result, the run is marked skipped with `skipReason="no_problems_suppressed"` in the run summary.

When an agent repair attempt only returns prose equivalent to “no actionable problems” or “no reviewable code”, AICR normalizes it to `skipReason="lgtm"` or `skipReason="no_reviewable_code"`. This keeps IM channels quiet even when their `no_problems` policy would publish a non-empty zero-problem summary. Managed problem issues still reconcile on these runs, so a clean review closes findings the lifecycle model confirms as fixed.

## Template rendering

Built-in templates are packaged in `packages/outputs/src/template-engine.ts`. They are intentionally small and cover problem-comment and summary variants for every built-in channel kind.

A channel may pin a named template from the database-managed `outputs.templates` map via `templates.problem` / `templates.summary`. A configured named reference wins over workspace-directory and built-in lookup; the referenced document is markdown with optional frontmatter (display metadata only — only the body is rendered).

Override templates per workspace by placing files under:

```text
workspaces/<workspace_id>/templates/
```

Candidate filenames are resolved in this order:

1. `<channel-name>.<kind>.md.hbs`
2. `<channel-name>.<kind>.hbs`
3. `<channel-kind>.<kind>.md.hbs`
4. `<channel-kind>.<kind>.hbs`
5. `<kind>.md.hbs`
6. `<kind>.hbs`

Common template variables:

| Variable | Meaning |
| --- | --- |
| `{{event.author}}` | Normalized event author when available |
| `{{event.email}}` | Author's email when available |
| `{{event.displayName}}` | Author's display name when available |
| `{{event.url}}` | Raw event URL when available; templates should not assume this is always a PR/MR URL |
| `{{target.displayText}}`, `{{target.markdownLink}}` | Safe target label/link for PR, MR, commit, P4 changelist, SVN revision, manual, or scheduled events |
| `{{repo.fullName}}` | Repository reference |
| `{{run.id}}` | Review run id when available |
| `{{specialistAgents}}` | Comma-separated specialist roles assigned to this run, e.g. `migration, recovery`. Available in problem and summary templates after the shadow job is queued. Omitted without a recorded assignment. |
| `{{specialistStatus}}` | First publication snapshot of execution, completion, valid checks, failures and coverage for the assigned roles. |
| `{{atMentions}}` | Pre-rendered channel-specific mention string |
| `{{vcs.branch}}` | Git branch name (when available) |
| `{{vcs.sourcePath}}` | Provider-specific source namespace/path, such as a depot or repository subpath (when available) |
| `{{vcs.workspace}}` | Source-control client/workspace name captured from the submitter event (when available); for P4 this comes from trigger `%client%` / payload `client`, not from the analysis client configured for AICR |
| `{{vcs.repositoryPath}}` | Repository/depot reference path |
| `{{summaryTitle}}` | Optional short summary title supplied via `aicr.publish_summary.title` |
| `{{summary}}` | Summary Markdown |
| `{{problems}}` | Template problem list |
| `{{problem.file}}`, `{{problem.line}}`, `{{problem.location}}` | Location fields for one reported problem |
| `{{problem.severity}}`, `{{problem.category}}`, `{{problem.message}}`, `{{problem.suggestion}}` | Problem content fields |
| `{{problem.codeSnippet}}`, `{{problem.codeLanguage}}`, `{{{problem.codeFence}}}` | Optional AICR-derived code reference snippet, language, and pre-built fenced code block |

Built-in problem and summary templates show assigned roles. Background checks may still be pending at publication. Named and workspace templates can use `{{#if specialistAgents}}Assigned specialists · {{specialistAgents}}{{/if}}`. For linked IM reports, place the line in the `Review target` list. The template receives no patch, claim or verdict from the specialist job.

For Git-based channels (`gitea_*`, `github_*`, `gitlab_mr_review`), built-in templates prefer `@username` formatting when a provider username is available. If a display name is also available, they render it as `@username (Display Name)` so the platform can still resolve the mention while humans see the nickname. IM bot summary templates (`feishu_bot`, `wecom_bot`, and future IM channels) use the same human-readable `@username (Display Name)` convention for event authors; native bot mentions still flow through the separate `{{atMentions}}` / author-resolution path when enabled.

IM native mentions require platform identity evidence. Webhooks without a member
directory use only explicit `outputs.author_resolution.email_mappings`; VCS logins
and delivery actors are never assumed to be platform user IDs. File directories
replace this fallback and supply the resolved native mention to custom templates.
`mention_author: false` disables directory matching and dynamic mobile reminders.
For shared P4 accounts, map the complete submitter workspace to a member key with
`author_mappings`, or enable `guess_author` for unambiguous workspace matching.
See [member directory format](design/member-directory.md) and
[`example/wecom-members.yaml`](../example/wecom-members.yaml).

Keep member files owned by the runtime user, with directory mode `0700` and file
mode `0600`. For `deploy.sh` deployments, `/app/data/private` maps to the host's
`data/db/private`; deployment permission repair preserves this private subtree
and task backups under `data/db/build`.

Aggregated reports preserve every problem's message, suggestion and code reference
without fixed field-length or problem-count caps. WeCom webhook Markdown is bounded
at 4096 UTF-8 bytes; Feishu webhook requests at 20 KiB and application card requests
at 30 KiB. Feishu budgets include JSON escaping, signing fields or the serialized
card, recipient and recovery UUID. Oversized reports receive a truncation notice;
native mentions, report links and card actions remain. WeCom application reports
split at their 2048-byte content limit with per-part receipts.

Templates must use `{{problems}}` and `{{problem.*}}`; the removed `{{findings}}` and `{{finding.*}}` variables are not provided.

After rendering, AICR fixes and validates Markdown before dispatch. If a template cannot be made safe and valid, prefer a plain-text fallback over dropping the report.

Built-in templates must not render `[View PR]` for non-PR/MR events. For push, commit, P4, SVN, scheduled, or manual reviews, render `target.markdownLink` when available, otherwise render `target.displayText`, and omit the target line when neither exists. Commit/revision URLs may be derived from supported SCM providers or explicit URL templates such as a P4 Swarm changelist URL template.

Supported URL-template fields on triggers and channels are `commit_url_template`, `revision_url_template`, and `change_url_template`. Supported variables are `{{revision}}`, `{{commit}}`, `{{commit_id}}`, `{{headSha}}`, `{{head_sha}}`, `{{baseSha}}`, `{{base_sha}}`, `{{repo}}`, `{{repo_ref}}`, `{{provider}}`, `{{trigger}}`, and `{{workspace_id}}`; values are URL-encoded before substitution.

```yaml
triggers:
  - name: p4-main
    kind: p4
    change_url_template: "https://swarm.example.com/changes/{{revision}}"

outputs:
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      revision_url_template: "https://review.example.com/revisions/{{revision}}"
```

## Agent prompt requirement

The [base prompt](../prompts/system/code-reviewer.system.md) and the runtime prompt agree on the division of work.

- Report each actionable issue through `aicr.report_problem`. When its schema advertises `impact`, include only directly supported relationships. Cite a file, side and visible line for each edge and reference the risk by local ID.
- Keep `aicr.publish_summary` readable on its own. The host selects the chart, converts channel labels, validates evidence and calls `Port.ReportDiagram` without an extra model request. It accepts only a narrow subset of legacy summaries for evidence matching.

- Use `aicr.skip` when no actionable result should be dispatched, including empty/no-reviewable-code changes.
- Use `aicr.fetch_more_context` only for bounded, justified source-context gaps.
- Use `aicr.try_blame` only for bounded, justified VCS attribution context.
- Do not treat stdout as the final review channel.

When changing the tool contract, update the prompt, this document, `docs/ai/architecture.md`, the relevant roadmap summary in `docs/ai/index.md`, examples, and unit tests together.

## Slack Socket Mode 接收

Slack 命令可选择 HTTP callback 或 socket_mode，二者互斥；Bot API 输出和回复恢复规则不变。

Set `feedback_messages: true` on a Slack connection to receive [channel feedback](site/src/content/docs/en/integrations/slack.md#channel-feedback) over the selected transport. Only an authorized feedback binding admits statements. Channel edits and deletions update that message alone. Channel events cannot run review commands.
App-Level Token 与 Bot OAuth token 分开，接收器核验 hello App ID 与命令 team，复用当前授权和持久审查流程。
配置、应用级切换、代理及回切步骤见[Slack 指南](site/src/content/docs/zh-cn/integrations/slack.md#使用-socket-mode)。
