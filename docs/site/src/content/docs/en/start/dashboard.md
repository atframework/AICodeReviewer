---
title: Admin dashboard and review details
description: Sign in, inspect reviews and budgets, preview migrations, publish or roll back revisions, resolve issues and review audit logs.
---

Open `/` or `/admin` on the running service. When unauthenticated, the page renders only the bilingual sign-in view (`#login-view`) with a language toggle and exposes no plugin lists, mounted routes, template names, workspace names, config generations, or runtime data.

Before starting the service, configure administrator credentials in the deployment environment:

- `AICR_ADMIN_USERNAME` and `AICR_ADMIN_PASSWORD_HASH` (recommended, `scrypt:<salt>:<hex>` or `sha256:<hex>`) or `AICR_ADMIN_PASSWORD` for browser sign-in.
- `AICR_PLATFORM_ADMIN_TOKEN`: optional Admin API bearer token for scripts and automation calling `/api/admin/*`. A machine API token (`AICR_PLATFORM_API_TOKEN`) is scoped to machine review endpoints.

After sign-in, the server persists only the SHA-256 digest of the session ID in the transactional `admin_sessions` collection (default TTL `28800` seconds, configurable via `plugin_platform.admin.session_ttl_seconds` or `AICR_ADMIN_SESSION_TTL_SECONDS`) and sets an `HttpOnly; SameSite=Lax; Path=/` cookie (automatically adding `Secure` over HTTPS or `X-Forwarded-Proto: https`). Cookie-authenticated `POST`/`PUT`/`DELETE`/`PATCH` requests enforce Same-Origin and CSRF checks.

## Switch workspaces and views

After you sign in, the top bar shows the application name, workspace, account and role. Use it to switch between authorized workspaces, change languages, refresh the dashboard or sign out.

On a small screen, expand **Menu** to view your account and role. Switching workspaces resets the selection, cancels outstanding requests and refreshes the panels. The dashboard has 13 tabs.

1. **Overview**: workspace review totals, success rate and findings count, active workers and model slot usage, daily spend and background budget, service health and mounted route count, operational alerts, and recent reviews.
2. **Projects**: every workspace authorized for the current user, including Git/SVN/P4 repository bindings, language, model chain, knowledge bases, enabled output channels, and latest review, with search filtering and one-click workspace switching.
3. **Live & Replay**: task dependencies, plan version switcher, live SSE stream and an on-demand body inspector, with steering/follow-up input and operator-confirmed manual skill loading.
4. **Events & Queue**: redacted webhook/trigger admission, deduplication, ignore, and rejection logs filtered by status (7-day retention sweep), plus queue summaries and authorized dead-letter retry or cancellation.
5. **Models**: redacted deployment `model_bindings` (provider, endpoint, model, rate-limit pool, reference pricing, credential env var name, and injected status — never secret values) alongside the workspace's complex and fast slot chains.
6. **Plugins & Routes**: built-in and managed workspace plugins, authorized uninstall preview with durable receipts, and all mounted `shared` and `workspace` dynamic routes.
7. **Skills**: routing rollout, weighted miss-selection (26% estimate), paired review, ablation, and suggestion/draft export views; auto-apply endpoints always return HTTP 405.
8. **Knowledge**: multi-KB comparison with dynamic baseline switching, defect drill-down, instance status, partitioned audit progress, learning impact, strategy auto-optimization, and entry version lookup/restore.
9. **Config** shows effective values and their sources. Edit individual layers, preview a migration, publish, roll back or export settings.
10. **Templates**: bilingual parity status (`zh-CN` / `en`) across every built-in plugin prompt and render template, with safe side-by-side content preview.
11. **Budget & Retention**: available background funds under the current policy, model slot usage, free disk space and plugin cleanup progress.
12. **Improvements & global evaluation** brings together evaluations, feedback and issues from authorized projects.
13. **Audit log** lists administrative events by type.

## Why an audit can finish without adding entries

In Knowledge, check the repository revision and cycle. A worker can finish a queue job after checking only the source. A unit counts as verified when model verification succeeds. It may contain no new facts or match an existing entry.

