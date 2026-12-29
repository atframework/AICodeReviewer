---
title: Agent and Sandbox
description: Configure the built-in Agent, its timeouts, context compaction, and sandbox.
---

For release deployments, select the built-in Agent and enable v2 orchestration.
Use persistent storage for the task and request records. See the
[Docker deployment guide](/en/deployment/docker/) when upgrading an existing service.

```yaml
llm:
  providers:
    - { id: openai, kind: openai_compatible, api_key_env: AICR_LLM_API_KEY }
  default_model_chain: default
  model_chain:
    default:
      - { provider: openai, model: gpt-4o, role: any }
agent:
  default: builtin
  # improvement_loop:
  #   model_chain: default
  #   knowledge_dir: /app/data/agent-improvement
  #   max_knowledge_mib: 256
  timeout_seconds: 1800
  auto_approve: true
  context_compaction:
    auto: true
    prune: true
  web_search:
    enabled: false
  sandbox: {} # unset kind = auto-detect with native fallback
review:
  routing:
    orchestration:
      enabled: true
      mode: execute
      stages:
        planner: { model_chain: default }
      execution_tiers:
        - { min_score: 0, model_chain: default }
```

## Repeat notifications and verification

After signature and repository checks, automatic Git pushes use the resolved commit and comparison base for deduplication. A branch and annotated tag for the same change keep separate receipts and share one review when workspace, source, authorization, view, configuration and output targets match. A fresh notification can retry a failed or cancelled run. Explicit re-reviews, pull requests and forks remain separate.

When a plan adds an evidence check in the same run, the verifier can reuse complete source excerpts it saw in the preceding plan. New or changed candidates, dependencies and files invalidate connected evidence. Changes to revision, tools, resource bindings or coverage gaps require fresh reads, as do worker takeover and insufficient evidence. Every candidate still needs a new decision. The `verification.evidence_reused` event records the plan version and range count.

## Review waits and verification

Searches of a pinned Git revision can share a pending page with the same authority and deadline. Each query matches independently. After a timeout, if a busy alternate pool would send the next attempt back to the same pool, a formal review yields its slot briefly and checks the alternate once more. Waiting consumes no send attempt. A specialist may return one complete fenced JSON object. Field and changed-file validation still apply. The verifier checks every candidate again after a new evidence pass.

## `agent.default` — execution mode

Set `agent.default: builtin`. The built-in Agent uses the embedded Pi SDK and
host-managed review tools. Both a context window and an output limit are required.
Adapter settings from earlier releases are documented in the
[Agent adapter reference](/en/integrations/agent-adapters/).

The built-in Agent accepts streaming chat endpoints for `openai_compatible`,
`ollama`, and `azure_openai`, plus Anthropic Messages, Google AI Studio, and
Vertex Gemini, Amazon Bedrock ConverseStream, and the chat protocols offered by catalogued
GitHub Copilot models. The host sends the authenticated request and forwards model responses
to the worker over stdio. Use `agent.sandbox.kind: native` for the verified local
path. Set `llm.model_catalog.overrides` if your local model lacks window metadata.

With database configuration enabled, open **Config → Agent → Pi package
catalog** to search the official catalog, browse pages and inspect package details.
The panel marks cached results when a source is unavailable. Choose Global,
Workspace defaults, or a specific workspace to save a desired version, an
automatic-update preference, and activation policy. A catalog addition starts
at the displayed exact version with automatic updates off. Resetting a database
override restores the same-scope YAML value or inheritance. Catalog packages
prepare in the background for the embedded Agent. The panel displays the
prepared version, last failure and next check or retry. Exact versions stay
pinned. Movable versions can check every 24 hours. By default, a failed
candidate gets at most two retries, after at least 24 and then 72 hours.
From the version-owning scope, an operator can retry an exhausted preparation
or roll back to the previous verified artifact on the same platform. A rollback
pauses automatic updates until the operator resumes them.
Built-in packages keep their release-pinned versions; version and auto-update
controls for them are read-only. Version and update policies apply to additional
packages. Additional packages load only in compatible isolated Docker or Podman workers.
Keep `data/pi-packages` persistent alongside the service's other data. Replicas
that resume machine API reviews need access to the same verified artifacts on
a compatible platform. A resumed review keeps the package versions from its
checkpoint and stops if a package is missing or has been disabled.

