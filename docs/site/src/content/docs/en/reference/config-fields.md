---
title: Configuration field reference
description: Plugin-platform configuration fields organized by namespace and audited against the runtime Zod schema.
---

This page is the field reference for the plugin-platform `config.yaml` schema.
The source of truth is `pluginPlatformConfigSchema` in
`packages/runtime/src/config/platform-config.ts`. Every leaf field and enum is
audited automatically during `pnpm docs:check`; when prose and schema disagree,
**the schema wins**.

Global settings live under `plugin_platform.defaults`, and workspace overrides
live under `plugin_platform.workspaces.<id>`. Optional fields without a default
are marked *—*.

## Enum reference

| Concept | Enum values |
| --- | --- |
| In-process plugin trust | `builtin`, `admin_reviewed` |
| Default language | `zh-CN`, `en` |
| Knowledge fusion strategy | `weighted_rrf`, `primary_only`, `fallback` |
| Channel no-problem policy | `summary_only`, `comment`, `skip` |
| Diagram mode | `auto`, `off`, `ascii`, `mermaid` |
| Diagram labels | `symbols`, `masked` |
| Feishu image upload scope | `im:resource:upload`, `im:resource` |

## `plugin_platform`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.schema_version` | literal | `"1.0.0"` | Configuration schema version (`1.0.0`) |
| `plugin_platform.model_slots` | int ≥ 1 | `256` | Maximum model requests running across all workspaces and replicas sharing the deployment database. |
| `plugin_platform.review_workers` | integer 1..256 | `4` | Maximum concurrently running review jobs per service process. Model requests still acquire deployment and workspace slots. |
| `plugin_platform.storage.backend` | string | `sqlite` | Transaction store for the whole service. Set `postgres` to use a PostgreSQL database shared by the service instances. |
| `plugin_platform.storage.connection_env` | string | — | Name of the environment variable containing the connection string. Required for `postgres`. |
| `plugin_platform.telemetry.otlp_traces_endpoint` | URL | unset | Deployment-approved OTLP/HTTP JSON trace destination. Use HTTPS or loopback HTTP. A URL with no path uses `/v1/traces`. |
| `plugin_platform.telemetry.token_env` | string | unset | Optional environment variable containing the collector bearer token |
| `plugin_platform.admin.session_ttl_seconds` | int 60..2592000 | `28800` | Admin session lifetime in seconds. The `AICR_ADMIN_SESSION_TTL_SECONDS` fallback applies only if the entire `plugin_platform.admin` section is absent. |
| `plugin_platform.host.lockfile` | string | `"./plugins.lock.json"` | Path to the deployment plugin lockfile |
| `plugin_platform.host.artifact_dir` | string | `"./plugin-artifacts"` | Read-only directory of unpacked plugins, stored in subdirectories named by the hex part of the approved digest. |
| `plugin_platform.host.excluded_push_branches` | string array | empty | Exact branch names excluded from automatic push reviews across all workspaces. Restart to apply. |
| `plugin_platform.host.issue_diagnosis.enabled` | boolean | off | Restart to analyze existing and new issue cards per workspace using the feedback classification chain. Calls may incur costs. |
| `plugin_platform.host.issue_diagnosis.daily_cost_micros` | int ≥ 0 | unlimited | Separate daily allowance in millionths of a US dollar per workspace and UTC day. Zero defers model calls. |
| `plugin_platform.host.issue_diagnosis.auto_repair` | string array | empty | Opt in to `model_receipts`, `delivery_receipts` or `queue_receipts` with diagnosis enabled. Verify saved receipts locally without retrying a job or sending a message. Restart to apply. |
| `plugin_platform.host.tgrep_executable` | path | unset | Approved tgrep 1.2.7 binary. Relative paths are resolved from the platform configuration directory. |
| `plugin_platform.host.local_review_operators` | map of account to settings | empty | Local accounts that can confirm manual skill invocations in approved workspaces. |
| `plugin_platform.host.local_review_operators.<id>.password_hash_env` | string | required | Environment variable holding the operator's scrypt password hash. |
| `plugin_platform.host.local_review_operators.<id>.workspaces` | string[] | required | Workspaces in which the operator can confirm or revoke an invocation. |
| `plugin_platform.host.model_bindings` | map of name to settings | omitted | When present, model requests use registered bindings approved for the workspace. |
| `plugin_platform.host.model_bindings.<id>.provider` | enum | required | Use `openai_compatible`, `ollama`, `azure_openai`, `anthropic`, `google_ai_studio`, `vertex_ai`, `bedrock`, or `copilot`. |
| `plugin_platform.host.model_bindings.<id>.endpoint` | URL | required | API base address. Supports HTTPS and loopback HTTP. |
| `plugin_platform.host.model_bindings.<id>.model` | string | required | Model ID sent to the gateway. |
| `plugin_platform.host.model_bindings.<id>.api_key_env` | string | omitted | Environment variable for the credential. Required for Anthropic. |
| `plugin_platform.host.model_bindings.<id>.api_version` | string | omitted | Optional provider API version query or header parameter (for example Azure OpenAI `2024-06-01`). |
| `plugin_platform.host.model_bindings.<id>.vertex_project` | string | omitted | Optional Google Cloud project ID for `vertex_ai` bindings. |
| `plugin_platform.host.model_bindings.<id>.vertex_location` | string | omitted | Optional Google Cloud region for `vertex_ai` bindings (defaults to `us-central1`). |
| `plugin_platform.host.model_bindings.<id>.aws_region` | string | omitted | Optional AWS region for `bedrock` bindings (defaults to `us-east-1`). |
| `plugin_platform.host.model_bindings.<id>.workspaces` | string[] | required | Workspaces that can use the binding. |
| `plugin_platform.host.model_bindings.<id>.input_per_mtok_micros` | int ≥ 0 | required | USD micros per million ordinary input tokens. |
| `plugin_platform.host.model_bindings.<id>.output_per_mtok_micros` | int ≥ 0 | required | USD micros per million output tokens. |
| `plugin_platform.host.model_bindings.<id>.cache_read_per_mtok_micros` | int ≥ 0 | ordinary input rate | USD micros per million cached input tokens read. |
| `plugin_platform.host.model_bindings.<id>.cache_write_per_mtok_micros` | int ≥ 0 | ordinary input rate | Anthropic and Bedrock only. USD micros per million input tokens written to cache. |
| `plugin_platform.host.allow_in_process_trust` | enum[] | `["builtin", "admin_reviewed"]` | Trust tiers permitted in the host process. Configured external packages must have an administrator-approved `in_process` lock entry. |
| `plugin_platform.host.default_isolated_executor` | string | `"wire-v1-subprocess"` | Default out-of-process executor protocol for isolated plugins |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.plugin_id` | string | — | Plugin identifier from the deployment lockfile. The instance must be authorized for the workspace. |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.version` | string | — | Exact version from the deployment lockfile. |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.config.<field>` | varies | `{}` for the config object | Instance parameter validated against the plugin's declared JSON Schema. |

## `defaults`

Global defaults inherited by every workspace unless overridden under
`plugin_platform.workspaces.<id>`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.defaults.language` | enum | `"zh-CN"` | Default review and UI locale (`zh-CN` or `en`) |
| `plugin_platform.defaults.tgrep_enabled` | boolean | `true` | Allow Git reviews to query a pinned index when the deployment configures tgrep. |
| `plugin_platform.defaults.model_chain.primary` | binding or chain | omitted | Primary chain when tiered routing is off. |
| `plugin_platform.defaults.model_chain.fallbacks[]` | candidate | `[]` | Ordered fallback model provider binding IDs |
| `plugin_platform.defaults.model_chain.rate_limit_pools`, `plugin_platform.defaults.model_chain.rate_limit_pools.<id>` | string map | `{}` | Rate-limit pool for each model binding. Bindings on one gateway share cooldown by default. Workspaces cannot rename a configured shared pool. |
| `plugin_platform.defaults.model_chain.retry.max_attempts` | int 1..10 | `3` | Maximum attempts per model call managed by the host retry scheduler |
| `plugin_platform.defaults.model_chain.retry.pi_native_retry_enabled` | literal | `false` | Fixed to `false` so Pi does not run a second overlapping retry loop |
| `plugin_platform.defaults.engine.plugin_id` | string | `"@aicr/plugin-engine-pi"` | Active review agent engine plugin ID |
| `plugin_platform.defaults.engine.session_context_plugin`, `plugin_platform.workspaces.<id>.engine.session_context_plugin` | string | `"@aicr/plugin-engine-pi"` | Use Pi compaction by default. Select `@aicr/plugin-context-billion-context` to validate candidates through the isolated ACP process. |
| `plugin_platform.defaults.engine.delegate` | literal | `false` | Keeps delegation inside the host when the context plugin compacts a session |
| `plugin_platform.defaults.engine.allow_delegation`, `plugin_platform.workspaces.<id>.engine.allow_delegation` | boolean | `false` | Lets the main reviewer delegate checks on an already-read line to a controlled child session |
| `plugin_platform.defaults.engine.max_delegations`, `plugin_platform.workspaces.<id>.engine.max_delegations` | integer 0..128 | `24` | Maximum distinct delegated checks per review |
| `plugin_platform.defaults.context.model_window_tokens`, `plugin_platform.workspaces.<id>.context.model_window_tokens` | int ≥ 1 | omitted | Uses each candidate’s capabilities. An explicit value can narrow the window. |
| `plugin_platform.defaults.context.max_input_tokens`, `plugin_platform.workspaces.<id>.context.max_input_tokens` | int ≥ 1 | unset | Additional input cap declared by the provider. |
| `plugin_platform.defaults.context.reserve.output_tokens`, `plugin_platform.workspaces.<id>.context.reserve.output_tokens` | int ≥ 1 | `4096` | Reserve for compaction planning. The actual generation limit is computed per send. |
| `plugin_platform.defaults.context.reserve.tool_tokens`, `plugin_platform.workspaces.<id>.context.reserve.tool_tokens` | int ≥ 0 | `2048` | Tool-result allowance used when planning the compaction target. |
| `plugin_platform.defaults.context.reserve.safety_tokens`, `plugin_platform.workspaces.<id>.context.reserve.safety_tokens` | int ≥ 0 | `1024` | Input allowance reserved for token estimation error. |
| `plugin_platform.defaults.context.compaction.auto`, `plugin_platform.workspaces.<id>.context.compaction.auto` | boolean | `true` | Enables automatic Pi compaction. |
| `plugin_platform.defaults.context.compaction.trigger_tokens`, `plugin_platform.workspaces.<id>.context.compaction.trigger_tokens` | int ≥ 1 | `1048576` | Absolute automatic compaction trigger, capped by the model window and hard input limit. |
| `plugin_platform.defaults.context.compaction.threshold_percent`, `plugin_platform.workspaces.<id>.context.compaction.threshold_percent` | number (0–100] | `75` | Model window percentage used to compute the trigger. |
| `plugin_platform.defaults.context.compaction.target_ratio`, `plugin_platform.workspaces.<id>.context.compaction.target_ratio` | number (0–1] | `0.75` | Fraction of the effective trigger used to plan summary size. |
| `plugin_platform.defaults.context.compaction.max_summary_calls`, `plugin_platform.workspaces.<id>.context.compaction.max_summary_calls` | int ≥ 1 | `16` | Maximum summary requests in one compaction. |
| `plugin_platform.defaults.loop_guard.max_node_turns` | int ≥ 1 | `512` | Regular model turn limit per review node |
| `plugin_platform.defaults.specialists.enabled_roles` | string[] | `[]` | Approved single-request and multi-turn roles. An empty list runs the primary review alone. |
| `plugin_platform.defaults.specialists.max_parallel` | int ≥ 1 | `8` | Maximum concurrent tasks in one review, including the primary reviewer. |
| `plugin_platform.defaults.specialists.chain_models`, `plugin_platform.defaults.specialists.chain_models.<id>` | string map | `{}` | Bind each named specialist chain to a model. Unmapped chains use the primary review model. A workspace can override individual keys. |
| `plugin_platform.defaults.loop_guard.max_model_requests` | int ≥ 1 | `2048` | Regular model request limit for the entire review |
| `plugin_platform.defaults.loop_guard.max_tool_intents` | int ≥ 1 | `8192` | Regular tool intent limit for the entire review |
| `plugin_platform.defaults.loop_guard.max_replans` | int ≥ 0 | `24` | Regular replan limit for the review. On resume, schedule known checks individually before shared verification. |
| `plugin_platform.defaults.loop_guard.total_timeout_ms` | int ≥ 1 | `28800000` | Maximum elapsed time from acceptance, including time in the queue |
| `plugin_platform.defaults.loop_guard.stall_warn_turns` | int ≥ 1 | `3` | Consecutive stalled turns before the loop policy warns |
| `plugin_platform.defaults.loop_guard.stall_stop_turns` | int ≥ 1 | `5` | Consecutive stalled turns before the loop policy stops exploration |
| `plugin_platform.defaults.loop_guard.max_logical_decision_attempts` | int ≥ 1 | `3` | Maximum attempts allowed by the policy for one model decision |
| `plugin_platform.defaults.loop_guard.redundancy_reserve_ratio` | number 0..1 | `0.2` | Extra rounded-up quota reserve for loop protection (`ceil(20%)`) |
| `plugin_platform.defaults.skills.routing_enabled` | boolean | `true` | Enables automatic skill selection during formal reviews |
| `plugin_platform.defaults.skills.force_skills`, `plugin_platform.workspaces.<id>.skills.force_skills` | string[] | `[]` | Required skill IDs or unambiguous names. Each must allow automatic loading and pass tool and dependency checks. A workspace may replace the list. |
| `plugin_platform.defaults.skills.model_routing_ratio` | number 0..1 | `0.75` | Share of formal reviews using model-based skill routing |
| `plugin_platform.defaults.skills.routing_chain`, `plugin_platform.workspaces.<id>.skills.routing_chain` | string | unset | Approved model binding for selecting skills from eligible descriptions and current workspace summaries. With no binding or usable summary, the reviewer selects from author descriptions. |
| `plugin_platform.defaults.skills.audit_chain`, `plugin_platform.workspaces.<id>.skills.audit_chain` | string | unset | Approved independent model for auditing skill omissions. It derives checks from pinned source before comparing automatically callable skill descriptions. |
| `plugin_platform.defaults.skills.shadow_selection_ratio` | number 0..1 | `0.2` | Share of runs executing shadow skill selection comparison |
| `plugin_platform.defaults.skills.full_paired_eval_ratio` | number 0..1 | `0.05` | Share of runs executing full paired skill evaluation |
| `plugin_platform.defaults.skills.consistent_spot_check_ratio` | number 0..1 | `0.1` | Share of consistent selections spot-checked for shared omissions |
| `plugin_platform.defaults.skills.progressive_disclosure` | boolean | `true` | Exposes author description and approved summary before loading full skill text |
| `plugin_platform.defaults.skills.summary_generation.enabled`, `plugin_platform.workspaces.<id>.skills.summary_generation.enabled` | boolean | `true` | Allows a configured summary model to process the workspace's trusted skill publication |
| `plugin_platform.defaults.skills.summary_generation.workspace_isolated`, `plugin_platform.workspaces.<id>.skills.summary_generation.workspace_isolated` | literal | `true` | Stores generated summaries in the workspace's protected storage scope |
| `plugin_platform.defaults.skills.summary_generation.model_chain`, `plugin_platform.workspaces.<id>.skills.summary_generation.model_chain` | string | unset | Approved model binding for background skill summary generation |
| `plugin_platform.defaults.skills.summary_generation.trusted_ref`, `plugin_platform.workspaces.<id>.skills.summary_generation.trusted_ref` | string | Git integration branch, latest submitted P4 change or SVN HEAD | An explicit trusted revision overrides the default. The worker confirms the publication before updating summaries and skips stale snapshots. |
| `plugin_platform.defaults.skills.optimization.mode` | literal | `"suggestion_and_draft_only"` | Skill self-improvement outputs suggestions and new drafts only |
| `plugin_platform.defaults.skills.optimization.analyze` | boolean | `true` | Groups verified skill improvement evidence from existing audits. Workspaces may override the value |
| `plugin_platform.defaults.skills.optimization.propose` | boolean | `false` | Allows review and export of changes suggested for an existing skill. Workspaces may override the value |
| `plugin_platform.defaults.skills.optimization.draft_missing` | boolean | `false` | Allows a private skill draft when two distinct patches show the same gap in the approved skill inventory. Workspaces may override the value |
| `plugin_platform.defaults.skills.optimization.model_chain` | string | unset | Approved model chain for skill suggestions and drafts. Required when either feature is enabled |
| `plugin_platform.defaults.skills.optimization.allow_auto_apply` | literal | `false` | Fixed to `false`; the platform never auto-applies skill edits |
| `plugin_platform.defaults.skills.optimization.allow_auto_commit` | literal | `false` | Fixed to `false`; the platform never commits skill edits or opens PRs |
| `plugin_platform.defaults.skills.optimization.allow_auto_rollout` | literal | `false` | Fixed to `false`; the platform never auto-rolls out skill changes |
| `plugin_platform.defaults.knowledge.budget_mode`, `plugin_platform.workspaces.<id>.knowledge.budget_mode` | `unlimited` or `shared` | `unlimited` | Knowledge audits, maintenance and knowledge comparisons use a separate ledger without a spending cap. Choose `shared` to use the background allowance. Both modes respect concurrency and provider limits. If the account changes before dispatch, the job defers. Sent requests settle on the original ledger. |
| `plugin_platform.defaults.knowledge.primary_kb` | string | `"@aicr/plugin-knowledge-llm-wiki"` | Default primary knowledge base plugin ID |
| `plugin_platform.defaults.knowledge.enabled_kbs` | string[] | `["@aicr/plugin-knowledge-llm-wiki"]` | Enabled knowledge base plugins for parallel retrieval and fusion |
| `plugin_platform.defaults.knowledge.evaluation.shadow_kbs`, `plugin_platform.workspaces.<id>.knowledge.evaluation.shadow_kbs` | string[] | `[]` | Enabled knowledge bindings eligible for single-backend shadow retrieval. An empty list disables these comparisons. |
| `plugin_platform.defaults.knowledge.evaluation.retrieval_shadow_percent`, `plugin_platform.workspaces.<id>.knowledge.evaluation.retrieval_shadow_percent` | number 0..100 | `20` | Percentage of eligible reviews sampled for shadow retrieval. Accepts up to two decimal places. |
| `plugin_platform.defaults.knowledge.evaluation.review_shadow_percent`, `plugin_platform.workspaces.<id>.knowledge.evaluation.review_shadow_percent` | number 0..100 | `5` | Independent sample percentage for complete paired reviews. Accepts up to two decimal places. Requires an approved alternate backend or fusion member removal. Set to 0 to stop scheduling paired reviews. |
| `plugin_platform.defaults.knowledge.evaluation.agreement_audit_percent`, `plugin_platform.workspaces.<id>.knowledge.evaluation.agreement_audit_percent` | number 0..100 | `10` | Samples comparable retrieval arms with identical text results, including paired empty results. The source audit uses the pinned Base. |
| `plugin_platform.defaults.knowledge.evaluation.update_gain_percent`, `plugin_platform.workspaces.<id>.knowledge.evaluation.update_gain_percent` | number 0..100 | `10` | Percentage of eligible later reviews sampled for an independent comparison. The current runtime compares retrieval and complete reviews with and without one new Wiki entry on Git. Set to 0 to stop tracking and sampling in the workspace. |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain`, `plugin_platform.workspaces.<id>.knowledge.evaluation.audit_chain` | string | omitted | Approved independent model binding for checking pinned source. |
| `plugin_platform.defaults.knowledge.evaluation.compare_member_removal`, `plugin_platform.workspaces.<id>.knowledge.evaluation.compare_member_removal` | boolean | `false` | On the retrieval sample, rerun the pinned query once with each member removed from the active fusion plan. |
| `plugin_platform.defaults.knowledge.fusion.strategy`, `plugin_platform.workspaces.<id>.knowledge.fusion.strategy` | enum | `"weighted_rrf"` | `primary_only` queries LLM Wiki, `fallback` tries remaining enabled backends after an empty or failed Wiki query, and `weighted_rrf` combines available pinned results. |
| `plugin_platform.defaults.knowledge.fusion.auto_optimize_authorized`, `plugin_platform.workspaces.<id>.knowledge.fusion.auto_optimize_authorized` | boolean | `true` | Authorizes automated canary, promotion, and rollback of retrieval and fusion policies |
| `plugin_platform.defaults.knowledge.fusion.max_tokens`, `plugin_platform.workspaces.<id>.knowledge.fusion.max_tokens` | integer | — | Optional token limit for packed knowledge evidence. By default only known input and context budgets apply. |
| `plugin_platform.defaults.knowledge.optimization.enabled`, `plugin_platform.workspaces.<id>.knowledge.optimization.enabled` | boolean | `true` | Allows eligible reviews to use a validated retrieval strategy. |
| `plugin_platform.defaults.knowledge.optimization.canary_percent`, `plugin_platform.workspaces.<id>.knowledge.optimization.canary_percent` | number | `10` | Maximum percentage of eligible reviews that can use a candidate. Set to `0` to stop assigning reviews to new candidates. |
| `plugin_platform.defaults.knowledge.optimization.targets`, `plugin_platform.workspaces.<id>.knowledge.optimization.targets` | list | `[ranking, fusion]` | Strategy areas that can be adjusted when an eligible candidate is prepared. |
| `plugin_platform.defaults.knowledge.evaluation.scorers[].instance_id`, `plugin_platform.workspaces.<id>.knowledge.evaluation.scorers[].instance_id` | string | — | Approved plugin instance for knowledge scoring. The default list is empty. A workspace list replaces the default list. |
| `plugin_platform.defaults.knowledge.evaluation.scorers[].contribution_id`, `plugin_platform.workspaces.<id>.knowledge.evaluation.scorers[].contribution_id` | string | — | Scoring contribution declared by the selected plugin instance. |
| `plugin_platform.defaults.knowledge.unmerged_isolation.enabled`, `plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.enabled` | boolean | `true` | Stores knowledge from unmerged changes separately. Turning this off stops recording new temporary knowledge. |
| `plugin_platform.defaults.knowledge.unmerged_isolation.reverify_on_merge` | boolean | `true` | Re-verifies unmerged knowledge against final code after merge |
| `plugin_platform.defaults.knowledge.unmerged_isolation.same_repo_pr_reuse`, `plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.same_repo_pr_reuse` | boolean | `true` | Allows a repeat review of a same-repository Git PR to reuse unexpired temporary knowledge for the same pinned revisions and authenticated identity. |
| `plugin_platform.defaults.knowledge.unmerged_isolation.ttl_days`, `plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.ttl_days` | integer 0..30 | `7` | Days to keep temporary knowledge from when the version was first recorded. Access expires at the deadline and cleanup uses the original record even if the workspace configuration was removed. |
| `plugin_platform.defaults.knowledge.periodic_audit.enabled` | boolean | `true` | Enables scheduled partitioned knowledge audits |
| `plugin_platform.defaults.knowledge.periodic_audit.run_free_checks_on_zero_budget` | boolean | `true` | Continues zero-cost structural checks when paid background budget is zero |
| `plugin_platform.defaults.knowledge.periodic_audit.interval_minutes`, `plugin_platform.workspaces.<id>.knowledge.periodic_audit.interval_minutes` | integer | `15` | Minimum delay between audit turns for the same repository |
| `plugin_platform.defaults.knowledge.periodic_audit.cycle_days`, `plugin_platform.workspaces.<id>.knowledge.periodic_audit.cycle_days` | integer | `30` | Minimum interval between the start of consecutive audit cycles |
| `plugin_platform.defaults.knowledge.periodic_audit.units_per_tick`, `plugin_platform.workspaces.<id>.knowledge.periodic_audit.units_per_tick` | integer | `64` | Maximum source files or file slices inspected in one audit turn |
| `plugin_platform.defaults.knowledge.periodic_audit.max_file_read_bytes`, `plugin_platform.workspaces.<id>.knowledge.periodic_audit.max_file_read_bytes` | integer | omitted | Optional file size limit in bytes. Larger files appear as coverage gaps. |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain`, `plugin_platform.workspaces.<id>.knowledge.periodic_audit.extractor_chain` | string | unset | Approved model binding that extracts checks from fixed source before retrieving existing knowledge. Enable `knowledge.maintenance_chain` to adjudicate proposed additions and changes. |
| `plugin_platform.defaults.background_budget.model_cost_ratio` | number 0..1 | `0.3` | Background task model budget cap relative to formal review spend |
| `plugin_platform.defaults.background_budget.concurrency_ratio` | number 0..1 | `0.25` | Share of the effective workspace model slots available to background calls. Zero pauses background model calls. |
| `plugin_platform.defaults.background_budget.model_slots`, `plugin_platform.workspaces.<id>.background_budget.model_slots` | int ≥ 1 | `64` | Maximum combined formal and background model requests for the workspace. The deployment cap also applies. |
| `plugin_platform.defaults.background_budget.zero_review_extra_allowance_micros` | int ≥ 0 | `0` | Extra background allowance in micro-USD when formal review spend is zero |
| `plugin_platform.defaults.background_budget.daily_cost_micros`, `plugin_platform.workspaces.<id>.background_budget.daily_cost_micros` | int ≥ 0 | unset | Optional UTC daily ceiling in micro-USD on the shared ledger. Zero pauses paid calls on this ledger. |
| `plugin_platform.defaults.retention.compact_finished` | boolean | `false` | Irreversibly remove replay payloads and resume checkpoints from existing and future finished reviews |
| `plugin_platform.defaults.retention.execution_details_days` | int 0..365 | `7` | Retention window in days for execution timelines measured from analysis end |
| `plugin_platform.defaults.retention.plugin_uninstall_days` | int 0..30 | `7` | Days before unattended purge of uninstalled plugin datasets. Set to 0 to block access and start cleanup immediately. Workspaces may override the default |

