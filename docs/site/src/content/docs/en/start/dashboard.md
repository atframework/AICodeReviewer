---
title: Admin dashboard and review details
description: Sign in to the Admin console, manage all 11 operational views, inspect review plans and execution timelines, and monitor budgets, templates, and metrics.
---

Open `/` or `/admin` on the running service. When unauthenticated, the page renders only the bilingual sign-in view (`#login-view`) with a language toggle and exposes no plugin lists, mounted routes, template names, workspace names, config generations, or runtime data.

Before starting the service, configure administrator credentials in the deployment environment:

- `AICR_ADMIN_USERNAME` and `AICR_ADMIN_PASSWORD_HASH` (recommended, `scrypt:<salt>:<hex>` or `sha256:<hex>`) or `AICR_ADMIN_PASSWORD` for browser sign-in.
- `AICR_PLATFORM_ADMIN_TOKEN`: optional Admin API bearer token for scripts and automation calling `/api/admin/*`. A machine API token (`AICR_PLATFORM_API_TOKEN`) is scoped to machine review endpoints.

After sign-in, the server persists only the SHA-256 digest of the session ID in the transactional `admin_sessions` collection (default TTL `28800` seconds, configurable via `plugin_platform.admin.session_ttl_seconds` or `AICR_ADMIN_SESSION_TTL_SECONDS`) and sets an `HttpOnly; SameSite=Lax; Path=/` cookie (automatically adding `Secure` over HTTPS or `X-Forwarded-Proto: https`). Cookie-authenticated `POST`/`PUT`/`DELETE`/`PATCH` requests enforce Same-Origin and CSRF checks.

## Global top bar and 11 operational tabs

Once signed in, the global top bar shows the application title, an authorized workspace selector (switching workspaces refreshes every panel), the active config generation badge (`File baseline (v1.0.0)` when no database revision has been published yet), an in-place `zh-CN`/`en` language switcher, the signed-in user and role badge, and a sign-out button.

The console is organized into 11 responsive tabs with zero horizontal overflow on desktop and narrow viewports:

1. **Overview**: workspace review totals, success rate and findings count, active workers and model slot usage, daily spend and background budget, service health and mounted route count, operational alerts, and recent reviews.
2. **Projects**: every workspace authorized for the current user, including Git/SVN/P4 repository bindings, language, model chain, knowledge bases, enabled output channels, and latest review, with search filtering and one-click workspace switching.
3. **Live & Replay**: three-column task DAG, two-version plan switcher, live SSE event stream, and audited body inspector, with steering/follow-up input and operator-confirmed manual skill loading.
4. **Events & Queue**: redacted webhook/trigger admission, deduplication, ignore, and rejection logs filtered by status (7-day retention sweep), plus queue summaries and authorized dead-letter retry or cancellation.
5. **Models**: redacted deployment `model_bindings` (provider, endpoint, model, rate-limit pool, reference pricing, credential env var name, and injected status — never secret values) alongside the workspace's complex and fast slot chains.
6. **Plugins & Routes**: built-in and managed workspace plugins, authorized uninstall preview with durable receipts, and all mounted `shared` and `workspace` dynamic routes.
7. **Skills**: routing rollout, weighted miss-selection (26% estimate), paired review, ablation, and suggestion/draft export views; auto-apply endpoints always return HTTP 405.
8. **Knowledge**: multi-KB comparison with dynamic baseline switching, defect drill-down, instance status, partitioned audit progress, learning impact, strategy auto-optimization, and entry version lookup/restore.
9. **Config**: effective workspace settings with inheritance source (`default`/`workspace`), JSON draft preview, CAS conflict-checked publish (`409`), publish history, and one-click rollback.
10. **Templates**: bilingual parity status (`zh-CN` / `en`) across every built-in plugin prompt and render template, with safe side-by-side content preview.
11. **Budget & Retention**: 30% background cost cap, 25% background concurrency cap, model slot usage, and 7-day execution detail and plugin uninstall purge progress.

## Live review details

In **Live & Replay**, select a review, then select a plan version, node, and event. The event body shows the material recorded for that step, including the model input and output, tool calls and results, and checkpoints where available. The host applies secret masking and audits access to each body.

Members with review read access can inspect details in that workspace. By default, the service retains details for seven days from the end of analysis. Set `retention.execution_details_days` globally or per workspace. An expired detail request returns HTTP 410 while retaining the minimal reconciliation summary. See the [configuration reference](/en/reference/config-fields/).

The event stream resumes from the last event sequence. The browser reconnects after a short interruption and uses the same cursor when routed to another service instance. A permission change closes the stream on its next authorization check. The browser clears the accessed details when the server returns a denial.

With the `review:steer` or `review:followUp` permission, you can send a message to an active primary review or specialist node. A steering message joins the session after the current batch of tools finishes. A follow-up starts once the current loop settles. The panel shows whether the message was accepted, added to the session, or discarded. Pending messages expire after 30 minutes or when authorization is revoked. If the node advances before submission, check the current target and submit again.

## Costs and data retention

**Budget & Retention** shows the workspace's current UTC day, formal review spend, background limit, settled usage, open reservations, and calls with unknown cost. The capacity line shows active model requests by purpose and formal requests waiting for a slot. The same view lists plugin datasets pending purge, datasets whose purge was verified, and the retention period after plugin uninstall. Viewing these figures requires configuration read access.

Use **Config** to inspect effective workspace settings, preview drafts, publish with CAS conflict protection, and roll back to an earlier generation. Use **Plugins & Routes** and **Templates** to inspect dynamically mounted routes and bilingual template parity.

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
| `GET /api/admin/routes` | Dynamically mounted `shared` and `workspace` routes; supports `scope=all\|workspace` |
| `GET /api/admin/plugins` | Built-in and active workspace plugin contributions |
| `GET /api/admin/templates` | Bilingual parity status (`locales`, `parityOk`) and safe preview text for all built-in templates |
| `GET /api/admin/effective-config` | Effective settings and inheritance sources for the workspace |
| `POST /api/admin/config/preview` | Previews a config draft and returns candidate metadata and expected generation |
| `POST /api/admin/config/publish` | Publishes a config generation with CAS (`expectedGeneration`); returns HTTP 409 on conflict |
| `POST /api/admin/config/rollback` | Rolls back configuration to a previous generation |
| `GET /api/admin/config/history` | Published config generation history and baseline version |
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