The embedded worker uses the bundled `pi-mcp-adapter` to reach the same AICR
review tools, with only the run's authorized tools visible. Enable
`agent.web_search` to add `pi-web-access` for public-source lookup. The pilot
supports Brave, Exa, Tavily, and self-hosted SearXNG in the configured order, after
excluding any provider in `exclude`. Credentials stay on the AICR host.
Arbitrary page fetch and hosted summaries are not available in this mode.
Use a host environment variable or a managed credential for each selected
keyed provider. SearXNG can use a bearer token, a Basic credential pair, or an
anonymous endpoint. See the workspace overrides below for applying different keys.

Set `agent.plugins.pi-subagents.enabled: true` globally or in a workspace to
offer one bounded evidence check in each eligible agent execution. The parent
can wait for the check or start it in the background and collect its result
later in the same execution. The child receives only the supplied evidence and
uses the same pinned model and budget. The host identifies child requests in
the same ledger and cancels pending checks when the parent exits.

The `aicr_delegate_evidence` tool accepts an optional `role`. Choose `evidence` for a counterexample (default), `contract` for caller compatibility, `state` for ordering and recovery, or `fix` for a proposed fix. The roles share one check per session. Collect background results without passing another role.

Set `agent.plugins.pi-lens.enabled: true` globally or in a workspace to offer
`aicr_read_structure` on explicitly enabled reviews of a fixed Git commit. It
reads a named symbol or the structure around a line in eligible changed files.
The worker gets a bounded source copy and caps each excerpt. It runs without
language-server installation, background indexing, or source edits. Use the
AICR context tools for other files and VCS providers.

Timeout, sandbox, compaction, and web-search settings merge from global policy to
workspace defaults, instance, and route analysis. The host checks the selected
workspace and tool permissions before starting the review.

[Configuration field reference](/en/reference/config-fields/).

## Report replies on the plugin platform

For v1.2 feedback, configure [Feishu or WeCom replies](/en/integrations/im-bots/) or [mentions on GitHub, Gitea or GitLab](/en/integrations/vcs-providers/). Only authorized members can contribute to quality metrics. Review low-confidence classifications in the [admin dashboard](/en/start/dashboard/).

## Legacy report replies

Reply to the original Feishu group or Telegram report with `误判` for one finding or `#2 误判` for the second finding. Any participant can reply. No command permission is required. This uses existing verified message events and persistent storage. A send-only webhook cannot receive replies.

Leave `review_feedback` unset. On a managed PR or MR, quote one finding line with its code and write `误判` on a separate line. On a managed issue, use the same syntax as in chat. The service must receive signed comment events. Ambiguous references are ignored. The optional policy below replaces this default.

## Feedback on PR summaries

In the admin dashboard, open **Triggers** and expand **PR review feedback** for a GitHub, Gitea, Forgejo or GitLab trigger. Removing a sender or author from the allowlist hides their statements on subsequent host queries. Stored records remain available if access is restored.

Set [`triggers[].review_feedback`](/en/reference/config-fields/) on a trigger with a webhook secret and one static `source_repo` workspace. Use persistent SQLite or PostgreSQL. Set `base_url` for every provider except GitHub. Quote all numeric IDs. An empty or omitted `allowed_user_ids` accepts all users. A nonempty list must include both the sender and the comment author.

Use the same repository and bot on the `update_existing` PR channel. Forgejo requires Gitea-compatible signatures and events. For GitLab, use the `gitlab_mr_review` channel, set the numeric project ID and subscribe to `Note Hook` for MR comments. Each review creates a new summary note. A line comment has its own code and keeps it when it falls back to a regular note. Only the summary counts as a review round. Include the short code even in discussions because the thread ID alone cannot identify a finding.

Managed issues published for a numbered PR or MR with the same trigger and bot have their own codes. Subscribe to issue comments and post `@aicr F-0123456789ABCDEF fixed` on that issue using the actual bot login and code. The server checks the project, issue ID, number and code to locate the original review. Updating or reopening an issue preserves older references. Closing an issue alone records no feedback.

In a GitHub or Gitea comment, quote one line from the original summary with its single short code at the end. Write `@aicr fixed` in a separate paragraph. The quote supplies only the code. A conflicting code in the new statement leaves the target unresolved.

