---
title: Output Channels and Routing
description: Configure output channels, routing rules, the zero-problem policy, label management, and the managed-problem-issue lifecycle.
---

After a review finishes, AICodeReviewer dispatches the result to one or more
**output channels** — PR line comments, IM bots, managed issues — based on
**routing rules**. The `outputs` namespace defines the channels, the routes,
the template engine, and the zero-problem policy that decides whether a
clean review should notify anyone.

An interruption before the provider call can return the prepared delivery to
pending if the worker still holds its lease. A permission denial rejects the
delivery. Once the call starts, an uncertain result requires reconciliation.

```yaml
outputs:
  template_engine: handlebars
  no_problems: { action: suppress }
  channels:
    - name: gitea-pr-review
      kind: gitea_pr_review
      trigger: gitea
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
```

## Long reports on the plugin platform

Set `plugin_platform.admin.public_base_url` to the dashboard's HTTPS base address without credentials, query parameters or a fragment. When an IM message or repository comment exceeds the channel limit, it includes an excerpt, a short report number and a link to the saved report. Without a base address, the message uses a relative `/admin` path. Recipients must sign in and have access to the workspace.

The channel option `no_problem_policy: skip` suppresses notifications for completed reviews with no findings. A coverage gap still produces a warning even when the review found no problems.

## GitHub, Gitea, and GitLab comments on the plugin platform

Register a comment channel under the workspace's `outputs.channels`. Each channel is bound to one approved repository. At admission, the host pins the repository, target kind, target number, and output binding. It sends the comment after committing the report. Push reviews continue through their other configured channels. [GitHub comment API](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) [Gitea comment API](https://docs.gitea.com/api/1.26/operations/issue-create-comment/)

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # Channel name within this workspace.
          - id: github-comment
            # Platform plugin. For Gitea, use @aicr/plugin-integration-gitea.
            plugin_id: '@aicr/plugin-integration-github'
            # API base URL. Include /api/v1 in the Gitea base URL.
            endpoint: https://api.github.com
            # The repository this channel may reply to.
            repository_id: org/payments
            # Deployment environment variable for the comment credential.
            token_env: AICR_PAYMENTS_GITHUB_COMMENT_TOKEN
            # Send a summary for a clean review. Set skip to omit it.
            no_problem_policy: summary_only
```

For GitLab, use `@aicr/plugin-integration-gitlab` and include `/api/v4` in the base address. Use the full repository path, including subgroups. The host supplies the configured project token in the `PRIVATE-TOKEN` header and selects the notes endpoint for the pinned target kind. [GitLab Notes API](https://docs.gitlab.com/api/notes/) [GitLab token authentication](https://docs.gitlab.com/api/rest/authentication/#personal-project-and-group-access-tokens)

Verified events for new or reopened issues in authorized repositories start triage. The platform reads the workspace's trusted revision and posts using the project-local issue number. If the confidentiality flag is true or absent, the platform acknowledges the event and skips triage. [GitLab issue events](https://docs.gitlab.com/user/project/integrations/webhook_events/#work-item-events)

The service records the comment ID returned by the platform. If the request disconnects without a configured reconciliation endpoint, the delivery stays unknown pending a trusted receipt or verification.

## Incoming webhooks for IM summaries

Use a workspace output channel to send a short review summary. Store the
complete Slack, Discord, Feishu, or WeCom webhook URL in a deployment
environment variable, including any secret path or query value. AICR checks
Slack's `200 ok` reply. For Discord it requests `wait=true` and records the
returned message ID. Feishu and WeCom return a status in the response body.
An ambiguous reply leaves the delivery unknown and AICR does not resend it
automatically.
[Slack incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)
[Discord execute webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
[Feishu custom bots](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot)
[WeCom webhook setup](https://cloud.tencent.com/document/product/1759/128391)

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # Channel name within this workspace.
          - id: slack-review
            # Use @aicr/plugin-integration-discord for a Discord webhook.
            plugin_id: '@aicr/plugin-integration-slack'
            # Environment variable holding the complete webhook URL.
            webhook_url_env: AICR_PAYMENTS_SLACK_WEBHOOK_URL
            # Send a brief summary when the review has no findings.
            no_problem_policy: summary_only
```