Expand **Verified units in this cycle** for paths, fact counts and unit IDs. **Unverified units** shows reasons for blocked or failed work. Both tables show 50 rows per page. Knowledge jobs use a separate ledger by default and can incur charges even when the shared balance is zero. Earlier holds remain on the original ledger. In `shared` mode, if the available balance is zero, check today's settled review costs, the maintenance allowance and outstanding reservations from earlier days. Reconcile uncertain charges before retrying.

## Find plugins and routes

Switch between **Plugins** and **Routes**. Each page has 20 entries by default, with options for 50 or 100. Search by name, instance or path. Filter by type, method, status and workspace. Select a plugin name to see its full contributions, instance and available actions. Select the route count to open linked routes, then select a route owner to find its plugin. Use browser Back to return to the source page. Inventory or permission changes can reset the list to the first authorized page.

## Publish a revision or migrate an earlier record

Open **Config** to check the file baseline and published database revision below the heading. The baseline is the configuration file's schema version. **None active** means the service is using the file configuration. **Effective field sources** counts fields by source for the selected layer. Expand the effective configuration to inspect individual fields. Editing the form or JSON adds an **Unsaved changes** indicator beside the heading until you publish or discard the draft.

Platform administrators manage host model bindings and shared defaults. Workspace administrators may edit permitted overrides for their own workspace. Select the workspace and layer, then check the effective values and their sources. Define a shared chain once in `plugin_platform.defaults.model_chains`. An override replaces a named chain in full. Include every candidate, its reasoning effort and the retry limit you want to keep.

Search effective values by field, override, change or error. The form and JSON editor share one draft. After editing JSON, choose **Apply JSON to form**. Use the dedicated fields for credentials. When switching bindings, choose an effort supported by that model. Leave the output limit empty to use the available model capacity, context and budget. Expand the model changes to compare each candidate's capacity and input and output rates. The editor retains your draft on conflict. Record the changes you want to keep before refreshing.

Editing a workspace's evaluation weights replaces its entire `eval_candidates` list. The form keeps inherited inline chains and their settings intact. API clients should start from the redacted `editorValues` in the workspace's `GET /api/admin/effective-config` response. The `inline:` identifiers in the runtime view are internal and cannot be submitted as model names.

1. Edit the changes in the form or advanced JSON editor. Omitted fields retain their values. The service preserves `false`, `0` and empty lists. For ordinary fields, `null` removes the database override and restores the file value for that layer. If the workspace file also sets a value, select **Inherit** or use `{"$inherit":true}` to use the shared value.
2. After a v1.1 upgrade, the file baseline remains active. A platform administrator can select a legacy generation in history, preview its fields, confirm the scope and select compatible fields. Preview the selection again. Legacy records, unconfirmed fields and empty changes cannot activate a revision.
3. Check the changes, sources, affected workspaces, in-flight jobs and candidate rates before publishing. The server returns `409` if another administrator publishes a revision or the file baseline changes. Refresh the view, verify the baseline and preview again.
4. To undo changes, roll back the selected layer to an earlier revision or restore its file baseline. Preview and confirm either action to create a new generation. Accepted jobs retain their original snapshots. Revoked model access or a changed binding catalog blocks further model requests for affected jobs.

Before entering webhook secrets or tokens, set the same deployment variable `AICR_CONFIG_SECRETS_KEY` on every replica. Use a random 32-byte key encoded as standard Base64 or 64 hexadecimal digits. Omit a credential to retain it. Explicitly clear an optional credential to remove it. Supply appropriate credentials again when changing destinations. The exported YAML is redacted. Masks cannot restore secrets. Store the key separately from database backups.

## Resolve issues and inspect the audit log

Open **Issues & dispositions** under **Improvements & global evaluation**. The list defaults to open cards. Select the workspace and time range to filter cards by their last occurrence. The heading counts matching cards. Each card groups events by workspace, category, reason code and stage. Its lifetime count includes events before the selected range. Duplicate events count once. Late events from older builds still count.

To opt in, add `issue_diagnosis: { enabled: true }` under `plugin_platform.host` in the file and restart. Every five minutes the worker checks new and existing cards with no new event in the last five minutes. Recurring incidents also qualify 15 minutes after the first event or last attempt. Later batches include only new events. Older responses without completion evidence provide context only. It moves a card to monitoring when each failure has a later complete response for the same logical request and all charges are accounted for. It groups the remaining cards by workspace and sends up to 12 at a time to `feedback.classification_chain`. The model sees categories, known stages, reason codes and counts. It cannot modify repositories or configuration, resend messages or settle charges.