With feedback enabled, a concrete finding marked `needs_confirmation` can ask for owner context in the managed PR or MR summary. Only reply if the finding is incorrect. Post a new comment such as `@aicr F-0123456789ABCDEF 误判` or send `aicr feedback F-0123456789ABCDEF false_positive` through an authorized IM binding. Use the actual login and code. Neither the model flag nor silence counts as a false positive.

Copy the reference from the open issues list into a new comment, for example `@aicr F-0123456789ABCDEF false_positive`. Use your bot's login. A later edit to the summary preserves the original mapping. A missing or ambiguous receipt leaves feedback unbound. The service stores normalized statements without comment text. It sends no reply. Model analysis is off by default. Omit the block to keep collection off. Embedded hosts can supply their own `feedback` binding to `createServerApp`.

### Compare two PR summaries

After database migration `045_review_issue_closures`, a trusted host with workspace access can call `options.compareReviewFindings?.(target, previousRef, currentRef)`. Choose one confirmed short reference from each of two managed summaries on the same PR, repository, channel and Git base. The comparison covers both reports and can identify moved lines or Git renames when the code and diagnostic still match. Repeated code and gaps in evidence are listed separately.

This comparison uses the existing signed feedback settings. It makes no model calls and leaves comments, feedback links and issue status unchanged. Missing snapshots, including older reports, return `undefined`.

In **Review quality**, select one reference from each version of the same PR. Review moved lines, renames and potential rewrites. Confirming, rejecting or undoing a pair leaves comments, feedback and issue state unchanged.

### Optional feedback classification

After migration `038_feedback_analysis`, configure the same `AICR_CONFIG_SECRETS_KEY` on each replica. Under the trigger's `review_feedback`, set `analysis.mode` to `shadow`, name an approved group in `analysis.model_chain`, and set a positive `analysis.daily_budget_usd` per workspace. Use a priced model with token limits. Choose `rules_only` to stop new calls.

Optionally set `analysis.global_daily_budget_usd` to cap feedback analysis across workspaces in the same storage namespace. The smallest explicit limit across enabled shadow triggers applies. Zero pauses analysis. With no shared limit, only workspace budgets apply.

For a new single-line comment such as `@aicr F-0123456789ABCDEF This is already guarded.`, the worker can send the sentence and a temporary target ID to that model after validating the reference and permissions. The queue encrypts the temporary input and removes it on settlement or expiry. Each message version allows one request. Explicit labels and IM feedback use rules. Classification never changes the original statement or posts a reply.

## Agent Improvement Loop

Enable `agent.improvement_loop` in the example to analyze finished v2 tasks.
Set `model_chain` to an existing group in `llm.model_chain` with model limits
and pricing metadata. Set `knowledge_dir` to a persistent directory.
If the configured path passes through a regular file, the task reports `library_path_invalid`.
The example's container path maps to the deployment's `data/db/agent-improvement`
when using `deploy.sh`. Keep the runtime owner's permissions on that directory.
Open `INDEX.md` in the newest numbered directory to review recurring issues and
their evidence. Each project keeps one complete export, with one Markdown file
per issue.
The Loop groups confirmed host response-size limits across stages in the same
project. A stream interruption with an unknown cause retains its original stage
and model.
For hosted reviews, the request ledger records pre-review diff summaries and
in-session compaction as `diff_summary` and `session_compaction`. The Loop
flags more than 64 completed primary and follow-up requests only when repeated reads need investigation. The review can continue past this reference. For an otherwise successful run, a historical interruption alone provides insufficient evidence if it has no recorded cause, terminal marker, HTTP error or linked retry.

Within one review, AICR can reuse nonempty results for the same path and line range at a full Git commit or an adapter-bound SVN or P4 revision. Each delivery still checks access and consumes the `review.fetch_extra` budget. In `diagnostic_evidence`, `cacheHits` counts successful cache deliveries and `repeatedCacheHits` counts the subset that served repeat requests. If all repeats hit the cache, they do not trigger a separate repeated-read finding. Missing fields on older records mean cache status is unknown.