Use HTTPS. HTTP is limited to explicitly enabled loopback fixtures. URL
rotation applies to new deliveries on restart. Existing deliveries stay
bound to the URL approved when their review was accepted. Mentions are
disabled for summaries.

For Feishu, use `@aicr/plugin-integration-feishu`. If signature verification
is enabled on the bot, set `webhook_signing_secret_env` to the environment
variable holding the signing secret. AICR signs each request when it sends
it. For a WeCom group webhook, use `@aicr/plugin-integration-wecom` with the
complete URL, including its `key` query parameter.

For Telegram, select `@aicr/plugin-integration-telegram`. Set
`webhook_url_env` to the environment variable holding the full `sendMessage`
URL, including the bot token. Set `telegram_chat_id` to the numeric chat ID
as a quoted string. AICR confirms delivery only when Telegram returns the
configured chat ID and a positive message ID. [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage)

## Review diagrams

New reviews on supported `plugin_platform.workspaces.<id>.outputs.channels[]` channels default to `diagram.mode: auto`. **WeCom group bots may send two messages after an upgrade.** Set `diagram.max_messages: 1` to keep one. Set `diagram.mode: "off"` to disable diagrams for a channel. Reviews accepted before the feature was enabled do not gain extra messages.

AICR selects up to three findings with verified relationships, starting with the highest severity. One diagram can show separate flows, possible event sequences or state transitions. Numbers refer to findings in the report. A coverage warning still applies to the whole review. No eligible evidence means no diagram.

| Destination | Automatic presentation | Alternative |
| --- | --- | --- |
| GitHub and GitLab comments and managed issues | Mermaid in the message | `ascii` forces a text diagram. |
| Gitea | Text diagram | Choose `mermaid` only after checking the repository's renderer. |
| Feishu application or webhook | One card with text and an image when the upload app is available | Without the app, include a text diagram in the summary. |
| WeCom group webhook | The original PNG follows a confirmed summary | With `max_messages: 1`, include a text diagram in the summary. |
| Slack, Discord and Telegram | One summary with a text diagram | Disable it with `"off"`. |

The example below keeps WeCom to one message and enables image uploads for Feishu. Replace both example IDs with the corresponding values from the same tenant. Keep secrets in the deployment environment.

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          - id: changes
            plugin_id: '@aicr/plugin-integration-wecom'
            webhook_url_env: AICR_PAYMENTS_WECOM_URL
            diagram: { max_messages: 1 }
          - id: review
            plugin_id: '@aicr/plugin-integration-feishu'
            webhook_url_env: AICR_PAYMENTS_FEISHU_URL
            diagram:
              mode: auto
              labels: symbols
              feishu_upload:
                app_id: cli_example
                tenant_id: example_tenant
                app_secret_env: AICR_PAYMENTS_FEISHU_APP_SECRET
                scope: im:resource:upload
