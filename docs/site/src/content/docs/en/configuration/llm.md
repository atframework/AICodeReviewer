---
title: LLM Providers and Models
description: Configure LLM providers, the model chain, retry/backoff, spend budget, and the opt-in models.dev metadata catalog.
---

## Shared model chains on the plugin platform

Register protocols, endpoints, wire model IDs, approved workspaces and rates under `plugin_platform.host.model_bindings`. Replace the example values with the capabilities of your gateway. For models with no effort control, omit `supported_reasoning_efforts` and `reasoning_effort`. Supply credentials through environment variables.

When window, input and output limits are omitted, the service resolves each candidate independently. An administrator can publish a verified online snapshot as `capability_cache` on the binding. The endpoint, account reference, protocol, API version and model must match. Expired or unmatched records fall back to the exact offline entry. Startup requires no catalog network access. Unknown limits stay unset. Supply model metadata when a protocol requires a maximum that cannot be derived from the window or budget.

`reserve.output_tokens` reserves room for compaction. Actual output depends on candidate capacity, remaining context, cost and explicit overrides. Batch sizes govern processing only. Preview previously published limits before clearing individual fields.

```yaml
plugin_platform:
  schema_version: "1.0.0"
  host:
    model_bindings:
      first:
        provider: openai_compatible
        endpoint: https://gateway.example/v1
        api_key_env: AICR_FIRST_KEY
        model: review-model
        workspaces: [team]
        supported_reasoning_efforts: [brief, detailed]
        context_window_tokens: 128000
        max_output_tokens: 32000
        supports_tools: true
        input_per_mtok_micros: 1000000
        output_per_mtok_micros: 4000000
  defaults:
    model_chains:
      quick: [{ binding: first, reasoning_effort: brief }]
      deep: [{ binding: first, reasoning_effort: detailed }]
    review_routing:
      enabled: true
      chain: quick
      tier_chains: { simple: quick, medium: deep, high: deep }
      fallback_tier: medium
    specialists:
      enabled_roles: [concurrency, reliability]
      chain_models: { default: deep }
  workspaces:
    team: {}
```

Authorized workspaces inherit chains from `defaults`. A workspace only needs to declare its changes. Overriding a named chain replaces its entire definition. Use an object with `primary` and `fallbacks` to set a chain-specific `retry.max_attempts`. Omit a candidate's `max_output_tokens` for a dynamic limit based on its capabilities, remaining context and budget. The output reserve guides compaction. Reports preserve partial text and flag unfinished output if safe continuation cannot complete it.

When the model reaches its output limit, the reviewer can request up to two continuations within the remaining call, time and cost budgets. Each call counts toward usage. The reviewer merges overlapping text before saving the report. Configure [long report delivery](/en/configuration/outputs/) so recipients can open the full saved text.

Map bindings sharing a subscription to one pool in `model_chain.rate_limit_pools`. Use `rate_limit_pool_policies` to specify concurrency and prioritize a purpose, role and complexity tier. The Models page shows actual calls, fallback, cooldowns and pending costs. An unavailable quota balance stays unknown.

If a comparison worker stops after recording dispatch but before saving a reply, its successor checks the original budget ledger. Only an explicit release for that exact request allows the worker to resume the attempt. A zero-cost settlement alone leaves the request pending reconciliation.

Knowledge comparisons check both the knowledge and shared accounts because the budget mode can change during recovery. A missing, duplicate, held or settled reservation blocks a new send. Other comparisons check only their assigned account.

When a provider reports a rate limit without a positive recovery delay, the pool pauses for one second. If the provider rejects another request within 60 seconds after the pause, the next pause grows to 4 seconds, then 16 and at most 60. Concurrent rejections during a pause count once. A positive `Retry-After` sets the provider's minimum wait, even beyond 60 seconds. Attempt limits and deadlines still apply.

If the first pool is rate limited and the last fallback pool is at capacity, formal reviews, routing and skill selection release their workspace slot and wait within the original deadline. Waiting consumes no send attempts. A replacement worker resumes at the same candidate and rechecks authorization, capacity and shared cooldowns. Background work defers immediately. Quota exhaustion still pauses the entire pool.

The review engine counts private tool continuation data when estimating context usage and choosing a compaction boundary. The summary model receives only the content authorized for summarization. With ACP enabled, the engine retains additional recent conversation when available after repeated history lookups. It keeps tool calls and results together and skips the summary request if the proposed range fails validation.