For each diagnosis, the runtime looks up the current issue fingerprints in the
project's index and sends summaries of up to five matching entries to the model.
Each deployment namespace can register up to 128 project libraries. Set
`max_knowledge_mib` to a positive integer to change its total UTF-8 database JSON
limit, which defaults to 256 MiB. The runtime checks the active limit when admitting
a new library or writing to the database. At the size limit, updates that
fit the current size and withdrawals can still go through. Diagnosis that needs
more space reports `knowledge_capacity_reached`, and a maintenance request that
needs more space returns HTTP 409 with the same code. Read-only previews use no
quota. The size limit measures the database JSON.
With the improvement loop enabled, the runtime checks registered libraries in the
configured directory at startup and at most once per hour per process. It removes
older editions after validating the newest export and removes staging directories
idle for more than 24 hours. A failed validation preserves older files for
investigation.
An invalid directory or a damaged export ends the affected diagnosis with
`library_path_invalid` or `library_validation_failed`. A temporary storage error
can retry the export after the finding has been committed.

The host groups interruptions for the same phase and model by recorded cause. Unclassified events keep their original grouping. The diagnostic model cites evidence and suggests a possible cause. The host supplies the verification steps.

Check the diagnosis reason for a failed call (`model_unavailable`), an exhausted budget reported by the gateway (`model_budget_exceeded`), an invalid reply (`invalid_model_output`), or a timeout (`timeout`). Historical `model_or_output_unavailable` records cannot distinguish these causes. A failed diagnosis never resends a review.

## `agent.timeout_seconds` — hard per-run cap

```yaml
agent:
  timeout_seconds: 1800  # the default; lower it for small-PR environments
```

The limit applies to one Agent execution pass. A review can include additional passes
to fetch missing context. Set the timeout for the largest change expected in that workspace.

## `agent.review_progress_hints`

Built-in reviews enable this by default. After three turns of reads without new evidence, the host suggests reusing results or changing the query. Near the deadline, it uses elapsed time and request count to suggest prioritizing unresolved risks and reporting coverage gaps. Each hint appears at most once per pass. Timeouts, tool permissions and publication requirements stay in effect. Set the option to `false` to disable both hints.

Interrupted built-in requests record elapsed and remaining time, response header timing, first and last received data, and byte count. These counters exclude payloads. A 429 can include a retry delay in seconds. The Loop links retries only within the same execution, phase and model. It separates cache reads, writes, uncached input and output where reported. Catalog prices are estimates.

## `agent.auto_approve`

```yaml
agent:
  auto_approve: true
```

The host authorizes review tools using the effective workspace policy and the task’s scope.

## `agent.context_compaction` — runtime-side history compaction

The embedded Agent can summarize its conversation before reaching the model window.
The compaction trigger uses the lower of the configured window percentage and the token cap.
Set the model’s context window in `llm.model_catalog.overrides` if it is missing from the catalog.

| Field | Default | Description |
| --- | --- | --- |
| `auto` | `true` | Enable conversation compaction. |
| `threshold_percent` | `75` | Context-window percentage. |
| `trigger_tokens` | `262144` | Absolute trigger in tokens. |
| `prune` | `true` | Keep the first complete read in the current context. For identical read tools, arguments and text of at least 256 characters, send a short reminder on subsequent occurrences. Disable to keep full duplicates. |

## Pi context on the plugin platform

Set the shared defaults under `plugin_platform.defaults.context`. A workspace can override individual
fields under `plugin_platform.workspaces.<id>.context`. A review keeps its effective settings from admission through worker takeover.

| Field | Default | Description |
| --- | --- | --- |
| `model_window_tokens` | omitted | Uses resolved model capabilities and accepts a smaller explicit window. |
| `max_input_tokens` | Unset | An additional input cap specified by the provider. |
| `reserve.output_tokens` | `4096` | Tokens reserved for model output. |
| `reserve.tool_tokens` | `2048` | Tokens reserved for the next tool batch when planning the compaction target. |
| `reserve.safety_tokens` | `1024` | Allowance for token estimation error. |
| `compaction.auto` | `true` | Enable automatic Pi compaction. The hard input cap always applies. |
| `compaction.trigger_tokens` | `1048576` | Absolute trigger, bounded by the window percentage and hard input cap. |
| `compaction.threshold_percent` | `75` | Context window percentage used to compute the trigger. |
| `compaction.target_ratio` | `0.75` | Fraction of the effective trigger used to plan the summary size. |
| `compaction.max_summary_calls` | `16` | Maximum summary requests in one compaction. |