```

### Authorize Feishu uploads

For an application bot, replace `webhook_url_env` and any signing key with `feishu_app`. Set `app_id`, `app_secret_env` and `tenant_id` to the upload application's values and add the verified internal group as `chat_id`. The bot needs permission to send messages, read the group, check membership and upload the image. This mode checks the internal group directly.

For a custom bot webhook with a separate upload application, follow these steps.

1. Enable the [bot](https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info.md) on a custom app in the webhook's tenant. Grant [image upload](https://open.feishu.cn/document/server-docs/im-v1/image/create.md) with `im:resource:upload` or `im:resource`. Configure the granted scope on the channel.
2. Grant `tenant:tenant:readonly` for [tenant verification](https://open.feishu.cn/document/server-docs/tenant-v2/query.md). Use the actual `tenant_key` for `tenant_id`. AICR obtains a [tenant token](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal.md) at dispatch and checks the tenant and bot status before sending any image bytes.
3. Keep the app secret separate from `webhook_signing_secret_env`. A confirmed upload supplies an `image_key` for the [card's image component](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/image.md). The webhook sends the message. Upload permission grants no messaging or feedback rights.

Feishu [limits uploads](https://open.feishu.cn/document/server-docs/im-v1/image/create.md) to 50 per second and 1,000 per minute. A PNG for a message must be nonempty, at most 10 MB and no larger than 12,000 × 12,000 pixels. The [custom bot limits](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot.md) are 5 sends per second and 100 per minute per bot and tenant. The upload and message have separate receipts.

### Check a missing diagram

- Check the channel's presentation settings and the [Hook execution view](/en/start/dashboard/#diagnose-hooks). Chat and repository diagrams default to `symbols`. They keep qualified function names, types, tables and fields that pass the label checks, such as `Billing::Account.pay` and `charges.order_id`. Set `labels: masked` on a channel to show `pay` and use aliases for tables and fields. This affects only the diagram and caption. The report text may still show those names.
- The host protects the report reference and main text first. It can reduce the number of panels, use ASCII or omit the diagram when the renderer or budget prevents the preferred format. The local text limits are 3,000 UTF-8 bytes for Feishu and 2,048 for WeCom. The [Feishu webhook limit](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot.md) applies to the whole request. AICR allows 20,000 bytes including the signature.
- PNGs are generated locally and limited to 1,800,000 bytes. WeCom receives Base64 and an MD5 checksum of the original PNG. Check the [WeCom bot guide](https://developer.work.weixin.qq.com/document/path/91770) and test in the target group before enabling two messages. The current provider image limit and display behavior remain unverified.
- A later review of the same pull request can omit an unchanged attachment already confirmed at the same chat destination. The current report still includes the evidence. Check the upload, message and attachment receipts separately. A missing response never justifies resending an image or summary. If an upload is uncertain and no message has been sent, a text summary may still follow.
- If the local PNG renderer is busy, AICR retries up to three times within the original deadline. If it stays busy, the delivery records `renderer_busy` and sends the main text alone.
- If a Feishu image upload returns HTTP 401 or 403, delivery stops. Check the app permissions. For an upload rejected with 429, AICR keeps the rejection receipt and waits for `Retry-After` before sending the first text card. It accepts seconds or an HTTP date and waits 60 seconds for a missing or invalid value. Manual dispatch observes the same delay. AICR never repeats the upload or resends a rejected or uncertain message.
- `details_expired` means the details expired before dispatch and delivery stopped. `receipt_metadata_failed` means the provider confirmed delivery but AICR could not prepare the diagram deduplication record. No resend is needed.

## Bind an approved SDK output plugin

Select an instance in `plugin_instances` approved by the deployment lockfile. Declare the `output` contribution and the `egress` dependency in the manifest. Add the channel ID to the lockfile's `allowedDestinations`. The plugin uses the channel ID to acquire `Port.Egress`, and the host builds a JSON request from the committed report and sends it to the configured destination. The plugin implements `prepare`, `send`, and optionally `reconcile`. Enable reconciliation together with a same-origin `status_endpoint`.

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # Channel ID allowed by the deployment lockfile.
          - id: quality-gate
            # Plugin ID in the manifest and lockfile.
            plugin_id: example.quality-gate
            binding:
              # Configured instance in this workspace.
              instance_id: gate
              # Output contribution exposed by the instance.
              contribution_id: report
            # Approved endpoint for committed reports.
            endpoint: https://quality.example/aicr/reports
```

After a restart, status queries use the stored intent. Changing the package, instance configuration, or destination leaves old deliveries attached to their original binding and state.

## `outputs.template_engine`

| Value | Description |
| --- | --- |
| `handlebars` (default) | Handlebars templates (`*.hbs`). Built-ins live in `templates/builtin/*.hbs`. |
| `eta` | Reserved — accepted by the schema, but only Handlebars is implemented; setting it has no effect. |

Override templates per workspace by placing files under
`workspaces/<workspace_id>/templates/`. Candidate file names are checked in
order: `<channel_name>.<kind>.md.hbs` → `<channel_name>.<kind>.hbs` →
`<channel_kind>.<kind>.md.hbs` → `<channel_kind>.<kind>.hbs` →
`<kind>.md.hbs` → `<kind>.hbs`.

## `outputs.no_problems` — zero-problem policy

Decides whether a successful review with **no actionable problems** should
notify each channel.

| `action` | Behavior |
| --- | --- |
| `suppress` | Do not notify when there are no problems. |
| `publish` | Always notify, even with zero problems. |
| `publish_if_summary` | Notify only if a non-empty summary was produced. |

When nothing is configured, the default depends on the channel kind: managed
problem-issue channels (`*_problem_issue`) default to `publish` — publishing is
what drives stale issues to close; IM bots default to `publish_if_summary`;
everything else defaults to `suppress`.