## Model chains, routing and feedback

Define shared chains in `defaults.model_chains`. A workspace can replace a named chain while inheriting the others. A slot accepts a chain name, a single binding, an ordered array, or an object with `primary` and `fallbacks`. A binding alias is shorthand for a candidate. Inline candidates use the same fields in every slot.

<details>
<summary>Look up full field paths, types and defaults by configuration slot</summary>

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `plugin_platform.admin.public_base_url` | URL | omitted | Public admin origin for authenticated report links. |
| `plugin_platform.host.model_bindings.<id>.supported_reasoning_efforts` | string[] | omitted | List only values supported by this model and protocol. An empty list hides the selector. |
| `plugin_platform.host.model_bindings.<id>.max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.host.model_bindings.<id>.context_window_tokens` | int ≥ 1 | omitted | Combined input and output window of the binding. |
| `plugin_platform.host.model_bindings.<id>.max_input_tokens` | int ≥ 1 | omitted | Optional independent input limit. |
| `plugin_platform.host.model_bindings.<id>.catalog_provider` | string | omitted | Restrict the offline catalog to this provider ID. The endpoint and model must also match. |
| `plugin_platform.host.model_bindings.<id>.supports_json_object` | boolean | omitted | Enable only for gateways with JSON object mode. Evidence checks still apply. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.provider` | string | omitted | Protocol of the verified cache record. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.model` | string | omitted | Wire model ID. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.endpoint` | URL | omitted | Endpoint that supplied this record. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.api_key_env` | string | omitted | Credential environment reference matching the binding. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.api_version` | string | omitted | API version of this binding. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.vertex_project` | string | omitted | Vertex project for the imported snapshot |
| `plugin_platform.host.model_bindings.<id>.capability_cache.vertex_location` | string | omitted | Vertex location for the imported snapshot |
| `plugin_platform.host.model_bindings.<id>.capability_cache.aws_region` | string | omitted | AWS region for the imported snapshot |
| `plugin_platform.host.model_bindings.<id>.capability_cache.version` | string | omitted | Version of the imported capability snapshot. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.fetched_at` | integer | omitted | Fetch timestamp in Unix milliseconds. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.expires_at` | integer | omitted | Expiration in Unix milliseconds, later than the fetch time. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.context_window_tokens` | int ≥ 1 | omitted | Shared input and output window. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.max_input_tokens` | int ≥ 1 | omitted | Verified input capacity. |
| `plugin_platform.host.model_bindings.<id>.capability_cache.max_output_tokens` | int ≥ 1 | omitted | Verified output capacity. |
| `plugin_platform.host.model_bindings.<id>.supports_tools` | boolean | omitted | Whether the endpoint supports tool definitions and results. |
| `plugin_platform.defaults.model_chains.<id>[].binding`, `plugin_platform.defaults.model_chains.<id>.primary.binding`, `plugin_platform.defaults.model_chains.<id>.fallbacks[].binding`, `plugin_platform.workspaces.<id>.model_chains.<id>[].binding`, `plugin_platform.workspaces.<id>.model_chains.<id>.primary.binding`, `plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.model_chains.<id>[].reasoning_effort`, `plugin_platform.defaults.model_chains.<id>.primary.reasoning_effort`, `plugin_platform.defaults.model_chains.<id>.fallbacks[].reasoning_effort`, `plugin_platform.workspaces.<id>.model_chains.<id>[].reasoning_effort`, `plugin_platform.workspaces.<id>.model_chains.<id>.primary.reasoning_effort`, `plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.model_chains.<id>[].max_output_tokens`, `plugin_platform.defaults.model_chains.<id>.primary.max_output_tokens`, `plugin_platform.defaults.model_chains.<id>.fallbacks[].max_output_tokens`, `plugin_platform.workspaces.<id>.model_chains.<id>[].max_output_tokens`, `plugin_platform.workspaces.<id>.model_chains.<id>.primary.max_output_tokens`, `plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.model_chains.<id>.retry.max_attempts`, `plugin_platform.workspaces.<id>.model_chains.<id>.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.max_parallel` | int ≥ 1 | omitted | Concurrent calls across workspaces and replicas sharing this pool. |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.purpose` | string | omitted | Priority purpose. All three selectors must match. |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.role` | string | omitted | Priority role. |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.complexity` | string | omitted | Priority complexity tier. |
| `plugin_platform.defaults.review_routing.enabled`, `plugin_platform.workspaces.<id>.review_routing.enabled` | boolean | `false` | Enable routing. Requires a classifier and all three tier mappings. |
| `plugin_platform.defaults.review_routing.chain[].binding`, `plugin_platform.defaults.review_routing.chain.primary.binding`, `plugin_platform.defaults.review_routing.chain.fallbacks[].binding`, `plugin_platform.workspaces.<id>.review_routing.chain[].binding`, `plugin_platform.workspaces.<id>.review_routing.chain.primary.binding`, `plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.review_routing.chain[].reasoning_effort`, `plugin_platform.defaults.review_routing.chain.primary.reasoning_effort`, `plugin_platform.defaults.review_routing.chain.fallbacks[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.chain[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.chain.primary.reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.review_routing.chain[].max_output_tokens`, `plugin_platform.defaults.review_routing.chain.primary.max_output_tokens`, `plugin_platform.defaults.review_routing.chain.fallbacks[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.chain[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.chain.primary.max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.review_routing.chain.retry.max_attempts`, `plugin_platform.workspaces.<id>.review_routing.chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].binding`, `plugin_platform.defaults.review_routing.tier_chains.<id>.primary.binding`, `plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].binding`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].binding`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.binding`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].reasoning_effort`, `plugin_platform.defaults.review_routing.tier_chains.<id>.primary.reasoning_effort`, `plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].max_output_tokens`, `plugin_platform.defaults.review_routing.tier_chains.<id>.primary.max_output_tokens`, `plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.review_routing.tier_chains.<id>.retry.max_attempts`, `plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.review_routing.fallback_tier`, `plugin_platform.workspaces.<id>.review_routing.fallback_tier` | string | `medium` | Minimum tier on classification failure. Choose `medium` or `high`. |
| `plugin_platform.defaults.review_routing.timeout_ms`, `plugin_platform.workspaces.<id>.review_routing.timeout_ms` | 1–120000 | `15000` | Routing timeout in milliseconds. |
| `plugin_platform.defaults.review_routing.eval_candidates[].id`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].id` | string | required | Candidate group ID unique within this evaluation dimension. |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].binding`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.binding`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].binding`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].binding`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.binding`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].reasoning_effort`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].max_output_tokens`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain.retry.max_attempts`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.review_routing.eval_candidates[].weight`, `plugin_platform.workspaces.<id>.review_routing.eval_candidates[].weight` | number ≥ 0 | required | Zero excludes new draws. The sum in each dimension must be positive. |
| `plugin_platform.defaults.feedback.classification_chain[].binding`, `plugin_platform.defaults.feedback.classification_chain.primary.binding`, `plugin_platform.defaults.feedback.classification_chain.fallbacks[].binding`, `plugin_platform.workspaces.<id>.feedback.classification_chain[].binding`, `plugin_platform.workspaces.<id>.feedback.classification_chain.primary.binding`, `plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.feedback.classification_chain[].reasoning_effort`, `plugin_platform.defaults.feedback.classification_chain.primary.reasoning_effort`, `plugin_platform.defaults.feedback.classification_chain.fallbacks[].reasoning_effort`, `plugin_platform.workspaces.<id>.feedback.classification_chain[].reasoning_effort`, `plugin_platform.workspaces.<id>.feedback.classification_chain.primary.reasoning_effort`, `plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.feedback.classification_chain[].max_output_tokens`, `plugin_platform.defaults.feedback.classification_chain.primary.max_output_tokens`, `plugin_platform.defaults.feedback.classification_chain.fallbacks[].max_output_tokens`, `plugin_platform.workspaces.<id>.feedback.classification_chain[].max_output_tokens`, `plugin_platform.workspaces.<id>.feedback.classification_chain.primary.max_output_tokens`, `plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.feedback.classification_chain.retry.max_attempts`, `plugin_platform.workspaces.<id>.feedback.classification_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.feedback.confidence_threshold`, `plugin_platform.workspaces.<id>.feedback.confidence_threshold` | 0–1 | `0.8` | Send classifications below this confidence for manual review. |
| `plugin_platform.defaults.feedback.authorized_members.<id>.<id>`, `plugin_platform.workspaces.<id>.feedback.authorized_members.<id>.<id>` | map | omitted | Legacy migration hints only. Access follows current repository permissions and valid exceptions. |
| `plugin_platform.defaults.feedback.tenant_ids.<id>`, `plugin_platform.workspaces.<id>.feedback.tenant_ids.<id>` | map | omitted | Trusted Feishu or WeCom tenant for account linking and callbacks. |
| `plugin_platform.defaults.feedback.application_ids.<id>`, `plugin_platform.workspaces.<id>.feedback.application_ids.<id>` | map | omitted | Application identity used to match mentions on each platform. |
| `plugin_platform.defaults.model_chain.primary.binding`, `plugin_platform.defaults.model_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.model_chain.primary.reasoning_effort`, `plugin_platform.defaults.model_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.model_chain.primary.max_output_tokens`, `plugin_platform.defaults.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.engine.delegation_complexity_tiers`, `plugin_platform.workspaces.<id>.engine.delegation_complexity_tiers` | string[] | omitted | Limit temporary delegation by tier independently of specialist selection. |
| `plugin_platform.defaults.specialists.max_per_review` | int ≥ 1 | `6` | Soft cap on distinct formal roles. Keep required and high-risk roles. |
| `plugin_platform.defaults.specialists.eval_candidates[].id` | string | required | Candidate group ID unique within this evaluation dimension. |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].binding`, `plugin_platform.defaults.specialists.eval_candidates[].chain.primary.binding`, `plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].reasoning_effort`, `plugin_platform.defaults.specialists.eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].max_output_tokens`, `plugin_platform.defaults.specialists.eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.specialists.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.specialists.eval_candidates[].weight` | number ≥ 0 | required | Zero excludes new draws. The sum in each dimension must be positive. |
| `plugin_platform.defaults.specialists.role_overrides.<id>.extra_paths` | string[] | omitted | Match both repository paths of a rename. |
| `plugin_platform.defaults.specialists.role_overrides.<id>.mode` | string | omitted | Execution mode, one of `required`, `parallel` or `shadow`. |
| `plugin_platform.defaults.specialists.role_overrides.<id>.chain` | string | omitted | Group from `chain_models`. |
| `plugin_platform.defaults.specialists.chain_models.<id>[].binding`, `plugin_platform.defaults.specialists.chain_models.<id>.primary.binding`, `plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.specialists.chain_models.<id>[].reasoning_effort`, `plugin_platform.defaults.specialists.chain_models.<id>.primary.reasoning_effort`, `plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.specialists.chain_models.<id>[].max_output_tokens`, `plugin_platform.defaults.specialists.chain_models.<id>.primary.max_output_tokens`, `plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.specialists.chain_models.<id>.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].id` | string | required | Candidate group ID unique within this evaluation dimension. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].binding`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.binding`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].reasoning_effort`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].max_output_tokens`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.skills.routing_eval_candidates[].weight` | number ≥ 0 | required | Zero excludes new draws. The sum in each dimension must be positive. |
| `plugin_platform.defaults.skills.routing_chain[].binding`, `plugin_platform.defaults.skills.routing_chain.primary.binding`, `plugin_platform.defaults.skills.routing_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.skills.routing_chain[].reasoning_effort`, `plugin_platform.defaults.skills.routing_chain.primary.reasoning_effort`, `plugin_platform.defaults.skills.routing_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.skills.routing_chain[].max_output_tokens`, `plugin_platform.defaults.skills.routing_chain.primary.max_output_tokens`, `plugin_platform.defaults.skills.routing_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.skills.routing_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.skills.audit_chain[].binding`, `plugin_platform.defaults.skills.audit_chain.primary.binding`, `plugin_platform.defaults.skills.audit_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.skills.audit_chain[].reasoning_effort`, `plugin_platform.defaults.skills.audit_chain.primary.reasoning_effort`, `plugin_platform.defaults.skills.audit_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.skills.audit_chain[].max_output_tokens`, `plugin_platform.defaults.skills.audit_chain.primary.max_output_tokens`, `plugin_platform.defaults.skills.audit_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.skills.audit_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].binding`, `plugin_platform.defaults.skills.summary_generation.model_chain.primary.binding`, `plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].reasoning_effort`, `plugin_platform.defaults.skills.summary_generation.model_chain.primary.reasoning_effort`, `plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].max_output_tokens`, `plugin_platform.defaults.skills.summary_generation.model_chain.primary.max_output_tokens`, `plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.skills.summary_generation.model_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.skills.optimization.model_chain[].binding`, `plugin_platform.defaults.skills.optimization.model_chain.primary.binding`, `plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.skills.optimization.model_chain[].reasoning_effort`, `plugin_platform.defaults.skills.optimization.model_chain.primary.reasoning_effort`, `plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.skills.optimization.model_chain[].max_output_tokens`, `plugin_platform.defaults.skills.optimization.model_chain.primary.max_output_tokens`, `plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.skills.optimization.model_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.knowledge.maintenance_chain[].binding`, `plugin_platform.defaults.knowledge.maintenance_chain.primary.binding`, `plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.knowledge.maintenance_chain[].reasoning_effort`, `plugin_platform.defaults.knowledge.maintenance_chain.primary.reasoning_effort`, `plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.knowledge.maintenance_chain[].max_output_tokens`, `plugin_platform.defaults.knowledge.maintenance_chain.primary.max_output_tokens`, `plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.knowledge.maintenance_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].id` | string | required | Candidate group ID unique within this evaluation dimension. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].binding`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.binding`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].reasoning_effort`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].max_output_tokens`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].weight` | number ≥ 0 | required | Zero excludes new draws. The sum in each dimension must be positive. |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].binding`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.binding`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].reasoning_effort`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.reasoning_effort`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].max_output_tokens`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.max_output_tokens`, `plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].id` | string | required | Candidate group ID unique within this evaluation dimension. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].binding`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.binding`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].reasoning_effort`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.reasoning_effort`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].max_output_tokens`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.max_output_tokens`, `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].weight` | number ≥ 0 | required | Zero excludes new draws. The sum in each dimension must be positive. |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].binding`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.binding`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].binding` | string | required | Authorized binding alias. |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].reasoning_effort`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.reasoning_effort`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].reasoning_effort` | string | omitted | Effort for this candidate. Omit to leave the parameter out of the request. |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].max_output_tokens`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.max_output_tokens`, `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].max_output_tokens` | int ≥ 1 | omitted | The binding describes the model limit. A candidate may lower it. Omit the override for dynamic sizing. |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.retry.max_attempts` | 1–10 | `3` | Includes the first send and is capped by the loop guard. |
| `plugin_platform.workspaces.<id>.webhooks[].encrypt_key_env` | string | omitted | Environment variable containing the callback encryption key. |

