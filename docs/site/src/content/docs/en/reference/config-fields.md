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
| Knowledge fusion strategy | `weighted_rrf`, `primary_only` |
| Channel no-problem policy | `summary_only`, `comment`, `skip` |

## `plugin_platform`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.schema_version` | literal | `"1.0.0"` | Configuration schema version (`1.0.0`) |
| `plugin_platform.host.lockfile` | string | `"./plugins.lock.json"` | Path to the deployment plugin lockfile |
| `plugin_platform.host.allow_in_process_trust` | enum[] | `["builtin", "admin_reviewed"]` | Trust tiers permitted to run in-process; other plugins run in isolated executors |
| `plugin_platform.host.default_isolated_executor` | string | `"wire-v1-subprocess"` | Default out-of-process executor protocol for isolated plugins |

## `defaults`

Global defaults inherited by every workspace unless overridden under
`plugin_platform.workspaces.<id>`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.defaults.language` | enum | `"zh-CN"` | Default review and UI locale (`zh-CN` or `en`) |
| `plugin_platform.defaults.model_chain.primary` | string | `"anthropic-claude"` | Primary model provider binding ID |
| `plugin_platform.defaults.model_chain.fallbacks` | string[] | `[]` | Ordered fallback model provider binding IDs |
| `plugin_platform.defaults.model_chain.retry.max_attempts` | int 1..10 | `3` | Maximum attempts per model call managed by the host retry scheduler |
| `plugin_platform.defaults.model_chain.retry.pi_native_retry_enabled` | literal | `false` | Fixed to `false` so Pi does not run a second overlapping retry loop |
| `plugin_platform.defaults.engine.plugin_id` | string | `"@aicr/plugin-engine-pi"` | Active review agent engine plugin ID |
| `plugin_platform.defaults.engine.session_context_plugin` | string | `"@aicr/plugin-context-billion-context"` | Session context compaction plugin ID (excluded from knowledge base rankings) |
| `plugin_platform.defaults.engine.delegate` | literal | `false` | Fixed to `false` so session compaction does not spawn an independent subagent scheduler |
| `plugin_platform.defaults.loop_guard.max_turns` | int ≥ 1 | `24` | Base turn limit per review session before redundancy reserve |
| `plugin_platform.defaults.loop_guard.max_tool_calls` | int ≥ 1 | `64` | Base tool-call limit per review session before redundancy reserve |
| `plugin_platform.defaults.loop_guard.max_replan_rounds` | int ≥ 0 | `3` | Maximum replan rounds after blocked or no-progress turns |
| `plugin_platform.defaults.loop_guard.redundancy_reserve_ratio` | number 0..1 | `0.2` | Extra rounded-up quota reserve for loop protection (`ceil(20%)`) |
| `plugin_platform.defaults.skills.routing_enabled` | boolean | `true` | Enables automatic skill selection during formal reviews |
| `plugin_platform.defaults.skills.model_routing_ratio` | number 0..1 | `0.75` | Share of formal reviews using model-based skill routing |
| `plugin_platform.defaults.skills.shadow_selection_ratio` | number 0..1 | `0.2` | Share of runs executing shadow skill selection comparison |
| `plugin_platform.defaults.skills.full_paired_eval_ratio` | number 0..1 | `0.05` | Share of runs executing full paired skill evaluation |
| `plugin_platform.defaults.skills.consistent_spot_check_ratio` | number 0..1 | `0.1` | Share of consistent selections spot-checked for shared omissions |
| `plugin_platform.defaults.skills.progressive_disclosure` | boolean | `true` | Exposes author description and approved summary before loading full skill text |
| `plugin_platform.defaults.skills.summary_generation.enabled` | boolean | `true` | Generates workspace-scoped summaries from verified skill source text |
| `plugin_platform.defaults.skills.summary_generation.workspace_isolated` | literal | `true` | Fixed to `true` so generated summaries remain isolated per workspace |
| `plugin_platform.defaults.skills.optimization.mode` | literal | `"suggestion_and_draft_only"` | Skill self-improvement outputs suggestions and new drafts only |
| `plugin_platform.defaults.skills.optimization.allow_auto_apply` | literal | `false` | Fixed to `false`; the platform never auto-applies skill edits |
| `plugin_platform.defaults.skills.optimization.allow_auto_commit` | literal | `false` | Fixed to `false`; the platform never commits skill edits or opens PRs |
| `plugin_platform.defaults.skills.optimization.allow_auto_rollout` | literal | `false` | Fixed to `false`; the platform never auto-rolls out skill changes |
| `plugin_platform.defaults.knowledge.primary_kb` | string | `"@aicr/plugin-knowledge-llm-wiki"` | Default primary knowledge base plugin ID |
| `plugin_platform.defaults.knowledge.enabled_kbs` | string[] | `["@aicr/plugin-knowledge-llm-wiki"]` | Enabled knowledge base plugins for parallel retrieval and fusion |
| `plugin_platform.defaults.knowledge.fusion.strategy` | enum | `"weighted_rrf"` | Multi-KB result fusion strategy (`weighted_rrf` or `primary_only`) |
| `plugin_platform.defaults.knowledge.fusion.auto_optimize_authorized` | boolean | `true` | Authorizes automated canary, promotion, and rollback of retrieval and fusion policies |
| `plugin_platform.defaults.knowledge.unmerged_isolation.enabled` | boolean | `true` | Isolates knowledge derived from unmerged changes from the primary knowledge base |
| `plugin_platform.defaults.knowledge.unmerged_isolation.reverify_on_merge` | boolean | `true` | Re-verifies unmerged knowledge against final code after merge |
| `plugin_platform.defaults.knowledge.periodic_audit.enabled` | boolean | `true` | Enables scheduled partitioned knowledge audits |
| `plugin_platform.defaults.knowledge.periodic_audit.run_free_checks_on_zero_budget` | boolean | `true` | Continues zero-cost structural checks when paid background budget is zero |
| `plugin_platform.defaults.background_budget.model_cost_ratio` | number 0..1 | `0.3` | Background task model budget cap relative to formal review spend |
| `plugin_platform.defaults.background_budget.concurrency_ratio` | number 0..1 | `0.25` | Background task concurrency cap relative to worker capacity |
| `plugin_platform.defaults.background_budget.zero_review_extra_allowance_micros` | int ≥ 0 | `0` | Extra background allowance in micro-USD when formal review spend is zero |
| `plugin_platform.defaults.retention.execution_details_days` | int 0..365 | `7` | Retention window in days for execution timelines measured from analysis end |
| `plugin_platform.defaults.retention.plugin_uninstall_days` | int 0..365 | `7` | Retention window in days before unattended purge of uninstalled plugin datasets |

## workspaces

Workspace overrides under `plugin_platform.workspaces.<id>` override matching
fields from `plugin_platform.defaults` while preserving all safety invariants.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `plugin_platform.workspaces.<id>.language` | enum | inherit | Workspace language override (`zh-CN` or `en`) |
| `plugin_platform.workspaces.<id>.model_chain` | object | inherit | Partial override for `primary`, `fallbacks`, and `retry` (`pi_native_retry_enabled` remains `false`) |
| `plugin_platform.workspaces.<id>.loop_guard` | object | inherit | Partial override for `max_turns`, `max_tool_calls`, `max_replan_rounds`, and `redundancy_reserve_ratio` |
| `plugin_platform.workspaces.<id>.skills` | object | inherit | Partial override for routing/eval ratios (`optimization` auto-apply flags remain `false`) |
| `plugin_platform.workspaces.<id>.knowledge` | object | inherit | Partial override for `primary_kb` and `enabled_kbs` |
| `plugin_platform.workspaces.<id>.background_budget` | object | inherit | Partial override for `model_cost_ratio`, `concurrency_ratio`, and `zero_review_extra_allowance_micros` |
| `plugin_platform.workspaces.<id>.retention` | object | inherit | Partial override for `execution_details_days` and `plugin_uninstall_days` |
| `plugin_platform.workspaces.<id>.outputs.channels[].id` | string | — | Unique output channel binding ID within the workspace |
| `plugin_platform.workspaces.<id>.outputs.channels[].plugin_id` | string | — | Plugin ID implementing delivery for this channel |
| `plugin_platform.workspaces.<id>.outputs.channels[].no_problem_policy` | enum | — | Delivery behavior when zero findings are reported (`summary_only`, `comment`, or `skip`) |
| `plugin_platform.workspaces.<id>.outputs.channels[].endpoint` | URL | — | Approved destination URL for HTTP or platform delivery plugins |
| `plugin_platform.workspaces.<id>.outputs.channels[].token_env` | string | — | Environment variable name holding the channel delivery credential |
| `plugin_platform.workspaces.<id>.outputs.channels[].reconcile_enabled` | boolean | — | Enables asynchronous status query and reconciliation when supported by the plugin |
| `plugin_platform.workspaces.<id>.outputs.channels[].script_path` | string | — | Approved script path for controlled script output plugins |
| `plugin_platform.workspaces.<id>.outputs.channels[].sha256` | string | — | Expected SHA-256 digest of the approved output script |
| `plugin_platform.workspaces.<id>.outputs.channels[].timeout_ms` | int > 0 | — | Execution timeout in milliseconds for controlled output delivery |