The policy is set at three levels, each more specific:

1. `outputs.no_problems` (global default for all channels)
2. per-channel `no_problems` inside `outputs.channels[]`
3. per-workspace + per-channel via
   `workspaces.instances.<id>.outputs.channel_overrides.<channel>.no_problems`

```yaml
outputs:
  no_problems: { action: suppress }
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      no_problems: { action: suppress }

workspaces:
  instances:
    critical-service:
      outputs:
        channel_overrides:
          feishu-code-review:
            no_problems: { action: publish }   # this repo wants an audit trail
```

If all selected summary channels suppress a zero-problem result, the run is
recorded as skipped with `skipReason="no_problems_suppressed"`. The policy
only gates visible summaries: managed problem-issue channels still reconcile
stored findings on every genuine zero-problem review so confirmed fixes can
close (`resolved_action: none` opts out).

Managed consolidated issues update as individual findings are confirmed fixed.
The Resolved section retains cumulative progress, original locations and diagnostic
excerpts across subsequent updates. Closing also updates the body to show no open
findings. In an open consolidated issue, a resolved finding reported again returns
to the open list, including across commits with confirmed ancestry and when no
other finding is newly resolved. Other resolved history stays unchanged; closed
issues are outside this reconciliation. Lifecycle analysis verifies the original
failure mechanism rather than
requiring every suggested improvement. Negative or missing verdicts get one further
check; uncertain results remain open. Logs correlate each fingerprint and outcome
code with its run and commit without recording source text or model prose.

## `outputs.channels[]` — output targets

Every channel has a `name` (referenced by routes and workspace output lists)
and a `kind`. The common fields below apply to most kinds; kind-specific
fields are listed under each kind.

### Common fields

| Field | Type | Description |
| --- | --- | --- |
| `name` | string | Unique channel id. |
| `kind` | string | Channel kind (see list below). `gitea_finding_issue` is removed — use `gitea_problem_issue`. |
| `trigger` | string | Trigger name this channel binds to (for VCS-backed kinds). |
| `mention_author` | bool | @-mention the review author. VCS PR/issue kinds default to `true`. Slack/Discord/Telegram default to `true` when a directory or mapping is configured, otherwise `false`; see the platform guides for other IM kinds. |
| `mention_fallback` | enum | `all` (mention everyone) or `skip` (no mention if author not found). Slack/Discord/Telegram accept only `skip`. |
| `author_mappings` | map | For Slack/Discord/Telegram, map review identities to native user IDs, or local member keys with a file directory. API-directory values must be snapshot members. |
| `member_directory` | object | Slack/Discord API directories or a scoped file directory; Telegram uses files. See each platform's setup and permissions. |
| `guess_author` | bool | Slack/Discord/Telegram default to `false`. Enable workspace heuristics and the dedicated identity model after exact directory matching fails. |
| `no_problems` | object | Per-channel zero-problem policy (see above). |
| `commit_url_template` | string | Override commit link for push/commit targets. |
| `revision_url_template` | string | Override revision link (P4/SVN). |
| `change_url_template` | string | Override change link. |
| `marker_prefix` | string | Title prefix for managed issues (e.g. `[AICR]`). |
| `marker_label` | string | Hidden label identifying managed issues (e.g. `aicr-managed`). |
| `labels` | string[] | Labels to attach. |
| `label_ids` | int[] | Numeric label ids (some VCS APIs). |
| `issue_mode` | enum | `per_problem`, `consolidated` (default), or `per_commit`. |
| `issue_link_card` | enum | `brief` (default), `titles`, or `full`. Controls linked-report content on `feishu_bot`, `feishu_app`, `wecom_bot`, and `wecom_app` when co-routed with an issue or PR/MR channel. |
| `resolved_action` | enum | `none`, `close`, `mark_resolved`, or `delete`. Action when a problem is fixed. |
| `assign_committer` | bool | Add the resolved review author to newly created managed issues (default `true`); see assignment rules below. |
| `owners_file` | string | Path to OWNERS file (default `OWNERS`). |
| `add_owners_as_assignees` | bool | Add matched OWNERS as assignees. |
| `severity_label_prefix` | string | Auto-created label prefix (e.g. `aicr:problem:`). |
| `severity_label_colors` | map | Custom label colors (hex without `#`). |
| `review_mode` | enum | `auto` (default), `review`, or `comment`. |
| `review_event` | enum | `COMMENT` (default) or `REQUEST_CHANGES`. |
| `review_update_strategy` | enum | `always_new` or `update_existing` (default). |
| `notify_feishu` | object | Optional Feishu notify-on-issue-creation (`webhook_url_env`, `secret_env`). |