Summary requests count toward review model usage. The host saves completed tool results before summarizing and commits the new
checkpoint before sending again. Review details in Admin record compaction start, commit and rejection events.
With BillionContext enabled, a local check protects recent messages and complete tool batches before paying for a summary.
It checks parallel calls individually and uses the original session entries for recall.
The host passes the full summary to the kernel, including summaries longer than 20,000 characters.
It commits a checkpoint only when the rebuilt context fits the input window and uses fewer tokens.
An empty or invalid summary leaves the history intact. Automatic compaction waits for context growth before trying again.
Each execution generates a summary at most once for the same cut.

Pi is the default compaction backend. Set the global or workspace `engine.session_context_plugin` to `@aicr/plugin-context-billion-context` to validate candidates through an isolated ACP process. Enable it on a Node runtime that can deny network access, filesystem writes, and subprocess creation. The host stores each validated block with the session checkpoint. The model can use `search_context` to find earlier blocks, `decompress` to read one page, and `acp_status` to list recent blocks. Each read checks that the current branch and repository still allow access.

## Model fallback on the plugin platform

Declare candidate order in [shared model chains](/en/configuration/llm/). When tiered routing is off, an explicit `modelRef` must belong to the primary chain. When enabled, the configured classifier selects the tier. The same model can use different effort levels in different chains. Switching candidates recomputes the window and cost while retaining confirmed tool observations. The single-gateway compatibility path requires an explicit `--model-base-url`.

Each decision allows three sends by default, including the first request, retries and fallback. The smaller of the chain limit and `loop_guard.max_logical_decision_attempts` wins. Rate limits favor an independent pool. Exhausted quota pauses the entire subscription. A single-model failure still permits healthy alternatives in its pool.

If a request in the main review or a specialist review times out, the next eligible candidate takes priority. The timeout still counts as a send. The timeline distinguishes explicit rejections from calls with unconfirmed costs, including timeouts and disconnects. After a restart, the worker reuses a saved reply and its original call ID to avoid paying for another request.

### Specialist selection

`review_routing` combines pinned changed paths, diff evidence and model classification. Incomplete evidence sets a floor of medium. Simple tasks run required checks first. At every tier, the primary reviewer can request additional enabled formal roles as new evidence emerges. Temporary delegation has separate `engine.allow_delegation` and `delegation_complexity_tiers` controls.

Use `specialists.role_overrides` to set `extra_paths`, `mode` and `chain` by role. When enabled, `reliability` runs in parallel by default to check resource leaks, error handling, timeouts and unsafe retries. Six is the default soft cap. Required and high-risk roles may exceed it. The default concurrency cap of eight includes the primary reviewer. Shadow results stay in evaluation.

Incomplete required checks block publication. Open the Report tab in Admin replay for the failed nodes and reasons.
If an optional check fails, the report identifies the coverage gap. Only confirmed candidates appear in the findings.
The verifier counts missing reads of cited or root-cause lines separately from candidates that lacked confirmation after those reads.
If the verifier adds a cause to a unique candidate, it must read both locations. The report keeps the original candidate.
Feedback follows the original reviewer even in a primary-only review. Managed issues track each cause across revisions, so a second cause at the same location keeps the original issue history intact.
If a report has coverage gaps or the primary reviewer explicitly skips the review, earlier findings that were absent from that report stay open until a complete review can resolve them.
It checks distinct causes separately even when the location and title match. A blank reply without staged results or an authorized skip blocks the primary review or flags a gap in a parallel check. Recorded usage still counts toward the review even when a check fails. Shadow checks use the background budget.

The queue renews leases for review evaluations (90 seconds) and knowledge maintenance (300 seconds).
Each attempt can run for up to 630 seconds while it holds the lease. A new model call needs 300 seconds for the request
and 10 seconds to record the result. With less time left, the worker defers the call. It can reuse a verified reply
on the next attempt. A request with an uncertain charge still needs reconciliation before another send.

Evaluation and maintenance jobs that report `errors.model_cost_unconfirmed` go to the dead-letter queue.
This also applies to jobs previously queued for that reason. Check the original provider receipt and charge
before deciding whether to retry. A budget or capacity delay alone does not require manual intervention.
If a worker loses its lease during a send, a replacement must match the request saved for that maintenance
part. A changed wiki entry can trigger a binding conflict. Check the earlier charge before retrying.

