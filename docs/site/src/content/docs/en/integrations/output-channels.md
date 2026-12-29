---
title: Output channels
description: How AICR's MCP report tools turn agent findings into PR comments, issues, and IM cards.
---

AICR separates the agent's job (code reasoning) from its own job (the report
contract, validation, routing, and rendering). Every formal review result flows
through AICR's tools, never through free-form agent stdout. The same reported
problem renders cleanly as a VCS line comment, an issue entry, or an IM summary
card.

## Feishu application and custom bot delivery

Select one Feishu transport per channel in `plugin_platform.workspaces.<workspace>.outputs.channels`. For a custom bot, set `webhook_url_env` and optionally `webhook_signing_secret_env`. For an application, set `feishu_app` with `app_id`, `app_secret_env`, `tenant_id` (the internal chat's tenant key) and `chat_id` (an `oc_` ID). Keep the secret in the named environment variable. The app needs permission to send messages, read the chat and check membership.

Before each upload or [message](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create), AICR checks that the group is internal, belongs to the pinned tenant and includes the active bot. This route does not query enterprise details. A confirmed send needs a successful business response with the expected chat and a message ID. To send image cards, add `diagram.feishu_upload` with the same app, tenant and secret reference plus the granted upload scope. Webhook delivery with a separate upload app still checks its tenant via enterprise details.

## Automatic batch recovery

Automatic commit batches persist analysis results and per-channel receipts.
Recovery skips the analysis and confirmed sends. Each remote report write has a
stable operation ID, persisted before sending. GitHub/Gitea issue and review
publishers and GitLab MR publishers query a hidden body marker to recover lost
responses. Managed issue state changes and deletes query the original resource.
If the same dispatch reaches an update for an already recovered managed issue,
it reuses that issue's receipt. GitLab managed issues carry the marker in
`description`.

Feishu applications reuse a stable UUID for at most 59 minutes after the first
attempt. Feishu/WeCom webhooks cannot query an uncertain send and do not resend
it automatically. Missing or ambiguous markers, denied queries and expired UUIDs
retain an unknown outcome. Queries are limited to 20 pages of 100 items and a
30-second deadline. Report publication and local persistence are separate
transactions; exactly-once delivery is not guaranteed.

The existing retry budget and one terminal-failure recovery still apply.
The admin batches API exposes `publications` and `publicationOperations`, with
write and reconciliation counts. Manual Retry retains the remote journal;
changing configuration cannot erase an uncertain send. A journal exceeding the
1 MiB checkpoint cap stops publication while retaining its last saved state.
Use SQLite or Redis for restart persistence. Legacy checkpoints cannot recover
operation IDs they never saved; stop older writers before upgrading.

### Checking a Feishu webhook delivery

The [Feishu custom bot guide](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot) describes the business code returned with HTTP 200. AICR confirms a send on numeric `code: 0`. Older bots can return `StatusCode: 0` and `StatusMessage: "success"` together when `code` is absent. The acknowledgement may lack the message identity needed for feedback.

For a rejected delivery, check the number after `feishu_code_` in the receipt.

| Code | What to check |
| --- | --- |
| [`19007`](https://help.aliyun.com/en/sls/error-codes) | Check whether the group bot is enabled and the webhook belongs to that bot |
| `19021` | Signing secret and server clock |
| `19022` | Outbound IP on the bot's allowlist |
| `19024` | Keyword required by the group bot |
| `9499` | Message format |
| `11232` | Bot rate limit |

For an unconfirmed HTTP 200 response, `feishu_webhook_receipt` logs only HTTP status, signed request size in bytes and a reason code. AICR checks the complete text or card request against 20,000 bytes. Missing, malformed or conflicting evidence stays `unknown`. Check the group before sending again. AICR never automatically repeats an uncertain webhook post.

In runtime diagnostics, the stage identifies the cause. For example, `dispatch.feishu_code_19021` means the bot rejected the request. A `dispatch.feishu_conflicting_codes` entry stays `unknown`.

## The report tools

The in-process tool registry exposes these AICR tools to the review executor:

| Tool | Purpose | Required fields |
| --- | --- | --- |
| `aicr.report_problem` | Report one actionable problem anchored to a changed line | `file`, `line`, `severity`, `category`, `message` |
| `aicr.publish_summary` | Publish a structured Markdown review summary | `markdown` |
| `aicr.skip` | Mark the review as intentionally skipped | `reason` |
| `aicr.fetch_more_context` | Request source context for a changed or narrowly related file | `path`, `reason` |
| `aicr.try_blame` | Request VCS-verified, best-effort line attribution without file content | `path`, `reason` |

`aicr.fetch_more_context` and `aicr.try_blame` are read-only context tools. The
orchestrator replays them through the configured VCS adapter and runs a final
follow-up pass with the fetched content/attribution.

When a review finds actionable problems, `aicr.publish_summary` can include one compact Mermaid flowchart. GitHub, GitLab and Gitea/Forgejo keep the fenced source for native rendering. For an IM-only route, AICR checks the configured adapters. Full reports and reports without a usable details link can include a local PNG. Linked `brief` and `titles` messages omit the diagram.

Use one fenced Mermaid flowchart for native or image-capable channels. Reserve ASCII for text-only IM. A full image report can also convert a standalone chain like `Entry -> Service -> Store` or a simple chain in a text fence. Keep the chain separate from prose and code examples.

For Feishu, grant [image upload](https://open.feishu.cn/document/server-docs/im-v1/image/create) to the app identity used by the tenant token. A user grant alone does not cover the bot. With hosted diagnostics enabled, expand **Channel delivery** in recent runs to check image placement, missing source, renderer limits or upload rejection. A confirmed text message can still have an image failure. Older receipts may lack these details.

- Feishu apps upload the image and insert a zoomable image into the card. A Feishu webhook can set `image_connection` to the name of an enabled `im.connections` Feishu app in the same tenant with image upload permission.
- WeCom bots keep Markdown and mentions, then send the original image and any configured mobile reminder separately. WeCom apps use temporary media. No public image URL is needed.
- Text-only destinations, including the current Slack, Telegram and Discord report adapters, receive a compact text flow. A definite upload rejection allows text fallback. If a write has an unknown outcome, check the platform before retrying.

Use a short `flowchart TD` with 2–10 nodes, up to two nodes per row and simple `-->` arrows. The local renderer uses Noto Sans SC at 3× density (1500 pixels wide), without a public rendering service. Limit each node label to 96 characters and edge label to 12. The local parser accepts up to 14 edges and 3072 bytes of source. Quote code labels as in `A["Client::Run"] --> B["worker->Flush()"]`. Long names wrap within the node. Keep directives, remote resources and HTML out of the diagram.

For a failure branch, use `A -->|"missing row"| B["Skip item"]`. The local renderer also recognizes dotted arrows, database nodes such as `D[("Table")]` and quoted edge labels. It ignores simple color declarations. For older IM reports, an isolated list of connected arrows can become one image. Put one relationship on each line and reuse the same name for a shared node.

If a label contains unsupported characters, the text fallback uses its node ID or omits the edge caption. It shortens oversized labels. When the graph itself cannot be parsed, the report retains readable relationships only when safe to extract. **Channel delivery** distinguishes size limits, long labels, unsupported characters and syntax errors.

:::important[Free-form stdout is not a report]
Agent-adapter runs must not publish natural-language stdout as an IM summary.
If the agent cannot produce structured output, AICR triggers a structured
repair pass and, if that still fails, falls back to a direct LLM call.
Prose that says "no actionable problems" or "no reviewable code" is normalized
to `aicr.skip`, not published as a fallback message.
Context requests require verification after their results are returned, including
in direct fallback. If bounded retries cannot produce verified final output,
the review fails before report publication and managed-issue reconciliation.
:::

## Problem schema

IM reports retain full problem messages, suggestions and code references until
the outgoing message reaches its platform byte limit. Excess text carries a
truncation notice; native mentions and report links remain. See
[IM message limits](/en/integrations/im-bots/#5-markdown-rendering-and-limits).

`aicr.report_problem` accepts a minimal, channel-neutral shape:

| Field | Required | Meaning |
| --- | --- | --- |
| `file` | Yes | Repository-relative path to the affected file |
| `line` | Yes | New-file line number for the primary anchor (must be a changed or diff-commentable line) |
| `end_line` | No | End line for a range problem (rendered as `file:start-end`) |
| `severity` | Yes | `info`, `low`, `medium`, `high`, or `critical` |
| `category` | Yes | Short problem family, e.g. `correctness`, `security`, `api-contract` |
| `message` | Yes | Problem analysis: what is wrong, trigger scenario, impact |
| `suggestion` | No | Smallest plausible fix direction; may include a fenced `diff` patch |
| `fingerprint` | No | Stable dedupe key (preserved in hidden comments where supported) |

`aicr.report_problem` does not accept agent-supplied attribution. When author
or revision context is needed, the agent calls `aicr.try_blame`; AICR validates
the request and feeds attribution back into a follow-up pass.

## Channel kinds

Channel `kind` is a free-form string constrained by the output implementation
registry (Zod validates the shape; the dispatcher resolves the kind).

| Kind | Problem output | Summary output | Notes |
| --- | --- | --- | --- |
| `slack_app` | Buffered for one report | Bounded Slack mrkdwn | Exact connection/channel; [guide](/en/integrations/slack/) |
| `discord_bot` | Buffered for one report | Bounded Markdown with mentions disabled | Exact application/guild/channel; [guide](/en/integrations/discord/) |
| `telegram_bot` | Buffered for one report | Plain text and explicit entities | Exact Bot/chat; [guide](/en/integrations/telegram/) |
| `gitea_pr_review` | One consolidated PR review/comment body | PR review / configured summary publisher | Problems are buffered and flushed as one Markdown body; falls back to one issue comment on 403/422 |
| `github_pr_review` | One consolidated PR review/comment body | PR review / configured summary publisher | Same buffer-and-flush as `gitea_pr_review`; falls back to issue comment on 403/422 |
| `gitlab_mr_review` | MR discussion when `baseSha`/`headSha` available | MR note / configured summary publisher | Falls back to a general MR note when line anchoring is unavailable |
| `gitea_problem_issue` / `github_problem_issue` / `gitlab_problem_issue` | Collected for reconciliation | Creates / updates / resolves managed problem issues | Fingerprint stability matters most here; `github_problem_issue` uses string label names and `resolved_action` supports `none`, `close`, and `mark_resolved` (GitHub has no issue delete API); on GitLab assignees must be project members and CE effectively supports one assignee |
| `gitea_issue` / `github_issue` | Collected, rendered into an issue comment | Aggregated issue comment | Useful for push events or issue-based triage |
| `feishu_bot` | Collected for aggregation | Interactive card (JSON 2.0 schema) | Defaults to brief linked output (`issue_link_card: brief`) when co-routed with an issue/PR channel; see [IM bots](/en/integrations/im-bots/) |
| `feishu_app` | Collected for aggregation | Shared Feishu card via application message API | Defaults to brief linked output when co-routed with an issue/PR channel; optional source-group directory for author mentions; see [IM bots](/en/integrations/im-bots/#feishu-custom-application) |
| `wecom_bot` | Collected for aggregation | Markdown message | Defaults to brief linked output (`issue_link_card: brief`) when co-routed with an issue/PR channel; see [IM bots](/en/integrations/im-bots/) |
| `wecom_app` | Collected for aggregation | WeCom application Markdown parts (`message/send` / `appchat/send`) | Shares `wecom-summary.hbs`, defaults to brief linked output (`issue_link_card: brief`) when co-routed with an issue/PR channel; see [IM bots](/en/integrations/im-bots/#wecom-custom-application) |

:::note[Feishu cards use schema 2.0]
Feishu card payloads set `card.schema = "2.0"` and place markdown under
`card.body.elements`. The legacy 1.0 schema does not render inline code or
language-based code highlighting. AICR applies `toFeishuMarkdown()` before
dispatch.
:::

:::note[PR-review problems are buffered]
`gitea_pr_review` and `github_pr_review` buffer `publishProblem` calls and
flush them as **one** consolidated Markdown reply when `publishSummary` is
called. Do not expect one HTTP POST per problem or per-problem inline
comments. If you configure a PR-review channel only under `line_comments`,
the composite publisher must still call the summary flush, or buffered
problems will be dropped.
:::

GitHub examples: [PR report](/en/integrations/vcs-providers/#github-pr-report)
and [managed issue](/en/integrations/vcs-providers/#github-managed-issue).

## Managed problem-issue lifecycle

For numbered PRs and MRs, partial coverage cannot resolve an omitted finding. If the host filters paths or compresses the review context, a missing diagnostic stays open. Multiple matching open reports stop reconciliation. Reports for other PRs remain untouched.

To reuse an automatically closed report, migrate persistent storage through `045_review_issue_closures`. Enable [authenticated review feedback](/en/configuration/agent/) for a static repository and set `reopen_on_recurrence: true` on the matching problem issue channel. Use `issue_mode: consolidated` and `resolved_action: close` or `mark_resolved`. The switch defaults to off.

AICR records a verified closure under the configured bot and rechecks the remote report. A later commit must descend from the closing commit and repeat an exact resolved fingerprint. A manual closure, an edited report or a similar diagnostic cannot authorize a reopen. A retry or an unverified commit order leaves the verified closed report untouched.

`gitea_problem_issue`, `github_problem_issue`, and `gitlab_problem_issue`
reconcile stale managed
issues across reviews. Key behaviors:

- **Fingerprint stability.** Each problem carries a `fingerprint`. AICR tracks
  open fingerprints in a hidden `aicr:problems` marker inside each managed
  issue. When a previously-open fingerprint disappears, the issue is moved to
  a Resolved section (and optionally closed).
- **File-scope resolution guard.** A problem is only marked "resolved" after
  the lifecycle model verifies the fix against current source. That normally
  requires the current review to re-analyze the file containing it, but a
  genuine empty review (for example an `lgtm` run) with lifecycle analysis
  active verifies every still-open stored fingerprint instead. Without model
  verification, a review that touches unrelated files or finds nothing will
  **not** mark previously-reported problems as resolved. Each managed-issue
  body embeds `aicr:file=<path>` so the file is recoverable.
  Missing candidate files are fetched at the review's pinned VCS revision,
  including files outside the diff. Unavailable or deleted files stay open.
  Source excerpts retain the complete diagnostic line within their budget;
  if that line cannot fit, the finding stays open.
- **Recent-issue cap.** Reconciliation lists only open issues (`state=open`),
  capped by `review.problem_issue.max_recent_issues` (default 30, range 1–200,
  overridable per workspace). Fingerprints outside the recent window are not
  deduplicated or closed in that run.
- **Body budget.** Consolidated bodies are capped at 65,536 UTF-16 units,
  including the `mark_resolved` prefix on closure.
  Resolved Base64 metadata is omitted first, followed by visible resolved
  details. Open content and complete fingerprint markers are preserved. If
  required content still exceeds the budget, publication fails before any
  update, close, or lifecycle comment.
- **GitHub `resolved_action`.** Supports `none`, `close`, and `mark_resolved`
  (GitHub has no issue-delete API). Gitea and GitLab additionally support
  `delete` (on GitLab the token user must be a project owner or admin).
- **GitLab assignees.** Assignees who are not project members are silently
  dropped, and CE ignores the plural `assignee_ids` field, so AICR sends a
  single assignee via `assignee_id`. Newly added members become assignable
  only after GitLab's asynchronous member-authorization propagation.

See [Output channels config](/en/configuration/outputs/) for the
`issue_mode`, `resolved_action`, `assign_committer`, `owners_file`, and
severity-label fields.

## Routing

Channels without an explicit `trigger` use the compatible profile that accepted
the event. An explicit channel trigger takes precedence. GitHub App installation
tokens are resolved for the output channel's trigger and target repository.

GitLab MR channels preserve the full project path, including subgroups, and use
the merge request's project-local `iid`. Note Hooks read that identifier from
the top-level `merge_request`; a note ID or global MR ID cannot replace it.
See the [GitLab discussion API](https://docs.gitlab.com/api/discussions/).

Which channels receive `line_comments` and `summary` for a given review is
resolved per event. Which routing generation applies depends on the config:

- **v2 `routing.rules[]`** (when the config carries routing rules): rules
  match on `triggers`, `target_kinds`, and `source.repo_ref` with an explicit
  `priority`. Channel selection resolves per event as the matched rule's
  `outputs`, then `workspaces.instances.<id>.outputs`, then
  `workspaces.defaults.outputs`, then `outputs.routes.default`. An explicit
  `[]` closes that output kind; only an unset field inherits. A trigger must
  not be steered by both generations at once.
- **Legacy `outputs.routes`** (no routing rules configured): a `default`
  block plus optional `rules` matched on `trigger` and `target_kind`. The
  first matching rule with a non-empty list wins; empty lists fall through to
  the workspace instance, then the default, then — for `line_comments` only —
  the first `*_pr_review` channel.

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      - match: { trigger: p4-main, target_kind: commit }
        summary: [feishu-code-review]
```

## Zero-problem policy

`no_problems.action` decides whether a successful review with no actionable
problems should notify each channel (`publish`, `suppress`, or
`publish_if_summary`). Channels can override the global policy per-channel or
per-workspace. If every selected summary channel suppresses a zero-problem
result, the run is recorded as skipped with
`skipReason="no_problems_suppressed"`. The policy only controls visible
summaries: managed problem-issue channels still reconcile stored findings on
every genuine zero-problem review so confirmed fixes can close
(`resolved_action: none` opts out).

## Where to next

- Full per-channel options and the IM Markdown transforms: see
  [Output channels config](/en/configuration/outputs/).
- Full MCP tool input schemas and the `.aicr-output-state.json` flow: see
  [MCP tools](/en/integrations/mcp-tools/).
- Template variables for summary/problem rendering: see
  [Template variables](/en/reference/template-variables/).
- Setting up Feishu or WeCom group bots: see
  [IM bots](/en/integrations/im-bots/).