</details>

## workspaces

Workspace overrides under `plugin_platform.workspaces.<id>` override matching
fields from `plugin_platform.defaults` while preserving all safety invariants.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.workspaces.<id>.language` | enum | inherit | Workspace language override (`zh-CN` or `en`) |
| `plugin_platform.workspaces.<id>.model_chain` | object | inherit | Partial override for `primary`, `fallbacks`, and `retry` (`pi_native_retry_enabled` remains `false`) |
| `plugin_platform.workspaces.<id>.loop_guard` | object | inherit | Override individual fields from `plugin_platform.defaults.loop_guard`. |
| `plugin_platform.workspaces.<id>.git_repositories` | map of repository ID to path | empty | Local Git repositories available to this workspace. Paths may be absolute or relative to the configuration file. |
| `plugin_platform.workspaces.<id>.tgrep_enabled` | boolean | inherited | Set to `false` to start this workspace's Git searches with the pinned VCS scan. |
| `plugin_platform.workspaces.<id>.svn_repositories` | map of repository ID to URL | empty | SVN repositories available to this workspace. Review requests may supply a numeric base revision and an optional repository-relative subpath. |
| `plugin_platform.workspaces.<id>.p4_repositories` | map of repository ID to settings | empty | Approved P4 bindings. A binding supplies the server `port`, authenticated `user`, `depot_prefix`, and `stream_name`. |
| `plugin_platform.workspaces.<id>.p4_repositories.<repo>.polling` | object | off | Check submitted changes every `interval_seconds` (60 to 86400, default 300). Optional `start_after` sets the exclusive initial baseline. Backlogs over 20 changes require explicit approval up to `catch_up_through`. |
| `plugin_platform.workspaces.<id>.p4_repositories.<repo>.fixed_view` | object | depot prefix | Optional fixed view with an `aicr-fixed-*` client name, `mappings`, case handling in `insensitive`, and optional `limits` for imported paths and changelists. |
| `plugin_platform.workspaces.<id>.webhooks[].provider` | enum | — | Use `github`, `gitea`, `gitlab`, `wecom`, `feishu`, `slack`, `discord`, or `telegram`. The route is `/webhooks/<workspace>/<provider>`. |
| `plugin_platform.workspaces.<id>.webhooks[].secret_env` | string | — | Environment variable for the startup credential. For GitLab signatures, keep the `whsec_` prefix on the token. |
| `plugin_platform.workspaces.<id>.webhooks[].repositories` | string[] | — | Repository IDs this authenticated webhook may submit to the workspace. |
| `plugin_platform.workspaces.<id>.mcp_servers` | map of server ID to settings | empty | Read-only MCP bindings for this workspace. Supply a Streamable HTTP `endpoint`, optional `token_env`, approved `tools`, and `max_response_bytes` if the default 1 MiB is unsuitable. |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.endpoint` | URL | — | Approved Streamable HTTP endpoint |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.token_env` | string | unset | Environment variable for the bearer token, sent over HTTPS or loopback |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.tools` | string[] | — | Tool names approved for read-only use |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.max_response_bytes` | integer | 1048576 | Maximum bytes in one HTTP response |
| `plugin_platform.workspaces.<id>.web_search.searxng_base_url` | URL | unset | Approved SearXNG endpoint for bounded searches in this workspace. Use HTTPS or an explicit loopback address. |
| `plugin_platform.defaults.agent_resources.enabled_providers`, `plugin_platform.workspaces.<id>.agent_resources.enabled_providers` | string[] | built-in list | Resource providers enabled during preparation |
| `plugin_platform.defaults.agent_resources.source.mode`, `plugin_platform.workspaces.<id>.agent_resources.source.mode` | enum | `base` | Selects Base, a pinned trusted ref, or a verified Head. The formal review with `shadow_head` still uses Base. |
| `plugin_platform.defaults.agent_resources.source.binding`, `plugin_platform.workspaces.<id>.agent_resources.source.binding` | string | — | Selects the workspace repository binding for `trusted_ref`. Use `primary-vcs` for the reviewed repository. |
| `plugin_platform.defaults.agent_resources.source.ref`, `plugin_platform.workspaces.<id>.agent_resources.source.ref` | string | — | Trusted ref resolved and saved at admission |
| `plugin_platform.defaults.agent_resources.extra_sources[].binding`, `plugin_platform.workspaces.<id>.agent_resources.extra_sources[].binding` | string | — | Approved extra repository binding |
| `plugin_platform.defaults.agent_resources.extra_sources[].ref`, `plugin_platform.workspaces.<id>.agent_resources.extra_sources[].ref` | string | — | Ref pinned for the extra repository |
| `plugin_platform.defaults.agent_resources.extra_sources[].namespace`, `plugin_platform.workspaces.<id>.agent_resources.extra_sources[].namespace` | string | — | Prefix that distinguishes resource IDs from this repository |
| `plugin_platform.defaults.agent_resources.required`, `plugin_platform.workspaces.<id>.agent_resources.required` | string[] | empty | Resource IDs required before execution |
| `plugin_platform.defaults.agent_resources.limits.max_entries`, `plugin_platform.workspaces.<id>.agent_resources.limits.max_entries` | integer | omitted | Maximum tree entries scanned across resource sources |
| `plugin_platform.defaults.agent_resources.limits.max_bytes`, `plugin_platform.workspaces.<id>.agent_resources.limits.max_bytes` | integer | omitted | Maximum new bytes transferred across resource sources |
| `plugin_platform.defaults.agent_resources.limits.page_size`, `plugin_platform.workspaces.<id>.agent_resources.limits.page_size` | integer | 2048 | Maximum entries requested per discovery page |
| `plugin_platform.defaults.agent_resources.limits.deadline_ms`, `plugin_platform.workspaces.<id>.agent_resources.limits.deadline_ms` | integer | 1800000 | Resource preparation deadline in milliseconds, bounded by the review deadline |
| `plugin_platform.workspaces.<id>.specialists` | object | inherit | Override the enabled role list and the per-review concurrency limit. |
| `plugin_platform.workspaces.<id>.skills` | object | inherit | Partial override for routing/eval ratios (`optimization` auto-apply flags remain `false`) |
| `plugin_platform.workspaces.<id>.knowledge` | object | inherit | Partial override for `primary_kb` and `enabled_kbs` |
| `plugin_platform.defaults.knowledge.maintenance_chain` | string | unset | Model binding for post-review checks of affected knowledge and gaps. A workspace can override this binding. |
| `plugin_platform.defaults.knowledge.trusted_integration_ref` | string | `refs/heads/main` | Git ref used to verify membership before writing formal Wiki knowledge. A workspace can override this ref. |
| `plugin_platform.workspaces.<id>.background_budget` | object | inherit | Partial override for `model_cost_ratio`, `concurrency_ratio`, and `zero_review_extra_allowance_micros` |
| `plugin_platform.workspaces.<id>.retention` | object | inherit | Partial override for `compact_finished`, `execution_details_days` and `plugin_uninstall_days` |
| `plugin_platform.workspaces.<id>.outputs.channels[].id` | string | — | Unique output channel binding ID within the workspace |
| `plugin_platform.workspaces.<id>.outputs.channels[].enabled` | boolean | `true` | Enables automatic delivery of the committed report to this workspace channel |
| `plugin_platform.workspaces.<id>.outputs.channels[].plugin_id` | string | — | Plugin ID implementing delivery for this channel |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.mode` | enum | `auto` | Select the [diagram format](/en/configuration/outputs/#review-diagrams) per supported channel. Quote `"off"` in YAML to disable diagrams. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.labels` | enum | `symbols` | Keep code identifiers on chat, comment and issue diagrams. Choose `masked` for table and field aliases and shorter function names. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.max_messages` | integer | By channel | Counts the main message. WeCom group webhooks allow `1` or `2` and default to `2`. Other channels allow only `1`. |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.app_id` | string | — | Feishu application ID starting with `cli_`. Use this channel without webhook credentials. |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.tenant_id` | string | — | The internal chat's verified `tenant_key`. AICR checks this value before sending. |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.app_secret_env` | string | — | Deployment environment variable containing the app secret. Use the same binding for image uploads. |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.chat_id` | string | — | Internal group ID starting with `oc_`. The active bot must be a member. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.app_id` | string | — | Feishu custom app ID starting with `cli_`. Enable the bot in the target tenant. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.tenant_id` | string | — | Expected Feishu `tenant_key`. Webhook uploads use `tenant:tenant:readonly`. Application channels check the internal chat directly. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.app_secret_env` | string | — | Name of the environment variable holding the app secret, separate from the webhook signing secret. |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.scope` | enum | — | Granted image upload permission. Supply all four `feishu_upload` fields together. For application delivery, match the `feishu_app` identity. |
| `plugin_platform.workspaces.<id>.outputs.channels[].binding.instance_id` | string | — | Approved output plugin instance, using its key in the workspace's `plugin_instances` |
| `plugin_platform.workspaces.<id>.outputs.channels[].binding.contribution_id` | string | — | `output` contribution ID declared in the instance's plugin manifest |
| `plugin_platform.workspaces.<id>.outputs.channels[].no_problem_policy` | enum | — | Delivery behavior when zero findings are reported (`summary_only`, `comment`, or `skip`) |
| `plugin_platform.workspaces.<id>.outputs.channels[].mode` | enum | `comment` | Forge output mode (`comment` or `problem_issue`). `problem_issue` reconciles cross-commit findings into a managed issue. |
| `plugin_platform.workspaces.<id>.outputs.channels[].endpoint` | URL | — | Approved HTTP destination or the API base URL for a GitHub or Gitea comment channel |
| `plugin_platform.workspaces.<id>.outputs.channels[].repository_id` | string | — | Single approved repository for a GitHub or Gitea comment channel, in `owner/repo` form |
| `plugin_platform.workspaces.<id>.outputs.channels[].status_endpoint` | URL | — | Same-origin HTTP status endpoint for asynchronous receipts. May include `{{intentId}}` or `{{idempotencyKey}}`. |
| `plugin_platform.workspaces.<id>.outputs.channels[].token_env` | string | — | Environment variable name holding the channel delivery credential |
| `plugin_platform.workspaces.<id>.outputs.channels[].app_id` | string | — | Optional GitHub App ID for RS256 JWT installation-token authentication on `@aicr/plugin-integration-github` |
| `plugin_platform.workspaces.<id>.outputs.channels[].private_key_env` | string | — | Environment variable name holding the PEM or base64 PEM private key paired with `app_id` |
| `plugin_platform.workspaces.<id>.outputs.channels[].webhook_url_env` | string | — | Environment variable holding the complete Slack, Discord, Feishu, or WeCom webhook URL, or the Telegram bot `sendMessage` URL. Omit `endpoint` and `token_env` when using it. |
| `plugin_platform.workspaces.<id>.outputs.channels[].webhook_signing_secret_env` | string | — | Environment variable holding the optional Feishu bot signing secret |
| `plugin_platform.workspaces.<id>.outputs.channels[].telegram_chat_id` | string | — | Quoted numeric chat ID for Telegram bot delivery |
| `plugin_platform.workspaces.<id>.outputs.channels[].allow_private_network` | boolean | `false` | Allows this approved HTTP channel to reach a private address |
| `plugin_platform.workspaces.<id>.outputs.channels[].reconcile_enabled` | boolean | — | Enables asynchronous status query and reconciliation when supported by the plugin |
| `plugin_platform.workspaces.<id>.outputs.channels[].script_path` | string | — | Administrator-reviewed Node.js script. Relative paths resolve from the configuration file. |
| `plugin_platform.workspaces.<id>.outputs.channels[].sha256` | string | — | Expected SHA-256 digest of the approved output script |
| `plugin_platform.workspaces.<id>.outputs.channels[].timeout_ms` | int > 0 | — | Execution timeout in milliseconds for controlled output delivery |