Diagnostics share background slots and have separate accounting with no default spending cap. Set `issue_diagnosis.daily_cost_micros` to limit spending. A monitoring recommendation must meet `feedback.confidence_threshold`. Pending charges, delivery incidents and interruptions stay open. A new event reopens a monitored card. A manual decision takes precedence over an outstanding model reply.

If v1.2.7 rejected a complete array reply, the worker can read the original receipt for seven days without calling the model again. It updates the batch only when the ordered cards, event counts and priced reply match. A new event or manual action on any card prevents recovery of the original batch.

Choose **Automatic monitoring** to see issues the system continues to track. Monitoring leaves the card open for further action. Check the analysis source, time and suggested action. A successful retry can leave the cost of an earlier request unconfirmed. Pending calls do not establish how much was charged. If delivery is uncertain, check the platform receipt before resending.

If the diagnostic budget or available slots run out, the system retries later. It does not automatically resend an interrupted diagnosis or one with unconfirmed costs. If a model chain is missing, check the chain configured for feedback classification.

Choose **All statuses** or a specific status to find earlier cards. Older cards may have no automated analysis. To act manually, switch to the card's workspace and expand **Manual action (optional)**. Resolving an issue requires a note, verification evidence and the verified version. You can also close or withdraw a card. The first recurrence in a later build reopens the card and retains its disposition history. On `409`, refresh and check the latest state before retrying.

Members with review read access and configuration write access can label routing decisions for the selected workspace. Open the report, select the complexity and mark confirmed high risks before submitting the final label. The shadow prediction stays hidden. Only labeled tasks contribute to comparisons. Tier errors count tasks, while missed high risks count individual risks. Quality results produced jointly by several models appear under `mixed_fallback`. Calls, usage and cost remain with the models that ran.

Select one workspace to review low-confidence feedback from [chat replies](/en/integrations/im-bots/) and [repository comments](/en/integrations/vcs-providers/). Check the report and finding, then confirm the classification, correct it or ignore the message. Compare total classification calls with calls of unknown cost before interpreting the expense figures.

In **Feedback access**, check callback and delivery status. Repository writers and members with higher permissions can provide feedback by default. Workspace administrators can grant time-limited exceptions to individual readers for a particular repository, record a reason and revoke an exception. The legacy list is for migration review only. A platform administrator can initiate a binding challenge. Before it expires, the member must reply to the original IM message and mention the app in a repository comment, using the respective codes. Bind once across workspaces. Each message still requires authorization for its target repository. Messages awaiting a permission check do not count toward scores.

Filter the **Audit log** by sign-in activity, sensitive content access, configuration, issue disposition, knowledge recovery or feedback. Set a time range and search for actors, actions or correlation IDs. Across workspaces, the list and totals only cover authorized projects. **Plugins & Routes** distinguishes registered built-ins from mounted instances. A shared endpoint appears only when an authorized workspace has a corresponding binding.

## Live review details

In **Live & Replay**, select a review, then select a plan version, node, and event. The event body shows the material recorded for that step, including the model input and output, tool calls and results, and checkpoints where available. The host applies secret masking and audits access to each body.

Review diagrams mask detected secrets in titles and labels. With `source:read` access, select an edge to inspect the code at the reviewed revision. Removed edges show the old file at the diff base. Audit records for diagram and source views omit file paths and source text.

Members with review read access can inspect details in that workspace. By default, the service retains details for seven days from the end of analysis. Set `retention.execution_details_days` globally or per workspace. An expired detail request returns HTTP 410 while retaining the minimal reconciliation summary. See the [configuration reference](/en/reference/config-fields/).

On mobile, selecting a run opens its events. Choose **Tasks & input** to switch nodes. Open an event to read its body and close it to return focus to that row. Scrolling back pauses following. Choose **Latest** to resume. The timeline shows up to 100 events per segment. Search by keyword or filter by stage or failure. Event links include the run ID and sequence.

