---
title: Admin dashboard and review details
description: Open the Admin dashboard, inspect a review and its plan versions, and check background spending and metrics.
---

Open `/admin` on the running service. Choose English or Simplified Chinese using the language links. The executable accepts an Admin API bearer token through `AICR_PLATFORM_ADMIN_TOKEN`. Set it through the deployment environment before starting the service. Enter the workspace and token in the **Live Review Details** form. A machine API token is scoped to machine requests.

## Live review details

Select a review, then select a plan version, node, and event. The event body shows the material recorded for that step, including the model input and output, tool calls and results, and checkpoints where available. The host applies secret masking and audits access to each body.

Members with review read access can inspect details in that workspace. By default, the service retains details for seven days from the end of analysis. Set `retention.execution_details_days` globally or per workspace. An expired detail request returns HTTP 410. See the [configuration reference](/en/reference/config-fields/).

The event stream resumes from the last event sequence. The browser reconnects after a short interruption and uses the same cursor when routed to another service instance. A permission change closes the stream on its next authorization check. The browser clears the accessed details when the server returns a denial.

With the `review:steer` or `review:followUp` permission, you can send a message to an active primary review or specialist node. A steering message joins the session after the current batch of tools finishes. A follow-up starts once the current loop settles. The panel shows whether the message was accepted, added to the session, or discarded. Pending messages expire after 30 minutes or when authorization is revoked. If the node advances before submission, check the current target and submit again.

## Costs and data retention

**Background Budget & Purge** shows the workspace's current UTC day, formal review spend, background limit, settled usage, open reservations, and calls with unknown cost. The capacity line shows active model requests by purpose and formal requests waiting for a slot. The same view lists plugin datasets pending purge, datasets whose purge was verified, and the retention period after plugin uninstall. Viewing these figures requires configuration read access.

Use the effective configuration API to check the settings loaded at startup. Plugin and template lists show the contributions available to the service.

Members with `plugin-data:uninstall` can preview and uninstall approved standalone trigger instances for their workspace from **Plugins**. The preview lists the retention period for each private file dataset. On confirmation, the service issues a receipt with the scheduled purge times. Set `retention.plugin_uninstall_days` globally or per workspace.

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
confirmation. Confirmation must reach the service over TLS or a loopback
connection. A revoked invocation is removed from the queue or blocks further
use in the affected session.

## API and monitoring

Pass the Admin bearer token as `Authorization: Bearer …`. Pass the workspace ID as `X-AICR-Workspace`.

| Endpoint | What it returns |
| --- | --- |
| `GET /api/admin/runs` | Workspace review list with a pagination cursor |
| `GET /api/admin/runs/<id>/timeline` | Event headers after the optional `afterSeq` cursor |
| `GET /api/admin/runs/<id>/stream` | Server-sent events. Resume with `Last-Event-ID` or `afterSeq`. |
| `GET /api/admin/runs/<id>/content/<ref>` | Audited event body with caching disabled |
| `GET /api/admin/runs/<id>/inputs` | Permitted message types, targets, current session positions, and receipts |
| `GET /api/admin/runs/<id>/skills` | Manual skill versions for `nodeId`, `planVersion`, and `expectedLeaf`. |
| `POST /api/admin/runs/<id>/skill-invocations` | Submit selected skill versions and an operator confirmation. |
| `DELETE /api/admin/runs/<id>/skill-invocations/<operationId>` | Revoke the selected invocation with operator confirmation. |
| `POST /api/admin/runs/<id>/inputs` | Send `nodeId`, `planVersion`, `expectedLeaf`, `operationId`, `kind`, and `text`. HTTP 202 confirms acceptance. HTTP 409 indicates that the target changed. |
| `GET /api/admin/operations` | Workspace budget, model capacity, purge totals, current UTC day's comparison counts, and repository audit progress |
| `GET /api/admin/effective-config` | Effective settings for the workspace |
| `GET /metrics` | Process counters and duration histograms in Prometheus text format |

`/metrics` is a service monitoring endpoint. Its dimensions describe outcomes and omit workspace names, review IDs, source paths, and prompt contents. Configure an approved OTLP/HTTP receiver with `plugin_platform.telemetry.otlp_traces_endpoint` to receive trace events. The trace exporter queues bounded batches and records dropped traces if the receiver fails.
