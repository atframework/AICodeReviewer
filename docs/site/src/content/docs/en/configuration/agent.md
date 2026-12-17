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

## Default report replies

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
[Inspect diagnosis status](/en/start/dashboard/#v2-long-tasks).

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

## `agent.web_search` — agent web search control

Web search defaults to disabled. Enable it to let the embedded Agent send
public-source queries through Brave, Exa, Tavily, or a configured SearXNG server.
Providers are tried in order after applying `exclude`. The host sends each
request and holds the configured credentials.

```yaml
agent:
  web_search:
    enabled: true
    providers: ["tavily"]
    timeout_seconds: 30
    credentials: { tavily: AICR_SEARCH_TAVILY_KEY }
```

For the embedded agent, set `searxng.endpoint` to an HTTPS base URL or a
loopback HTTP URL, and enable JSON output on the server. A base path is
supported. The host sends requests to its `/search` API and rejects redirects.
Use `credentials.searxng_token` or both Basic credential fields when the
reverse proxy requires authentication. Selecting a new endpoint in a narrower
scope clears inherited SearXNG credentials. Enter that endpoint and its key in
YAML or in **Admin → Workspaces → View → Workspace web search overrides**.
File-owned workspace SearXNG overrides require database config format 4.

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