The event stream resumes from the last contiguous sequence. The browser reconnects after a short interruption and uses the same cursor when routed to another service instance. A permission change closes the stream on its next authorization check. The browser clears the accessed details when the server returns a denial.

With the `review:steer` or `review:followUp` permission, you can send a message to an active primary review or specialist node. A steering message joins the session after the current batch of tools finishes. A follow-up starts once the current loop settles. The panel shows whether the message was accepted, added to the session, or discarded. Pending messages expire after 30 minutes or when authorization is revoked. If the node advances before submission, check the current target and submit again.

## Diagnose hooks

1. Open **Live & Replay**, choose the review and select **Hook execution**. Find the operation, destination and attempt. A denial before `result.commit` can explain a missing report. A denial during `delivery.prepare` affects that target. Compare the initial and effective limits when a [diagram](/en/configuration/outputs/#review-diagrams) is missing.
2. Check the host outcome and receipt separately. A completed hook chain can still have an `unknown` provider receipt. An `after` observer error cannot undo a successful write. Look for a separate `delivery.reconcile` attempt if the adapter supports it. Avoid resending while the result is unknown.
3. In **Improvements & global evaluation → Hook performance**, compare the last 24 hours, 7 days or 30 days with the preceding interval of equal length. Latencies are histogram upper bounds. Check sample counts before comparing P95 or P99. Fewer than 20 or 100 samples respectively, missing timings, or a changed plugin, timeout or policy can make the comparison unreliable.

### Try a candidate policy

Open **Hook policy trials** in the same view. Starting or stopping a trial requires `config:write` and `review:read` in that workspace.

- Enter a candidate version, operations, sample percentage, review limit (at most 1,000) and deadline within 30 days. The optional channel filter takes short names such as `feishu` or `wecom`. Each workspace can have one active trial.
- Define the entire candidate before policy in up to 32 rules. For example, limit `delivery.prepare` to one message on `wecom`. Preview and then start. Only newly admitted reviews can enter the sample. A trial never renders an image, writes to the destination or publishes its rules.
- Compare the first decision that differs. Check the number of incomparable or interrupted samples before interpreting the impact report. Details include retries, while the summary counts the first attempt per operation. Stopping, expiration, loss of permission or a change to the active policy ends the comparison. Publishing a change still requires a separate approval.

### Review diagram feedback

On a saved report, identify the whole diagram or a particular finding and, if needed, an element. In an authorized reply to the original message, start with `incorrect diagram #2` or `incomplete relationship whole diagram`. Use one displayed target. Quoted text and fenced code do not count. Missing or ambiguous links cannot authorize a change.

A workspace or platform administrator checks the finding, evidence and delivery before confirming or dismissing feedback. A confirmed relationship error can suspend the same evidence in subsequent diagrams. A layout decision applies to the affected channel and format. Correct or revoke an earlier confirmation when appropriate. A diagram opinion does not decide whether the finding is valid.

## Costs and data retention

**Budget & Retention** shows the workspace's current UTC day, formal review spend, background limit, settled usage, open reservations, and calls with unknown cost. The capacity line shows active model requests by purpose and formal requests waiting for a slot. The same view lists plugin datasets pending purge, datasets whose purge was verified, and the retention period after plugin uninstall. Viewing these figures requires configuration read access.

Temporary knowledge checks may wait for the repository to report whether a change was integrated. Timeline and private draft expiry checks continue separately. Each task runs at most once at a time, and shutdown waits for both.

Expand **Holds and settlements** to see open calls across UTC days. You need both configuration and review read access in the selected workspace. **Ledger** defaults to **Background tasks**. Choose **Knowledge tasks** or **Issue diagnosis** to inspect their separate charges. Diagnosis uses background maintenance slots and leaves the background budget above unchanged.

Select a date or enter the original UTC date and physical call ID to check a settlement. Paging and **All open holds** stay within the selected ledger. Switching ledgers clears the call ID and returns to the first page for the selected date. Calls with unknown costs still need reconciliation. Reclaimable space remains unknown if the dataset provides no size estimate.

In **Templates**, filter by name or language and show only mismatches to find missing translations. On mobile the preview button appears at the top of each entry.

In **Knowledge**, check **Audit progress** for pinned revisions, incomplete units and failure reasons. In **Maintenance & history**, enter the repository, source revision and delta key. Check uncovered paths, remaining parts and estimated input. Only an eligible preview offers confirmation. Changing any input invalidates that preview.

Members with `plugin-data:uninstall` can preview and uninstall approved standalone trigger instances for their workspace from **Plugins & Routes**. The preview lists the retention period for each private file dataset. On confirmation, the service issues a receipt with the scheduled purge times. Set `retention.plugin_uninstall_days` globally or per workspace.

**Knowledge** shows the current UTC day's shadow retrieval counts for each configured comparison backend. It lists comparable and unavailable trials, exact text matches after whitespace normalization, entries found on each side, and total retrieval time. These counts measure overlap. Claims about retrieval quality require independently checked expected facts.

With `compare_member_removal` enabled for a fusion plan, the panel lists shared, lost, and added retrieval results and total time for each removed knowledge base. Complete reviews are sampled independently using `review_shadow_percent`. Their panel lists formal-only, comparison-only, and shared findings, with reasons for unavailable results. Defect detection rates require an independently verified reference set.

The daily post-update panel reports applicable updates, updates retrieved by the review, updates eligible for removal, and comparison results. Sampled single-entry additions on Git also get a full paired review, with separate counts for findings with and without the update. Repeated submissions of the same code revision count once per update. Assess correct adoption and changes in defect detection using independently verified results.

In **Knowledge**, the scheduled audit list shows verified files, bytes, partitions and facts against each repository's frozen source version. The separate source-check count includes work done without model budget. Configure an approved extractor and maintenance binding to enable fact verification.

**Skills** summarizes the current UTC day's shadow selection by node. It lists skills selected on both sides, skills unique to each side, and nodes with unavailable comparison results. The dashboard keeps skill descriptions and summaries out of these totals.

**Skill omission checks** shows whether rule-based and routed selections matched the checks identified with `skills.audit_chain`. It distinguishes a suitable description that was filtered out, missing guidance, and unresolved checks. These figures describe the selections. Review execution and final findings are tracked separately.

**Paired reviews** shows comparable and unavailable reviews, common and unique findings, and comparison execution time. The panel identifies samples affected by human input or tool policy. Comparison requests count toward the background evaluation budget.

**Shadow specialists** summarizes background comparisons by role. When the performance role is enabled, matching benchmark changes are evaluated after the formal report commits. The panel counts overlapping findings and those found on only one side. Reports and delivery use the formal results.

## Manual skills

In an active review, choose the node and **Load skills manually**. Select the
approved versions and any dependencies that require manual approval. Confirm
with a local operator account from `plugin_platform.host.local_review_operators`.
The control panel requires workspace permission and a separate operator
confirmation. Confirmation must reach the service over TLS (or a trusted reverse proxy setting `X-Forwarded-Proto: https`) or a loopback
connection. A revoked invocation is removed from the queue or blocks further
use in the affected session.

## API and monitoring

Every `/api/admin/*` endpoint accepts both a signed-in session cookie (with Same-Origin and CSRF validation on mutating requests) and an Admin bearer token via `Authorization: Bearer …`. Pass the workspace ID via `X-AICR-Workspace` (or the `workspace` query parameter).

| Endpoint | What it returns |
| --- | --- |
| `POST /api/admin/login` | Verifies admin username and password, persists a SHA-256 session, and sets an HttpOnly cookie |
| `POST /api/admin/logout` | Revokes the persisted session and clears the session cookie |
| `GET /api/admin/session` | Signed-in principal, role, authorized workspaces, and session expiry (HTTP 401 when unauthenticated) |
| `GET /api/admin/overview` | Workspace review summary, active workers and model slots, budget usage, health status, and mounted route count |
| `GET /api/admin/workspaces` | Authorized workspace details, repositories, language, model chain, and channel summary |
| `GET /api/admin/models` | Redacted deployment `model_bindings` (never secret values) and workspace slot model chains |
| `GET /api/admin/events` | Redacted webhook/trigger admission, deduplication, and rejection records (7-day retention sweep) |
| `GET /api/admin/queue` | Queue status counts and job list |
| `POST /api/admin/queue/<jobId>/retry` | Authorized dead-letter job retry (requires workspace admin permission) |
| `POST /api/admin/queue/<jobId>/cancel` | Authorized queued/active job cancellation (requires workspace admin permission) |
| `GET /api/admin/routes` | Use `workspace=all` for authorized routes or specify one workspace to include its own and shared routes |
| `GET /api/admin/plugins` | Built-in and hosted plugins. Both inventories accept `workspace=all`, `limit`, `cursor`, `q`, `type`, `status` and `owner`. Use a plugin row’s `key` as `detail` for its details. Stale cursors return `409` |
| `GET /api/admin/templates` | Bilingual parity status (`locales`, `parityOk`) and safe preview text for all built-in templates |
| `GET /api/admin/config/schema` | Field types, constraints, inheritance and permissions for this scope |
| `GET /api/admin/effective-config` | Redacted values, sources, active generation and persistent head |
| `POST /api/admin/config/preview` | Preview edits, migration, rollback or reset and obtain a candidate ID and digest |
| `POST /api/admin/config/publish` | Confirm with `scope`, `candidateId`, `digest`, `operationId` and `expectedGeneration` from the preview |
| `POST /api/admin/config/rollback` | Confirm a previewed rollback to an earlier revision |
| `POST /api/admin/config/reset-baseline` | Confirm restoration of the file baseline for the selected layer |
| `GET /api/admin/config/history` | Cursor-paginated legacy records and managed revisions |
| `GET /api/admin/config/export.yaml` | Export redacted YAML for the selected layer |
| `GET /api/admin/improvements` | Filter issue cards by `workspace`, `status`, `from` and `to`. Supports `workspace=all` and `status=observing`. |
| `GET /api/admin/improvements/<cardId>` | Read one card and its disposition history |
| `POST /api/admin/improvements/<cardId>/<action>` | Submit `version` with `resolve`, `withdraw` or `close` |
| `GET /api/admin/audit` | Filter by `type`, `query`, `from` and `to` with millisecond timestamps. Page with `cursor` and `limit` |
| `GET /api/admin/budget/reservations` | Query background receipts by default or add `account=knowledge` for the independent knowledge ledger or `account=diagnosis` for issue diagnosis. Filter by `utcDate`, `physicalCallId` and `offset`. Omit the date for open holds |
| `POST /api/admin/knowledge/recovery` | Preview a maintenance delta. To confirm, submit the returned `previewId` as `confirm` |
| `GET /api/admin/feedback/access` | Applications, reader exceptions and visible account bindings for the workspace |
| `POST /api/admin/feedback/access` | Grant or revoke exceptions, start a two-channel challenge or unlink an account |
| `GET /api/admin/runs` | Workspace review list with a pagination cursor |
| `GET /api/admin/runs/<id>/timeline` | Event headers after the optional `afterSeq` cursor |
| `GET /api/admin/runs/<id>/stream` | Server-sent events. Resume with `Last-Event-ID` or `afterSeq`. |
| `GET /api/admin/runs/<id>/content/<ref>` | Audited event body with caching disabled |
| `GET /api/admin/runs/<id>/inputs` | Permitted message types, targets, current session positions, and receipts |
| `GET /api/admin/runs/<id>/skills` | Manual skill versions for `nodeId`, `planVersion`, and `expectedLeaf` |
| `POST /api/admin/runs/<id>/skill-invocations` | Submit selected skill versions and an operator confirmation |
| `DELETE /api/admin/runs/<id>/skill-invocations/<operationId>` | Revoke the selected invocation with operator confirmation |
| `POST /api/admin/runs/<id>/inputs` | Send `nodeId`, `planVersion`, `expectedLeaf`, `operationId`, `kind`, and `text`. HTTP 202 confirms acceptance. HTTP 409 indicates that the target changed. |
| `GET /api/admin/operations` | Workspace budget, model capacity, purge totals, current UTC day's comparison counts, and repository audit progress |
| `GET /metrics` | Process counters and duration histograms in Prometheus text format |

`/metrics` is a service monitoring endpoint. Its dimensions describe outcomes and omit workspace names, review IDs, source paths, and prompt contents. Configure an approved OTLP/HTTP receiver with `plugin_platform.telemetry.otlp_traces_endpoint` to receive trace events. The trace exporter queues bounded batches and records dropped traces if the receiver fails.