After an interrupted model call, a retry resumes from the last valid checkpoint with its existing send count. If an older checkpoint ends in a failed or aborted reply, the review stops with `errors.pi_incomplete_response`. Check the last dispatch and settlement before deciding whether to start a new review.

For background trials set `eval_candidates` in `review_routing`, `specialists`, `knowledge.periodic_audit` and `knowledge.evaluation`. Skill routing uses `skills.routing_eval_candidates`. Each entry has a unique `id`, a `chain` and a nonnegative `weight`. Zero stops new draws only. Trials respect the background budget. Compare samples by difficulty and role, checking mixed results, deferrals and missing labels.

When an audit resumes the same source unit within a cycle, its extraction trial keeps the original labels, authorization binding and expiration time. Resuming the audit does not start another trial. A queued trial still checks access before sending.

## Legacy settings

The following `llm` fields document earlier deployments. Use the `plugin_platform` configuration above when starting the plugin platform.

Configure providers and named model groups in the `llm` namespace. This page covers
`llm.providers`, `llm.model_chain`, `llm.triage_model_chain`, `llm.retry`,
`llm.budget`, and the model metadata catalog (`llm.model_catalog`).

A complete, minimal example:

```yaml
llm:
  providers:
    - id: my-llm
      kind: openai_compatible
      base_url: https://api.openai.com/v1
      api_key_env: AICR_LLM_API_KEY

  model_chain:
    default:
      - provider: my-llm
        model: gpt-4o-mini
        role: any
  default_model_chain: default

  retry:
    max_attempts: 3
    backoff:
      kind: exponential
      base_ms: 1000
      max_ms: 30000
      jitter: true

  budget:
    per_run_usd: 0.10
    per_repo_daily_usd: 1.0
```

## `llm.providers[]` — connection definitions

Each provider entry describes one LLM endpoint. The `id` is what every other
section (the model chain, the model catalog) references; it is local to your
config.

| Field | Type | Required | Description |
| --- | --- | :---: | --- |
| `id` | string | ✓ | Unique provider id used by `model_chain` and the catalog. |
| `kind` | enum | ✓ | Provider protocol. One of `openai_compatible`, `azure_openai`, `anthropic`, `vertex_ai`, `bedrock`, `google_ai_studio`, `ollama`, `copilot`. |
| `base_url` | string (URL) | – | API base URL. Optional for some hosted kinds. |
| `api_key_env` | string | – | Name of the env var holding the API key. Never inline the key in a committed file. |
| `api_key` | string | – | Literal API key; mutually exclusive with `api_key_env` (literal wins). Sealed when published to the database configuration source. |
| `api_version` | string | – | API version (used by `azure_openai` and others). |
| `catalog_provider` | string | – | Map a custom provider to a models.dev provider id (e.g. `openai`). |
| `catalog_id` | string | – | Explicit models.dev lookup id (e.g. `openai/gpt-4o-mini`) for custom aliases. |

AICR's direct LLM calls cover `openai_compatible`, `ollama`, `azure_openai`,
`anthropic`, `google_ai_studio`, `bedrock`, Gemini publisher models on `vertex_ai`,
and GitHub Copilot chat models in the pinned Pi catalogue.