### Issue assignment

GitHub/Gitea managed issues resolve the event login, then `outputs.author_resolution.email_mappings`, then the linked head-commit author, and finally the retained push pusher. Pushes with head-commit metadata use that author's identity; PR events prefer the PR author over the delivery sender. Git display names are not platform logins. GitHub queries `/repos/{owner}/{repo}/commits/{sha}`; Gitea/Forgejo queries `/repos/{owner}/{repo}/git/commits/{sha}`. Queries use the output repository and credentials and are cached per review.

`email_blacklist` and `assign_committer: false` block author lookup and fallback. OWNERS assignments remain independent. Missing identities or failed lookups leave the author unassigned. Only explicit HTTP 422 assignee validation errors trigger one creation retry without assignees; other failures propagate. Existing issue assignees are retained.

The publishing account needs assignment permission, and the target user must be eligible. GitHub/Gitea can silently ignore assignment when the publisher lacks the required repository access; check the created issue's assignees. Private GitHub commit lookup needs Contents read permission. GitLab currently supports MR discussions/notes only; issue creation and assignment are unimplemented.

### Channel kinds

| Kind | Description |
| --- | --- |
| `slack_app` | Bot API report to a joined Slack channel; [setup and commands](/en/integrations/slack/). |
| `discord_bot` | Bot API report to an ordinary guild text channel; [setup and commands](/en/integrations/discord/). |
| `telegram_bot` | Bot API report to a private/group/supergroup chat; [setup and commands](/en/integrations/telegram/). |
| `gitea_pr_review` | Inline line comments on Gitea/Forgejo pull requests. |
| `github_pr_review` | Inline line comments on GitHub pull requests. |
| `gitlab_mr_review` | Inline line comments on GitLab merge requests. |
| `gitea_problem_issue` | Managed Gitea issues created/closed per problem fingerprint. |
| `github_problem_issue` | Managed GitHub issues per problem fingerprint (no delete — GitHub does not support it). |
| `gitlab_problem_issue` | Managed GitLab issues per problem fingerprint (assignees must be project members; CE effectively supports one assignee; delete requires owner/admin). |
| `gitea_issue` | Post the aggregated review as a comment on an existing Gitea issue. |
| `github_issue` | Post the aggregated review as a comment on an existing GitHub issue. |
| `feishu_bot` | Push aggregated problems to a Feishu (飞书) group via custom bot. |
| `feishu_app` | Send the shared Feishu report card through a custom application's bot; see [setup and member matching](/en/integrations/im-bots/#feishu-custom-application). |
| `wecom_bot` | Push aggregated problems to a WeCom (企业微信) group via webhook. |
| `wecom_app` | Send the aggregated report through a WeCom self-built application to explicit members or one appchat group; see [IM bots](/en/integrations/im-bots/#wecom-custom-application). |

### `review_mode` — PR review API strategy

For `*_pr_review` / `*_mr_review` kinds:

| Value | Behavior |
| --- | --- |
| `auto` (default) | Try the PR review API first; fall back to issue comment on 403/422. |
| `review` | Always use the PR review API, no fallback. |
| `comment` | Always post a plain issue comment, never the review API. |

The companion `review_event` field controls the event type used with the review
API: `COMMENT` (default) or `REQUEST_CHANGES`.

### PR review summary update strategy

`review_update_strategy` controls how the PR summary behaves across pushes:

| Value | Behavior |
| --- | --- |
| `always_new` | Create a new review/comment on every push (original behavior). |
| `update_existing` (default) | Find and update the previous AICR summary comment on the PR. Open issues are kept; resolved issues are marked with ✅; new issues are tagged with the introducing commit. |

AICR identifies its own managed comments via stable **managed comment markers**
derived from `marker_prefix`/`marker_label`, so only AICR-owned summary
comments are updated and other comments are left untouched.

## `outputs.routes` — send results to the right channels

Routes map review outputs (`line_comments` and `summary`) to channel lists.
A `default` route applies to every event; `rules[]` override for specific
triggers or target kinds.

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      - match:
          trigger: p4-main
          target_kind: commit
        summary: [feishu-code-review]
      - match:
          trigger: github
          target_kind: push
        summary: [feishu-code-review, github-problem-issues]
```

| Field | Type | Description |
| --- | --- | --- |
| `default.line_comments` | string[] | Channels for inline line comments. |
| `default.summary` | string[] | Channels for the aggregated summary. |
| `rules[].match.trigger` | string | Match events from this trigger name. |
| `rules[].match.target_kind` | string | Match a target kind (e.g. `commit`, `push`, `pull_request`). `pr` is normalized to `pull_request`. |
| `rules[].line_comments` | string[] | Override line-comment channels for matched events. |
| `rules[].summary` | string[] | Override summary channels for matched events. |

Per-workspace output lists (`workspaces.instances.<id>.outputs.line_comments`
and `.summary`) take precedence over the global routes for that workspace.

## Label management (`review.labels`)

AICodeReviewer can skip reviews based on labels and auto-tag PRs/MRs/issues.
This lives under `review` (not `outputs`) but is closely related to output
dispatch.

```yaml
review:
  labels:
    ignore: ["aicr:ignore", "aicr-ignore"]   # skip review if any label matches
    auto_tag: "aicr"                         # tag added when AICR starts
    reviewed_tag: "aicr:reviewed"            # tag added when review completes
```

| Field | Behavior |
| --- | --- |
| `ignore` | Checked at the webhook layer. If a PR/MR/issue carries any listed label, AICR returns immediately without scheduling a review. |
| `auto_tag` | Fixed tag applied by output dispatchers (`gitea_pr_review`, `github_pr_review`, `gitlab_mr_review`, `gitea_issue`, `gitea_problem_issue`, `github_problem_issue`, `gitlab_problem_issue`) when publishing. Created automatically if missing. |
| `reviewed_tag` | Tag applied when a review completes. |

All fields support the global → workspace-level override layering.

## Managed problem-issue lifecycle limit

For a `consolidated` report keyed by PR or MR number, an identical replay at the same commit skips the write. A reassessment can update diagnostics while retaining missing findings. An empty result can close prior findings only after AICR verifies commit order and the analyzer confirms the fix. Older commits and inconclusive comparisons leave the report intact. A resolved fingerprint that reappears in an open report becomes active again.

`gitea_problem_issue`, `github_problem_issue`, and `gitlab_problem_issue`
reconcile stale managed
issues by listing only the most recent open issues. The cap lives under
`review.problem_issue` and can be tightened per workspace.

```yaml
review:
  problem_issue:
    max_recent_issues: 30   # default; valid range is 1..200

workspaces:
  instances:
    latency-sensitive-service:
      review:
        problem_issue:
          max_recent_issues: 10
```

If a repository has more open managed issues than the limit, fingerprints
outside the recent window are not deduplicated or closed in that run. Later
runs — or a temporarily raised cap — handle large cleanup runs.

If one configured output channel cannot publish, AICR logs the channel failure
and continues trying the remaining routed channels. A run where every dispatch
attempt fails is reported as `skipped` with
`skipReason: output_dispatch_failed` (instead of
`review_orchestration_failed`), so the review result and failure cause stay
visible without poisoning the trigger queue.

## Non-PR target links

Built-in templates render `target.markdownLink` / `target.displayText` instead
of assuming every review is a PR. Gitea, Forgejo, GitHub, and GitLab commit
links are derived from trigger `base_url`, repo, and revision. P4/SVN/internal
systems provide explicit URL templates via the trigger's `change_url_template`
or `revision_url_template` (variables are URL-encoded before substitution):

```yaml
triggers:
  - name: p4-main
    kind: p4
    change_url_template: "https://swarm.example.com/changes/{{revision}}"
  - name: svn-main
    kind: svn
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
```

## Where to go next

- The full per-channel field contract, including the MCP tool contract that
  agents use to fetch more context, is in
  [Output channels](/en/integrations/output-channels/).
- For trigger-side URL templates and file filters, see
  [VCS providers](/en/integrations/vcs-providers/).