Periodic knowledge audits track each source unit separately within a cycle. If the wiki changes while a
request is in flight, the next worker cannot start a new paid decision for that unit while the original
charge is uncertain. Check the original receipt before retrying. When resuming a partial write, the audit
preserves later edits and deletions.

If an administrator disables or changes the maintenance chain while a job is waiting, the worker checks the
current settings before sending. A malformed or truncated shadow routing reply is recorded as unavailable.
It contributes no prediction and does not trigger another attempt to process the same reply.

## Repository text search

`aicr.search_code` searches the pinned review revision. To accelerate Git searches,
set `plugin_platform.host.tgrep_executable` to an approved tgrep 1.2.7 binary.
`defaults.tgrep_enabled` can be overridden per workspace. Every index hit is
verified against the committed file. Follow `nextCursor` to continue in version
control, which can also find files omitted from a Git archive. Git without a
usable index, SVN, and P4 use the bounded version-control scan.

## Web search

Bind an approved SearXNG server to a workspace to make `web_search` available
during review. Enable JSON output on the server. Use HTTPS for an external
server or an explicit loopback address for a local server.

```yaml
plugin_platform:
  workspaces:
    payments:
      web_search:
        # Approved SearXNG base URL for this workspace.
        searxng_base_url: https://search.example.com
```

The host uses the pinned `pi-web-access` MCP server in retrieval-only mode and
passes a bounded search query to the configured provider. Search text is marked
as untrusted evidence and recorded with the corresponding tool call.
[pi-web-access v0.49.0 MCP documentation](https://github.com/nicobailon/pi-web-access/blob/v0.49.0/README.md#use-from-other-agents-mcp)

## Workspace MCP tools

Use `mcp_servers` for approved read-only workspace tools. When a session
expires, the host opens a new one and checks the original protocol and approved
catalog. If a request carrying the old session ID received a 404 and the checks
pass, the host retries the read once. The next review discovers any catalog
changes.

## Delegated checks

Set `engine.allow_delegation` to `true` in the platform defaults or a workspace to let
the main reviewer ask a child session to check a line it already read. The
configured `engine.max_delegations` limits distinct requests per review. The
child has a restricted view around the cited line and runs while the parent
waits, including when the review has one execution slot. Select the delegated
check in Admin to inspect its model and tool events.

## `agent.sandbox` — isolation backend

The sandbox isolates the agent from the host. It only mounts the **scoped
review directories**, keeps the source tree **read-only**, and enforces an
**allowlist** of commands/paths the agent may touch. If the agent needs more
context, it should read mounted files with read-only commands or call
`aicr.fetch_more_context` for a concrete path.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `kind` | enum | *(unset)* | Sandbox kind (see below). Unset auto-detects with native fallback. |
| `engine` | enum | *(unset)* | Container engine: `auto`, `docker`, or `podman`. |
| `image` | string | – | Optional explicit sandbox image. |

### `kind` values

| Kind | Status | When to use |
| --- | --- | --- |
| `native` | Available | Run the agent directly on the host (no container). Lowest isolation. |
| `docker` | Available | Run inside a Docker container. An explicit container kind is a trust statement: when preflight finds no engine, the run fails instead of silently downgrading to native. |
| `podman` | Available | Run inside a Podman container. Preferred with `deploy.sh` + `AICR_ENABLE_CONTAINER_SANDBOX` and a mounted Podman socket. |
| `docker_socket` | Available | Docker-compatible mode for workflows that specifically expect the Docker CLI over a mounted socket. |
| `k8s_pod` | Reserved | Not yet implemented. |
| `firecracker` | Reserved | Not yet implemented. |

### `engine` values

`auto` (default) detects an available engine; `docker` and `podman` force a
specific one. For `deploy.sh` with a mounted Podman socket, prefer
`kind: podman` and `engine: podman`. Docker-compatible mode remains available
when a workflow specifically expects the Docker CLI.

```yaml
agent:
  sandbox:
    kind: podman
    engine: podman
```

`sandbox` and `agent.default` also work at the `workspaces.defaults` and
`workspaces.instances.<id>` layers: each run resolves the merged
global - defaults - instance selection, so a workspace can run a different
agent CLI or its own sandbox image (see the override table on the
[Configuration Overview](/en/configuration/overview/) page).