For Vertex Gemini, configure `vertex_project` and `vertex_location` on the
provider and use a Google publisher model in the model chain. The host uses
Google Application Default Credentials. Set `google_application_credentials_env`
or `google_application_credentials` when the deployment supplies a credential
file. The path is resolved on the host. The provider selects the Google endpoint
for the configured location, including `global`.
[Google Application Default Credentials](https://docs.cloud.google.com/docs/authentication/application-default-credentials)

For `bedrock`, direct calls use `Converse` and the built-in agent uses
`ConverseStream`. The host resolves explicit AWS access credentials, a configured
`aws_profile`, a Bedrock API key, or the AWS SDK default credentials. Set
`aws_region` when the SDK configuration or a model ARN does not supply one.
Use `aws_access_key_env`, `aws_secret_key_env`, and optionally
`aws_session_token_env` for keys supplied by the deployment. `api_key_env`
selects a Bedrock bearer token when AWS keys and a profile are absent.
[AWS Converse and ConverseStream](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)

For `copilot`, use a model ID from the pinned Pi Copilot catalogue in the
model chain. The catalogue selects Chat Completions, Responses, or Anthropic
Messages. Set `api_key_env` for a deployment-provided bearer token or set
`copilot_auth_file` to an existing Pi OAuth credential file. The host reads
and refreshes the file. Relative paths resolve from the service working
directory. The service account needs write access to persist refreshed
credentials. An explicitly configured token takes precedence over the file.
[Pi provider credentials](https://docs.pi.dev/latest/providers)

:::tip[Mapping custom gateways to the catalog]
A custom OpenAI-compatible gateway can still benefit from the models.dev
catalog: set `catalog_provider: openai` on the provider (resolved as
`openai/<modelId>`), or pin a specific entry with `catalog_id:
openai/gpt-4o-mini`.
:::

### Platform presets (dashboard)

When creating a provider in **Config → Providers**, choose a **Platform preset**
and click **Apply preset** to fill `id`, `kind`, `base_url`, `api_key_env`
and `catalog_provider`. The draft stays editable until Save. Existing records
are unchanged and presets contain no credentials. Suggested env names are in
`example/.env.sample`. Anthropic variants add `-anthropic` to the preset ID.

| Platform | Preset id prefix | OpenAI-compatible `base_url` | Anthropic-compatible `base_url` |
| --- | --- | --- | --- |
| Kimi For Coding (Kimi Code subscription) | `kimi-for-coding` | `https://api.kimi.com/coding/v1` | `https://api.kimi.com/coding` |
| Kimi Open Platform (China) | `moonshotai-cn` | `https://api.moonshot.cn/v1` | `https://api.moonshot.cn/anthropic` |
| Kimi Open Platform (global) | `moonshotai` | `https://api.moonshot.ai/v1` | `https://api.moonshot.ai/anthropic` |
| Zhipu AI open platform (bigmodel.cn) | `zhipuai` | `https://open.bigmodel.cn/api/paas/v4` | – |
| Zhipu GLM Coding Plan (bigmodel.cn) | `zhipuai-coding-plan` | `https://open.bigmodel.cn/api/coding/paas/v4` | `https://open.bigmodel.cn/api/anthropic` |
| Z.AI platform | `zai` | `https://api.z.ai/api/paas/v4` | – |
| Z.AI Coding Plan | `zai-coding-plan` | `https://api.z.ai/api/coding/paas/v4` | `https://api.z.ai/api/anthropic` |
| Alibaba Cloud Model Studio (China, pay-as-you-go) | `alibaba-cn` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `https://dashscope.aliyuncs.com/apps/anthropic` |
| Alibaba Cloud Model Studio (Singapore, pay-as-you-go) | `alibaba` | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `https://dashscope-intl.aliyuncs.com/apps/anthropic` |
| Alibaba Cloud Token Plan (China) | `alibaba-token-plan-cn` | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | `https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic` |
| Alibaba Cloud Token Plan (Singapore) | `alibaba-token-plan` | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic` |
| Tencent Cloud Coding Plan | `tencent-coding-plan` | `https://api.lkeap.cloud.tencent.com/coding/v3` | `https://api.lkeap.cloud.tencent.com/coding/anthropic` |
| Tencent Cloud Token Plan | `tencent-token-plan` | `https://api.lkeap.cloud.tencent.com/plan/v3` | `https://api.lkeap.cloud.tencent.com/plan/anthropic` |
| Tencent TokenHub (pay-as-you-go) | `tencent-tokenhub` | `https://tokenhub.tencentmaas.com/v1` | `https://tokenhub.tencentmaas.com` |
| DeepSeek | `deepseek` | `https://api.deepseek.com` | `https://api.deepseek.com/anthropic` |

Caveats:

- Apply changes only the new draft; Save publishes it. If you entered a literal
  API key, Apply keeps it and removes the env reference to avoid conflicting
  credentials. Add the provider and model to a model group to use it; suggested
  model IDs do not create a group automatically.
- Store Anthropic-compatible roots without a trailing `/v1`. The direct client,
  Claude Code, pi and oh-my-pi use that root; OpenCode/Kilo receive a generated
  AI SDK URL with `/v1`. Both paths reach `/v1/messages` with `x-api-key`.
  Select `kind: anthropic` for Claude Code. Zoo's adapter rejects this kind;
  Copilot CLI does not consume these custom provider presets.
- `kind` selects the wire protocol even when the catalog uses another SDK
  (for example, Kimi Code). OpenCode/Kilo receive the matching SDK and native
  model limits. pi/oh-my-pi require catalog limits or explicit overrides.
- Use keys and endpoints from the same plan and region. Alibaba's shared
  DashScope URLs remain supported; its console supplies workspace-specific
  URLs for production. See the [official endpoint guide](https://help.aliyun.com/zh/model-studio/base-url).
- Alibaba recommends Token Plan for new subscriptions, so retired Coding Plan
  recommendations are omitted. Tencent Coding Plan suggests only
  `tc-code-latest`; its GLM-5 is scheduled to retire on 2026-10-09.
  See [Alibaba](https://help.aliyun.com/zh/model-studio/token-plan-overview) and
  [Tencent](https://cloud.tencent.com/document/product/1823/130092).
- Zhipu/Z.AI prepaid balance uses the general OpenAI endpoint. Their Anthropic
  balance path requires an account that has never subscribed plus allowlisting;
  exhausted or expired plans do not fall back to balance. The picker offers
  Anthropic for Coding Plan. See [the official account guidance](https://zcode.z.ai/en/docs/configuration).
- GLM-5.4 is suggested for the Zhipu and Z.AI Coding Plan presets only: both
  plans list it for every tier, while the pay-as-you-go catalogs do not carry
  it. See [Z.AI](https://docs.z.ai/devpack/overview) and
  [BigModel](https://docs.bigmodel.cn/cn/coding-plan/overview).
- A protocol preset does not grant permission to use a personal plan for
  automated backend reviews. Check your plan's supported workloads and account
  permissions; use a suitable pay-as-you-go API for service workloads.
- `catalog_provider` resolves metadata independently of protocol. Official
  platform docs determine endpoints and availability; a bundled models.dev
  entry does not prove a model remains available to your account.
- If `config_sources.secret_refs` restricts credentials, grant the env-name and
  destination pair before publishing. Local tests verify configuration and
  request construction; platform authentication and billing need live acceptance.

### Reasoning effort

Provider entries also accept passthrough fields that control reasoning-model
thinking effort:

| Field | Values | Description |
| --- | --- | --- |
| `reasoning_effort` | `minimal`, `low`, `medium`, `high`, `max` | Sent as `reasoning_effort` on direct LLM calls. The Kilo adapter and opencode v1 materialize it as `--variant`; opencode v2 takes it as the `provider/model#variant` model suffix. Claude Code and Copilot CLI map it to `--effort` (a `minimal` tier maps to `low`). |
| `thinking_level` | `off`, `minimal`, `low`, `medium`, `high`, `max` | Coarser tier; converted to an effort value when `reasoning_effort` is unset. |
| `thinking_budget_tokens` | int | Explicit thinking budget in tokens. |
| `thinking.enabled` / `thinking.budget_tokens` | bool / int | Anthropic-style native thinking config. |

```yaml
llm:
  providers:
    - id: my-llm
      kind: openai_compatible
      base_url: https://api.openai.com/v1
      api_key_env: AICR_LLM_API_KEY
      reasoning_effort: high
```

The model catalog can declare per-model tiers too:
`supported_reasoning_efforts` (the tiers a model accepts) and
`default_reasoning_effort` (used when nothing is set explicitly) under
`model_catalog.overrides."<provider>/<model>"`. Resolution order: the provider's
`reasoning_effort` → the catalog's `default_reasoning_effort` → the
`thinking_level` conversion.

## `llm.model_chain` — named model groups

`llm.model_chain` maps group names to ordered model lists. Each group must
contain at least one entry. The first entry is primary; later entries are
tried in list order. Group declaration order has no effect on priority.
`llm.default_model_chain` selects the global default group and defaults to
`default`. When groups are configured, that global default must exist.
A workspace's `model_chain` selects a complete group.

Historical `llm.fallback_chain` / `llm.triage_fallback_chain` keys and the
array form of `llm.model_chain` still load: the loader converts them in memory
to named groups (`default` / `triage`) and never rewrites the file. A legacy
key that conflicts with an explicitly named group is rejected. Malformed old
values remain errors even when another key can be converted. New files must
use the named-group form above.

Model-chain entries accept an `overrides` block of request options that the
runtime merges into the resolved model spec: maps (`extra_params`,
`extra_body`, `extra_headers`) merge by key over the provider fields, scalars
and arrays replace, and disabling a parameter goes through `drop_params` —
JSON null is never a deletion. Keys are limited to request options
(`reasoning_effort`, `thinking_level`, `thinking_budget_tokens`, `thinking`,
`response_format`, `tool_choice`, `parallel_tool_calls`, `seed`, `logit_bias`,
`drop_params`, `allowed_openai_params`, and the three maps above) and cannot
contain provider identity, endpoint or credential fields.

| Field | Type | Required | Description |
| --- | --- | :---: | --- |
| `provider` | string | ✓ | Must match a `providers[].id`. |
| `model` | string | ✓ | Model id passed to the provider. |
| `role` | enum | ✓ | `light`, `heavy`, or `any`; must be explicit. |

The primary model is always the group's first entry. Compression summaries
use the first entry in the selected main group matching
`compression.summarize_model_role` (default `light`), or the first entry if
none matches. Models sharing a provider remain distinct entries. Direct
calls fail over through the gateway. Agent reviews rematerialize the runtime
for the next entry after explicit account or plan quota exhaustion. Both
paths stay within the selected group.

This example omits the existing `llm.providers` and workspace source bindings:

```yaml
llm:
  model_chain:
    default:
      - { provider: my-llm, model: gpt-4o, role: heavy }
      - { provider: my-llm, model: gpt-4o-mini, role: light }
    fast:
      - { provider: my-llm, model: gpt-4o-mini, role: any }
    lifecycle:
      - { provider: my-llm, model: gpt-4o-mini, role: light }
      - { provider: my-llm, model: gpt-4o, role: any }
  default_model_chain: default
  triage_model_chain: lifecycle

workspaces:
  defaults:
    model_chain: default
  instances:
    service-a:
      model_chain: default
      triage_model_chain: lifecycle
    service-b:
      model_chain: fast
      triage_model_chain: fast
```

Main-group precedence is the matched route's `analysis.model_chain` →
`workspaces.instances.<id>.model_chain` →
`workspaces.defaults.model_chain` → `llm.default_model_chain`.
Automatically generated workspaces without an explicit instance also inherit
workspace defaults. Config-layer merging replaces a same-named group's model
list wholesale and preserves the other groups.

## `llm.triage_model_chain` — lifecycle analysis group

`triage_model_chain` is a group name referencing the same `llm.model_chain`
definitions. Precedence is the matched route's `analysis.triage_model_chain` →
`workspaces.instances.<id>.triage_model_chain` →
`workspaces.defaults.triage_model_chain` → `llm.triage_model_chain` → the
workspace's main group.
When omitted at every layer, triage reuses the main
model and client. To override a global triage selection and use a workspace's
main group, explicitly select that same group name.

The selected group supplies the model list and failover order for issue
triage and resolved-problem verification. `llm.retry`, `llm.budget`,
`llm.per_provider_overrides`, and model-catalog settings remain global.
This covers Gitea/Forgejo issue/PR triage, Resolved markers in incremental
Gitea/GitHub PR summaries, and `gitea_problem_issue` / `github_problem_issue` /
`gitlab_problem_issue` close or mark-resolved actions. Fingerprint disappearance, reviewed-file
coverage, and commit ancestry only produce candidates; the model must
explicitly confirm a resolution. Missing source, incomplete output, or LLM
failure keeps the problem open.

### Migrating array configurations

Move the old `llm.model_chain` array to `llm.model_chain.default`. Move an
old `llm.triage_model_chain` array to another group, such as
`llm.model_chain.lifecycle`, and set `llm.triage_model_chain: lifecycle`.
Remove an old empty triage list to inherit the main group. Old arrays, empty
groups, empty references, and unknown group references fail validation.
Provider-only configurations retain the first-provider / `gpt-4o-mini`
fallback; production configs should declare groups explicitly.

## `llm.retry` — transient-failure handling

Applied to LLM calls that fail with a transient error: HTTP 429/5xx, context
overflow (routed down the model chain), caller-side abort/timeout, and
connection-level failures (`fetch failed`, connect timeouts, DNS, socket
errors). A clear depleted balance, billing-cycle allowance, plan quota, or
spend limit skips retries for the current model and immediately tries the next
`model_chain` entry; this includes providers that report the condition as 400
or 402. A generic 429, `RESOURCE_EXHAUSTED`, throttling, or capacity message is
still treated as transient and does not trigger immediate quota failover.
Other non-transient provider errors fail immediately.
Per-provider overrides are supported via
`llm.per_provider_overrides` (a map of provider id → `{ max_attempts,
give_up_after_seconds }`).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `max_attempts` | int > 0 | – | Total attempts including the first call. |
| `respect_retry_after` | bool | – | Honor a `Retry-After` header when present. |
| `give_up_after_seconds` | number > 0 | – | Hard wall-clock give-up bound. |
| `backoff.kind` | enum | – | `exponential`, `linear`, or `constant`. |
| `backoff.base_ms` | number > 0 | – | First/backoff base delay in ms. |
| `backoff.max_ms` | number > 0 | – | Cap on a single backoff delay. |
| `backoff.jitter` | bool | – | Add random jitter to avoid thundering herds. |

```yaml
llm:
  retry:
    max_attempts: 3
    backoff:
      kind: exponential
      base_ms: 1000
      max_ms: 30000
      jitter: true
```

## `llm.budget` — spend caps

Soft caps that abort or warn when exceeded. Cost accounting uses catalog pricing
when the model catalog is enabled; otherwise it falls back to a legacy flat
estimate.

| Field | Type | Description |
| --- | --- | --- |
| `per_run_usd` | number ≥ 0 | Cap for a single review run. |
| `per_repo_daily_usd` | number ≥ 0 | Rolling daily cap per repository. |

```yaml
llm:
  budget:
    per_run_usd: 0.10
    per_repo_daily_usd: 1.0
```

## `llm.model_catalog` — models.dev metadata (opt-in)

**Disabled by default**. When enabled, AICodeReviewer
reads model parameters from [models.dev](https://models.dev/) so you do not have
to hand-maintain context windows, output limits, capability flags, and pricing
per provider. These values feed diff-compression thresholds, `llm.budget` cost
accounting, and the model config passed to external agent CLIs (Kilo, Zoo,
opencode, Claude Code).

```yaml
llm:
  model_catalog:
    enabled: true                       # opt-in; disabled by default
    source_url: https://models.dev/api.json
    refresh_interval_hours: 24          # source-level refresh cadence (default daily)
    fetch_timeout_ms: 10000
    offline: false                      # true = bundled snapshot only, never hit the network
    apply_to_model_spec: true           # fill ModelSpec gaps from catalog
    cache:
      backend: sqlite                   # sqlite (default) | memory (test/dev) | redis
    overrides:                          # manual per-model overrides win over catalog
      "my-llm/gpt-4o-mini":
        catalog_id: openai/gpt-4o-mini
        context_window: 128000
        max_output_tokens: 16384
        supports_tool_call: true
        supports_vision: true
        supports_cache_prompt: true
        cost_input_per_mtok: 0.15
        cost_output_per_mtok: 0.6
        display_name: "GPT-4o mini (via gateway)"
```

### Top-level catalog fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | Master switch. |
| `source_url` | string (URL) | `https://models.dev/api.json` | Catalog source. |
| `refresh_interval_hours` | int > 0 | `24` | Source-level refresh cadence. The remote `api.json` is fetched only when source metadata is missing or older than this. Unknown model ids do not trigger repeated fetches inside the interval. |
| `fetch_timeout_ms` | int > 0 | `10000` | Network fetch timeout. |
| `offline` | bool | `false` | Never touch the network; serve only the bundled snapshot. |
| `apply_to_model_spec` | bool | `true` | Fill gaps in the resolved `ModelSpec` from catalog data. |
| `cache.backend` | enum | `sqlite` | `sqlite`, `memory`, or `redis`. |
| `overrides` | map | `{}` | Per-model manual overrides. Keyed `"<providerId>/<modelId>"`. |

### Cache backends

| Backend | Storage | Notes |
| --- | --- | --- |
| `sqlite` (default) | Reuses `storage.database` (a keyed `model_catalog` table). | Point lookups only; the full `api.json` is parsed once at refresh and upserted row by row, never re-parsed on read. |
| `memory` | In-process. | Intended for tests and local dev. Lost on restart. |
| `redis` | Reuses `storage.cache.redis`. | **Requires** `storage.cache.kind: redis` **and** a resolvable `storage.cache.redis.url_env`. Use a unique `key_prefix` when sharing Redis across environments. See [Storage](/en/configuration/storage/). |

### Resolution order

When a model is looked up, AICodeReviewer resolves in this order:

1. **Keyed refresh cache** (SQLite by default). The remote source is fetched
   only when source-level refresh metadata is missing or older than
   `refresh_interval_hours`. Unknown model ids do **not** refetch repeatedly
   inside the interval.
2. **Stale cached row** — on a failed remote fetch.
3. **Read-only bundled snapshot** — last resort, built at package build time
   from `github.com/anomalyco/models.dev` and seeded into the backend on demand.

### `overrides` — your config always wins

Per-model overrides under `model_catalog.overrides` (keyed
`"<providerId>/<modelId>"`) **always win over catalog data**, and
`llm.providers[]` fields win over both. Missing fields are **never fabricated**:
if neither you nor the catalog provides a value, it stays unset.

The most useful override fields:

| Field | Type | Description |
| --- | --- | --- |
| `catalog_id` | string | Optional models.dev lookup id for custom aliases. |
| `context_window` | int > 0 | Model context window in tokens. |
| `max_input_tokens` | int > 0 | Max input tokens. |
| `max_output_tokens` | int > 0 | Max output tokens. |
| `cost_input_per_mtok` | number ≥ 0 | USD per 1M input tokens. |
| `cost_output_per_mtok` | number ≥ 0 | USD per 1M output tokens. |
| `cost_cache_read_per_mtok` | number ≥ 0 | USD per 1M cached-read tokens. |
| `cost_cache_write_per_mtok` | number ≥ 0 | USD per 1M cache-write tokens. |
| `supports_tool_call` | bool | Tool/function calling. |
| `supports_vision` | bool | Image input. |
| `supports_cache_prompt` | bool | Prompt caching. |
| `supports_reasoning` | bool | Reasoning models. |
| `supported_reasoning_efforts` | string[] | Reasoning effort tiers the model accepts (`minimal`…`max`). |
| `default_reasoning_effort` | enum | Tier used when no explicit `reasoning_effort` is set. |
| `supports_structured_output` | bool | Structured/JSON output. |
| `display_name` | string | Human-friendly label. |
| `family` | string | Model family. |

The schema also accepts many more optional fields (modalities, reasoning
efforts, latency class, rate-limit tier, knowledge cutoff, …). See
`modelBindingSchema` in `packages/runtime/src/config/platform-config.ts` and
`plugins/model/providers/src/index.ts` for the full list.

:::caution[Redis cache prerequisites]
Choosing `cache.backend: redis` enables two validations at config-load time:

- `storage.cache.kind` must be `redis`.
- `storage.cache.redis.url_env` must resolve.

If either is missing, the config is rejected with a pointer to the offending
field. Configure both as described in [Storage](/en/configuration/storage/).
:::

## How the catalog feeds the rest of the system

The resolved metadata is consumed by three subsystems:

1. **Diff compression** — `compression.trigger_tokens` and `max_input_ratio`
   default from the model's `context_window` when the `compression` section is
   omitted. Larger windows raise the compression threshold automatically.
   If all textual hunks are complete and fit the hunk limit and input budget,
   compression keeps every changed line locally. The model-summary path makes up
   to 16 summary requests, including retries
   and fallback. Files without a model summary retain their change status and hunk
   count within the compact diff's input budget.
2. **`llm.budget` accounting** — catalog pricing replaces the legacy flat cost
   estimate, so spend caps reflect real per-token prices.
3. **Agent config injection** — the context window, max output tokens, vision
   flag, and pricing are injected into the agent CLI's config so each runtime
   knows the model's limits. This is also why **agent context auto-compaction
   depends on a known context window** — see
   [Agent and Sandbox](/en/configuration/agent/) for the
   `context_compaction` settings and the Kilo requirement that the window be
   known (enable the catalog or set `context_window` in `overrides`).

## Catalog and budget updates

With database configuration enabled, catalog settings and model/triage chains
apply to the next accepted task. Each configuration snapshot fixes the resolved
metadata for its configured models, including across restart; refreshing the
shared cache does not change an older task's fallback or summary model.

Publishing a budget change keeps the process's accumulated daily spend. The
next model call checks the new limit against reported costs. A response can push
spend past the limit before the next call is blocked; this is not a remote billing
hard cap. Daily accounting is in memory and resets on process restart.
