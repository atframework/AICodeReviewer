---
title: Configuration field reference
description: Exhaustive reference of every config field, organized by top-level namespace and audited against the Zod schema.
---

This page is the exhaustive field reference for `config.yaml`. The code source
of truth is the Zod schema in `packages/core/src/config.ts`. This page is
audited against that schema; when they disagree, **the schema wins**. For the
narrative behind each namespace, follow the linked configuration page.

Each namespace below links to its narrative page and lists every field the
schema validates, with type, default, and a one-line description. Optional
fields without a schema default are marked *—* in the Default column.

:::note[Literal credential siblings]
Registered credentials support the following literal siblings —
`api_key` next to `api_key_env`, `token` next to `token_env`, `webhook_secret`,
`password`, `ticket`, `webhook_url`, `secret`, `private_key`, plus the AWS
trio `aws_access_key`/`aws_secret_key`/`aws_session_token` and
`google_application_credentials` (all type `string`, default *—*). The two
forms are **mutually exclusive per field**. Storage URL fields keep their
existing env-only configuration.
`user`/`username` are plain identifiers, not secrets. Agent web_search
`credentials` entries accept either an env var name string or a
`{ value: "..." }` literal object. Literals published to the database
configuration source are sealed with AES-256-GCM before persistence and masked
as `<redacted>` on every admin read; see
[Configuration overview — dynamic configuration API](/en/configuration/overview/#dynamic-configuration-api).
The tables below identify the fields supported by each namespace.
:::

## Enum reference

These enum values appear across multiple namespaces and are collected here for
quick lookup.

| Concept | Enum values |
| --- | --- |
| Trigger `kind` | `gitea`, `forgejo`, `github`, `gitlab`, `p4`, `svn`, `scheduled`, `manual` |
| Agent execution mode | `builtin` |
| Sandbox `kind` | `native`, `docker`, `podman`, `docker_socket`, `k8s_pod`, `firecracker` |
| Sandbox `engine` | `auto`, `docker`, `podman` |
| Queue `kind` | `memory`, `sqlite`, `redis`, `rabbitmq` (reserved) |
| Storage `database.kind` | `sqlite`, `postgres` |
| Storage `cache.kind` | `memory`, `redis`, `none` |
| Storage `object.kind` | `filesystem`, `s3` |
| Model catalog `cache.backend` | `sqlite`, `redis`, `memory` |
| Context repository `kind` | `git`, `p4`, `svn` |
| LLM provider `kind` | `openai_compatible`, `azure_openai`, `anthropic`, `vertex_ai`, `bedrock`, `google_ai_studio`, `ollama`, `copilot` |

:::note[Channel `kind` is free-form]
The output channel `kind` field is a free-form string constrained by the
output registry, not a closed enum. Built-in channel kinds include
`gitea_pr_review`, `github_pr_review`, `gitlab_mr_review`, `gitea_issue`,
`gitea_problem_issue`, `github_issue`, `github_problem_issue`,
`gitlab_problem_issue`, `feishu_bot`, `feishu_app`, `wecom_bot`, `wecom_app`,
`slack_app`, `discord_bot` and `telegram_bot`. The removed `gitea_finding_issue` kind is rejected by
validation; use `gitea_problem_issue`. See
[Output channels](/en/configuration/outputs/).
:::

## `llm`

Narrative: [LLM providers and models](/en/configuration/llm/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `llm.providers[]` | array | `[]` | LLM provider connections; each has `id`, `kind`, and optional `base_url`, `api_key_env`, `api_version`, `catalog_provider`, `catalog_id` |
| `llm.providers[].id` | string | — | Provider identifier referenced from `model_chain` |
| `llm.providers[].kind` | enum | — | Provider kind (see LLM provider enum above) |
| `llm.providers[].base_url` | URL | — | Provider API base URL |
| `llm.providers[].api_key_env` | string | — | Env var name holding the API key |
| `llm.providers[].api_key` | string | — | Literal API key; mutually exclusive with `api_key_env` (literal wins); sealed when published to the database |
| `llm.providers[].api_version` | string | — | API version (Azure, etc.) |
| `llm.providers[].catalog_provider` | string | — | Override the models.dev provider id for catalog lookup |
| `llm.providers[].copilot_auth_file` | string | — | Host path to a Pi OAuth file for GitHub Copilot. Explicit provider tokens take precedence |
| `llm.providers[].catalog_id` | string | — | Override the models.dev `<provider>/<model>` id for catalog lookup |
| `llm.providers[].reasoning_effort` | enum | — | Reasoning effort tier: `minimal`, `low`, `medium`, `high`, `max` (passthrough) |
| `llm.providers[].thinking_level` | enum | — | Coarser thinking tier: `off`, `minimal`, `low`, `medium`, `high`, `max` (passthrough) |
| `llm.providers[].thinking_budget_tokens` | int | — | Explicit thinking budget in tokens (passthrough) |
| `llm.model_chain` | map | `{}` | Group names mapped to ordered model lists |
| `llm.model_chain.<id>[]` | array | — | Non-empty list; first entry is primary, later entries are tried in order. Each has `provider`, `model`, `role` (`light`/`heavy`/`any`) |
| `llm.default_model_chain` | string | `default` | Global main-group name; must exist when groups are configured |
| `llm.triage_model_chain` | string | inherit | Lifecycle-analysis group name; omitted inherits the current workspace main group |
| `llm.author_resolution_model_chain` | string | inherit | Directory identity-analysis group; omitted uses `llm.default_model_chain` |
| `llm.retry` | object | — | Per-call retry policy |
| `llm.retry.max_attempts` | int > 0 | — | Max attempts per LLM call |
| `llm.retry.respect_retry_after` | boolean | — | Honor `Retry-After` headers |
| `llm.retry.backoff` | object | — | `kind` (`exponential`/`linear`/`constant`), `base_ms`, `max_ms`, `jitter` |
| `llm.retry.give_up_after_seconds` | number > 0 | — | Hard wall-clock give-up |
| `llm.budget` | object | — | Spend caps |
| `llm.budget.per_run_usd` | number ≥ 0 | — | Per-run USD cap |
| `llm.budget.per_repo_daily_usd` | number ≥ 0 | — | Per-repo daily USD cap |
| `llm.per_provider_overrides` | map | — | Per-provider `max_attempts` / `give_up_after_seconds` keyed by provider id |
| `llm.model_catalog` | object | see below | models.dev metadata catalog |

### `llm.model_catalog`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `llm.model_catalog.enabled` | boolean | `false` | Enable models.dev metadata lookup |
| `llm.model_catalog.source_url` | URL | `https://models.dev/api.json` | Catalog source |
| `llm.model_catalog.refresh_interval_hours` | int > 0 | `24` | Refresh interval |
| `llm.model_catalog.fetch_timeout_ms` | int > 0 | `10000` | Fetch timeout |
| `llm.model_catalog.offline` | boolean | `false` | Never touch the network; use cache + bundled snapshot only |
| `llm.model_catalog.apply_to_model_spec` | boolean | `true` | Merge catalog metadata into the resolved `ModelSpec` |
| `llm.model_catalog.cache.backend` | enum | `sqlite` | Refresh cache backend; `redis` requires `storage.cache.kind: redis` + `redis.url_env` |
| `llm.model_catalog.overrides` | map | `{}` | Hand-edited per-`<provider>/<model>` overrides; explicit values always win over catalog data. Supports `supported_reasoning_efforts`, `default_reasoning_effort`, and more |

## `triggers`

Narrative: [VCS providers](/en/integrations/vcs-providers/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `triggers[].name` | string | — | Trigger profile name; referenced from `workspaces.instances.<id>.source_repo.trigger` |
| `triggers[].kind` | enum | — | Trigger kind (see enum table) |
| `triggers[].enabled` | boolean | — | Enabled when omitted; `false` stops new admission for this profile while retaining historical snapshots |
| `triggers[].watch_path` | string[] | — | Only analyze files under these depot/repo-relative subpaths |
| `triggers[].include_cr_file` | string[] | — | Glob patterns; a file must match at least one to be analyzed |
| `triggers[].exclude_cr_file` | string[] | — | Glob patterns; a file matching any is skipped |
| `triggers[].commit_url_template` | string | — | URL template for commit links (variables are URL-encoded) |
| `triggers[].revision_url_template` | string | — | URL template for revision links |
| `triggers[].change_url_template` | string | — | URL template for changelist links (P4 Swarm, etc.) |
| `triggers[].app` | object | — | GitHub App auth block; `kind: github` only, mutually exclusive with `token`/`token_env` |
| `triggers[].app.app_id` | string \| int | — | GitHub App ID (at least one of this or `client_id`) |
| `triggers[].app.client_id` | string | — | GitHub App client ID (alternative to `app_id`) |
| `triggers[].app.private_key_env` | string | — | Env var holding the App private key PEM (exactly one of this, `private_key` or `private_key_path`) |
| `triggers[].app.private_key_path` | string | — | Path to the App private key PEM file (exactly one of this, `private_key` or `private_key_env`) |
| `triggers[].app.private_key` | string | — | Literal App private key PEM or base64 PEM (exactly one of this, `private_key_env` or `private_key_path`); sealed when published to the database |
| `triggers[].app.installation_id` | string \| int | — | Fixed installation id; resolved per `owner/repo` when omitted |
| `triggers[].token` | string | — | Literal outbound VCS token (git kinds); mutually exclusive with `token_env` and `app`; sealed when published to the database |
| `triggers[].webhook_secret` | string | — | Literal inbound webhook secret (git kinds); mutually exclusive with `webhook_secret_env`; sealed when published to the database |
| `triggers[].review_feedback` | object | — | Optional signed GitHub, Gitea, compatible Forgejo or GitLab feedback for one static workspace. Supply all five fields together |
| `triggers[].review_feedback.enabled` | boolean | — | Enable the explicit single-repository policy. Omit the block to accept replies to delivered reports by default |
| `triggers[].review_feedback.repository_id` | string | — | Quoted positive numeric repository ID |
| `triggers[].review_feedback.bot_id` | string | — | Quoted numeric ID of the account publishing the review |
| `triggers[].review_feedback.bot_login` | string | — | Bot login without the leading @ |
| `triggers[].review_feedback.allowed_user_ids` | string[] | `[]` | Up to 256 quoted numeric user IDs. Empty allows all users. A nonempty list must include the actor and original author |
| `triggers[].review_feedback.analysis.mode` | enum | `rules_only` | Omit analysis to keep rule parsing. Choose `shadow` for a separate, non-publishing classification pass. |
| `triggers[].review_feedback.analysis.model_chain` | string | — | Required in shadow mode. Name an approved nonempty group under `llm.model_chain`. |
| `triggers[].review_feedback.analysis.daily_budget_usd` | number | — | Independent UTC daily limit per workspace. Shadow mode requires at least 0.000001 USD. |
| `triggers[].review_feedback.analysis.global_daily_budget_usd` | number | — | All feedback analysis in a namespace shares the lowest explicit UTC daily limit across enabled shadow triggers. Zero pauses calls. |
| `triggers[].user` | string | — | Literal P4 user (identifier, not sealed); mutually exclusive with `user_env` |
| `triggers[].ticket` | string | — | Literal P4 ticket; mutually exclusive with `ticket_env`; sealed when published to the database |
| `triggers[].password` | string | — | Literal P4/SVN password; mutually exclusive with `password_env`; sealed when published to the database |
| `triggers[].username` | string | — | Literal SVN username (identifier, not sealed); mutually exclusive with `username_env` |

Provider-specific fields (`webhook_secret_env`, `token_env`, `port`,
`user_env`, `password_env`, `depot_path`, `workspace`, `repository_url`) are
accepted via `passthrough` validation and documented under
[VCS providers](/en/integrations/vcs-providers/) and
[Authentication & secrets](/en/configuration/authentication/).

## `workspaces`

Narrative: [Configuration overview](/en/configuration/overview/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `workspaces.root` | string | — | Layout root for workspace instances; relative paths resolve against the server base directory. Default: `<baseDir>/workspaces` |
| `workspaces.cache.max_total_gb` | number > 0 | `50` | Max total workspace cache size in GB |
| `workspaces.cache.eviction` | enum | `lru` | Eviction policy: `lru`, `mru`, `ttl` |
| `workspaces.cache.ttl_days` | int > 0 | `30` | TTL in days for `ttl` eviction |
| `workspaces.defaults` | object | `{}` | Defaults merged into every instance (sandbox, review, agent, outputs, prompt, context_repositories) |
| `workspaces.defaults.sandbox` | object | — | Default sandbox config (see `agent.sandbox`) |
| `workspaces.defaults.review` | object | — | Default review config (see `review`) |
| `workspaces.defaults.model_chain` | string | inherit | Main-group override referencing `llm.model_chain` |
| `workspaces.defaults.triage_model_chain` | string | inherit | Lifecycle-group override; if absent at all layers, uses this workspace's main group |
| `workspaces.defaults.author_resolution_model_chain` | string | inherit | Identity group override over `llm.author_resolution_model_chain` |
| `workspaces.defaults.agent.default` | enum | — | Default execution mode for this workspace set; resolved per run through global → defaults → instance → route analysis (see note below) |
| `workspaces.defaults.agent.timeout_seconds` | int > 0 | — | Hard per-run timeout; on timeout the whole process tree is killed |
| `workspaces.defaults.agent.auto_approve` | boolean | — | Passed to the selected adapter; false removes automatic approval where supported |
| `workspaces.defaults.agent.context_compaction.auto` | boolean | — | Enable auto-compaction |
| `workspaces.defaults.agent.packages` | map | — | Inherited desired Pi package versions and update preferences |
| `workspaces.defaults.agent.plugins` | map | — | Inherited Pi package activation and resource policy |
| `workspaces.defaults.agent.packages.<id>.source` | string | — | npm source or source plus exact version or range |
| `workspaces.defaults.agent.packages.<id>.version` | string | — | Exact version, patch range with `~`, or compatible range with `^` |
| `workspaces.defaults.agent.packages.<id>.auto_update` | boolean | — | Allow the version owner to track allowed updates |
| `workspaces.defaults.agent.plugins.<id>.enabled` | boolean | — | Whether the package is eligible for activation |
| `workspaces.defaults.agent.plugins.<id>.phases` | enum[] | — | Allowed review phases. An empty list disables activation. |
| `workspaces.defaults.agent.plugins.<id>.resources.extensions` | string[] | — | Pi extension filters. An empty list disables extensions. |
| `workspaces.defaults.agent.plugins.<id>.resources.skills` | string[] | — | Pi skill filters |
| `workspaces.defaults.agent.plugins.<id>.resources.prompts` | string[] | — | Pi prompt-template filters |
| `workspaces.defaults.agent.plugins.<id>.resources.themes` | string[] | — | Pi theme filters |
| `workspaces.defaults.agent.context_compaction.threshold_percent` | int 1–100 | — | Compaction trigger threshold |
| `workspaces.defaults.agent.context_compaction.trigger_tokens` | int > 0 | — | Inherited absolute token threshold for the built-in Agent |
| `workspaces.defaults.agent.context_compaction.prune` | boolean | — | Prune compacted history |
| `workspaces.defaults.agent.web_search.enabled` | boolean | — | Enable the agent's built-in web search tool for reviews (omp `web_search.enabled`; kilo permission + activation env; opencode permission plus activation env on v1 or a config switch on v2; claude-code/copilot-cli CLI switch) |
| `workspaces.defaults.agent.web_search.providers` | string[] | — | Ordered providers: full omp chain; kilo accepts `exa`; opencode selects the first `exa`/`parallel` |
| `workspaces.defaults.agent.web_search.exclude` | string[] | — | Provider ids removed from the search chain → `providers.webSearchExclude` |
| `workspaces.defaults.agent.web_search.timeout_seconds` | int 1–300 | — | Per-provider transport timeout → `providers.webSearchTimeoutSeconds` |
| `workspaces.defaults.agent.web_search.credentials.<id>` | string \| object | — | Search credential id → host env var name (string) or `{ value }` literal; enabled adapters inject supported native env vars via `${VAR}` references, literals inject directly |
| `workspaces.defaults.agent.web_search.credentials.<id>.value` | string | — | Literal search credential (object form); sealed when published to the database |
| `workspaces.defaults.agent.web_search.searxng.endpoint` | string | — | SearXNG endpoint URL |
| `workspaces.defaults.agent.web_search.searxng.categories` | string | — | SearXNG categories filter |
| `workspaces.defaults.agent.web_search.searxng.engines` | string | — | SearXNG engines filter |
| `workspaces.defaults.agent.web_search.searxng.language` | string | — | SearXNG language filter |
| `workspaces.defaults.agent.web_search.searxng.safesearch` | int 0–2 | — | SearXNG safe-search level |
| `workspaces.defaults.outputs` | object | — | Default outputs (see `outputs` workspace fields) |
| `workspaces.defaults.prompt.base_system_prompt_file` | string | — | Custom base system prompt file (deployment-root-relative) |
| `workspaces.defaults.prompt.system_prompt` | string | — | Named reference into `prompts.system.<name>`; replaces the base prompt (wins over `base_system_prompt_file` and the built-in default) |
| `workspaces.defaults.prompt.extra_system_prompt` | string | — | Named reference into `prompts.system.<name>`; appended after the resolved base prompt |
| `workspaces.defaults.prompt.force_skills` | string[] | — | Skill names always activated, ignoring `Applies To` globs |
| `workspaces.defaults.context_repositories[].alias` | string | — | Path-safe alias (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, unique per workspace) |
| `workspaces.defaults.context_repositories[].kind` | enum | — | `git`, `p4`, `svn` |
| `workspaces.defaults.context_repositories[].url` | string | — | Git repository URL (required for `kind: git`) |
| `workspaces.defaults.context_repositories[].ref` | string | — | Git branch/tag pin |
| `workspaces.defaults.context_repositories[].token_env` | string | — | Env var name holding the git http(s) token |
| `workspaces.defaults.context_repositories[].token` | string | — | Literal git http(s) token; mutually exclusive with `token_env`; sealed when published to the database |
| `workspaces.defaults.context_repositories[].repository_url` | string | — | SVN repository URL (required for `kind: svn`) |
| `workspaces.defaults.context_repositories[].revision` | string \| int | — | Revision pin for svn/p4 |
| `workspaces.defaults.context_repositories[].port` | string | — | P4 port |
| `workspaces.defaults.context_repositories[].user_env` | string | — | Env var name holding the P4 user |
| `workspaces.defaults.context_repositories[].user` | string | — | Literal P4 user (identifier, not sealed); mutually exclusive with `user_env` |
| `workspaces.defaults.context_repositories[].ticket_env` | string | — | Env var name holding the P4 ticket |
| `workspaces.defaults.context_repositories[].ticket` | string | — | Literal P4 ticket; mutually exclusive with `ticket_env`; sealed when published to the database |
| `workspaces.defaults.context_repositories[].password_env` | string | — | Env var name holding the P4 password |
| `workspaces.defaults.context_repositories[].password` | string | — | Literal P4 password; mutually exclusive with `password_env`; sealed when published to the database |
| `workspaces.defaults.context_repositories[].depot_path` | string | — | P4 depot path (required for `kind: p4`) |
| `workspaces.defaults.context_repositories[].max_mb` | int > 0 | `512` | Per-repository post-materialization size cap in MB |
| `workspaces.instances` | map | `{}` | Per-workspace instances keyed by workspace id |
| `workspaces.instances.<id>.source_repo.trigger` | string | — | Trigger profile name |
| `workspaces.instances.<id>.source_repo.repo` | string | — | Repository reference |
| `workspaces.instances.<id>.match[]` | array | — | Multi-project match rules (OR-ed; fields within a rule are AND-ed). Mutually exclusive with `source_repo`. Admission-time matching is live for git webhooks (GitHub/GitLab/Gitea/Forgejo); P4/SVN use background routing receipts (see note below) |
| `workspaces.instances.<id>.match[].id` | string | — | Optional rule id; unique per definition |
| `workspaces.instances.<id>.match[].triggers` | string[] | — | Trigger profile names; every name must exist in `triggers[]` |
| `workspaces.instances.<id>.match[].source.<id>.exact` | string | — | Case-sensitive plain equality on the source field (`vcs`, `repo_ref`, `repository`, `namespace`, `project_key`, `branch`, or `ref`); exactly one of `exact` / `glob` / `regex` per matcher |
| `workspaces.instances.<id>.match[].source.<id>.glob` | string | — | Full-field glob; `*` crosses `/`, `?` matches one code point; no extglob/brace/class semantics |
| `workspaces.instances.<id>.match[].source.<id>.regex` | string | — | RE2 regex; substring match unless anchored with `^` / `$` |
| `workspaces.instances.<id>.match[].source.<id>.ignore_case` | boolean | — | Case folding for matching only; never rewrites identity |
| `workspaces.instances.<id>.work_path` | string | — | Handlebars path template (whitelisted AST: `segment`/`default`/`hash`/`lower` helpers only; output must be a relative `/` path). Requires `match`. Default: `{{workspace.id}}` |
| `workspaces.instances.<id>.enabled` | boolean | — | Enabled when omitted; `false` stops new admission while retaining existing snapshots |
| `workspaces.instances.<id>.model_chain` | string | inherit | Main-group override referencing `llm.model_chain` |
| `workspaces.instances.<id>.triage_model_chain` | string | inherit | Lifecycle-group override; if absent at all layers, uses this workspace's main group |
| `workspaces.instances.<id>.author_resolution_model_chain` | string | inherit | Identity group override over workspace defaults, then global identity group, then `llm.default_model_chain` |
| `workspaces.instances.<id>.agent.default` | enum | — | Execution mode override; selected per run through the merged workspace layers (see note below) |
| `workspaces.instances.<id>.agent.timeout_seconds` | int > 0 | — | Hard per-run timeout; on timeout the whole process tree is killed |
| `workspaces.instances.<id>.agent.auto_approve` | boolean | — | Passed to the selected adapter; false removes automatic approval where supported |
| `workspaces.instances.<id>.agent.context_compaction.auto` | boolean | — | Enable auto-compaction |
| `workspaces.instances.<id>.agent.packages` | map | — | Package policy overrides scoped to this workspace definition |
| `workspaces.instances.<id>.agent.plugins` | map | — | Plugin activation overrides scoped to this workspace definition |
| `workspaces.instances.<id>.agent.packages.<id>.source` | string | — | npm source or source plus exact version or range |
| `workspaces.instances.<id>.agent.packages.<id>.version` | string | — | Exact version, patch range with `~`, or compatible range with `^` |
| `workspaces.instances.<id>.agent.packages.<id>.auto_update` | boolean | — | Allow the version owner to track allowed updates |
| `workspaces.instances.<id>.agent.plugins.<id>.enabled` | boolean | — | Whether the package is eligible for activation |
| `workspaces.instances.<id>.agent.plugins.<id>.phases` | enum[] | — | Allowed review phases. An empty list disables activation. |
| `workspaces.instances.<id>.agent.plugins.<id>.resources.extensions` | string[] | — | Pi extension filters. An empty list disables extensions. |
| `workspaces.instances.<id>.agent.plugins.<id>.resources.skills` | string[] | — | Pi skill filters |
| `workspaces.instances.<id>.agent.plugins.<id>.resources.prompts` | string[] | — | Pi prompt-template filters |
| `workspaces.instances.<id>.agent.plugins.<id>.resources.themes` | string[] | — | Pi theme filters |
| `workspaces.instances.<id>.agent.context_compaction.threshold_percent` | int 1–100 | — | Compaction trigger threshold |
| `workspaces.instances.<id>.agent.context_compaction.trigger_tokens` | int > 0 | — | Workspace absolute token threshold for the built-in Agent |
| `workspaces.instances.<id>.agent.context_compaction.prune` | boolean | — | Prune compacted history |
| `workspaces.instances.<id>.agent.web_search.enabled` | boolean | — | Enable the agent's built-in web search tool for reviews (omp `web_search.enabled`; kilo permission + activation env; opencode permission plus activation env on v1 or a config switch on v2; claude-code/copilot-cli CLI switch) |
| `workspaces.instances.<id>.agent.web_search.providers` | string[] | — | Ordered providers: full omp chain; kilo accepts `exa`; opencode selects the first `exa`/`parallel` |
| `workspaces.instances.<id>.agent.web_search.exclude` | string[] | — | Provider ids removed from the search chain → `providers.webSearchExclude` |
| `workspaces.instances.<id>.agent.web_search.timeout_seconds` | int 1–300 | — | Per-provider transport timeout → `providers.webSearchTimeoutSeconds` |
| `workspaces.instances.<id>.agent.web_search.credentials.<id>` | string \| object | — | Search credential id → host env var name (string) or `{ value }` literal; enabled adapters inject supported native env vars via `${VAR}` references, literals inject directly |
| `workspaces.instances.<id>.agent.web_search.credentials.<id>.value` | string | — | Literal search credential (object form); sealed when published to the database |
| `workspaces.instances.<id>.agent.web_search.searxng.endpoint` | string | — | SearXNG endpoint URL |
| `workspaces.instances.<id>.agent.web_search.searxng.categories` | string | — | SearXNG categories filter |
| `workspaces.instances.<id>.agent.web_search.searxng.engines` | string | — | SearXNG engines filter |
| `workspaces.instances.<id>.agent.web_search.searxng.language` | string | — | SearXNG language filter |
| `workspaces.instances.<id>.agent.web_search.searxng.safesearch` | int 0–2 | — | SearXNG safe-search level |
| `workspaces.instances.<id>.review` | object | — | Review config override (see `review`) |
| `workspaces.instances.<id>.outputs` | object | — | Outputs override |
| `workspaces.instances.<id>.sandbox` | object | — | Sandbox override; deep-merged per run over global → defaults → instance (see note below) |
| `workspaces.instances.<id>.triage` | object | — | Issue triage override (Gitea/Forgejo only) |
| `workspaces.instances.<id>.prompt` | object | — | Prompt override (same shape as `workspaces.defaults.prompt`) |
| `workspaces.instances.<id>.context_repositories[].alias` | string | — | Path-safe alias (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, unique per workspace); names the mount path |
| `workspaces.instances.<id>.context_repositories[].kind` | enum | — | `git`, `p4`, `svn` |
| `workspaces.instances.<id>.context_repositories[].url` | string | — | Git repository URL (required for `kind: git`) |
| `workspaces.instances.<id>.context_repositories[].ref` | string | — | Git branch/tag pin (defaults to the remote default branch) |
| `workspaces.instances.<id>.context_repositories[].token_env` | string | — | Env var name holding the git http(s) token (injected via `http.extraHeader`, never written to disk) |
| `workspaces.instances.<id>.context_repositories[].token` | string | — | Literal git http(s) token; mutually exclusive with `token_env`; sealed when published to the database |
| `workspaces.instances.<id>.context_repositories[].repository_url` | string | — | SVN repository URL (required for `kind: svn`) |
| `workspaces.instances.<id>.context_repositories[].revision` | string \| int | — | Revision pin for svn/p4 (defaults to latest) |
| `workspaces.instances.<id>.context_repositories[].port` | string | — | P4 port (e.g. `ssl:p4.example.com:1666`) |
| `workspaces.instances.<id>.context_repositories[].user_env` | string | — | Env var name holding the P4 user |
| `workspaces.instances.<id>.context_repositories[].user` | string | — | Literal P4 user (identifier, not sealed); mutually exclusive with `user_env` |
| `workspaces.instances.<id>.context_repositories[].ticket_env` | string | — | Env var name holding the P4 ticket |
| `workspaces.instances.<id>.context_repositories[].ticket` | string | — | Literal P4 ticket; mutually exclusive with `ticket_env`; sealed when published to the database |
| `workspaces.instances.<id>.context_repositories[].password_env` | string | — | Env var name holding the P4 password (alternative to `ticket_env`) |
| `workspaces.instances.<id>.context_repositories[].password` | string | — | Literal P4 password; mutually exclusive with `password_env`; sealed when published to the database |
| `workspaces.instances.<id>.context_repositories[].depot_path` | string | — | P4 depot path (required for `kind: p4`, usually ending in `/...`) |
| `workspaces.instances.<id>.context_repositories[].max_mb` | int > 0 | `512` | Per-repository post-materialization size cap in MB; exceeding it fails and cleans up |
| `workspaces.instances.<id>.auth.api_key_env` | string | — | Per-workspace API key env var |
| `workspaces.instances.<id>.auth.api_key` | string | — | Literal per-workspace API key; mutually exclusive with `api_key_env`; sealed when published to the database |
| `workspaces.instances.<id>.auth.enabled` | boolean | `true` | Toggle per-workspace API key |

Workspace ids must not collide with the reserved keys `cache`, `defaults`,
`instances`. When an instance defines its own `context_repositories`, the list
replaces `workspaces.defaults` wholesale instead of merging per entry.

:::note[Multi-project matching and isolated directories]
GitHub/GitLab/Gitea/Forgejo verify credentials before matching. Source repository
and namespace preserve subgroup paths. No rule hit returns
`202 repository_not_configured`; multiple definition hits return
`202 ambiguous_route`. A hit pins its binding on the event and automatic-commit
receipt, together with full variables and per-field provenance. Execution reuses
that snapshot after configuration changes or restart. Reflection memory is keyed by instance ID.

P4/SVN match profiles persist a routing receipt before returning 202. Background
resolution intersects configured scopes with verified changed paths. Missing or
truncated path evidence retries; events outside configured scopes produce no
review. Frozen events replay without querying VCS again.

Matched instances use `workspaces.root/work_path/instance_id`, with each run's
source/agent/tmp/context-repos under `runs/<runId>/`. Cleanup follows the entire
review, including model fallback and follow-ups. Legacy cache paths stay intact;
match metadata caches use `.metadata/<hash>`. Every review creates its own sandbox.
HOME, USERPROFILE, APPDATA, XDG and temporary directories stay inside the run;
MCP children inherit these paths. Authentication uses configured environment
variables without copying host OAuth/auth stores. P4 client names include a hash
of the host and run directory. Instance templates take precedence, with read-only
fallback to `<workspaces.root>/<definition>/templates`. Operator `AGENTS.md` and
`.agents/skills` use the same policy directory; source instructions at the same
path and skills with the same name take precedence.

Templates allow only `segment/default/hash/lower`. Wrap `default` inside
`segment/hash` and provide a literal fallback; hash arguments are rejected.
Provider variables must exist for every matched trigger kind. Rendered paths
are limited to 4096 UTF-8 bytes and each segment to 255; Windows device names
(including extensions), reserved characters and trailing dots/spaces are rejected.
Git provider IDs and numbers are decimal strings, or null when absent. `p4.*`
comes from submitted changelist metadata and configured scopes; a stream requires
a changelist record, never the current client or a depot-path guess. `svn.*` uses
revision-pinned `svn info --xml` and commit metadata. URLs omit credentials;
project/branch require explicit `project_roots`. The three `manual.*` fields come
from trusted CLI input. `scheduled.*` remains unavailable without a trusted
scheduler; `event.*` is forbidden in paths. The variable catalog records type,
event applicability, acquisition stage, nullability and examples.
:::

::::note[Workspace-layer `agent.default` / `sandbox` resolve per run]
Each run selects its adapter and creates its own sandbox from the merged
global → `workspaces.defaults` → instance → matched route `analysis`
selection. The global `agent` section is the fallback when no workspace layer
sets a value (and for callers that bypass workspace resolution); workspace-layer
values are deep-merged per section, so an instance only needs to set the fields
it changes.
::::

## `outputs`

Narrative: [Output channels and routing](/en/configuration/outputs/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `outputs.template_engine` | enum | `handlebars` | Template engine. `eta` is accepted by the schema but unimplemented; only `handlebars` works |
| `outputs.templates.<id>` | string | — | Named Handlebars template document (markdown, optional frontmatter metadata; only the body is rendered), referenced by channel `templates.*` |
| `outputs.no_problems` | object | — | Global zero-problem policy |
| `outputs.no_problems.action` | enum | — | `publish`, `suppress`, or `publish_if_summary` |
| `outputs.channels[]` | array | `[]` | Output channel definitions |
| `outputs.channels[].name` | string | — | Channel name used in routes and template resolution |
| `outputs.channels[].kind` | string | — | Channel kind (free-form; constrained by the output registry) |
| `outputs.channels[].trigger` | string | — | Trigger name this channel is bound to |
| `outputs.channels[].mention_author` | boolean | — | `@`-mention the resolved commit author |
| `outputs.channels[].mention_fallback` | enum | — | `all` or `skip` when the author cannot be resolved |
| `outputs.channels[].no_problems` | object | — | Per-channel zero-problem policy |
| `outputs.channels[].commit_url_template` | string | — | Commit link template |
| `outputs.channels[].revision_url_template` | string | — | Revision link template |
| `outputs.channels[].change_url_template` | string | — | Changelist link template |
| `outputs.channels[].templates.problem` | string | — | Problem-template reference into `outputs.templates.<name>`; wins over workspace-directory and built-in lookup |
| `outputs.channels[].templates.summary` | string | — | Summary-template reference into `outputs.templates.<name>`; wins over workspace-directory and built-in lookup |
| `outputs.channels[].marker_prefix` | string | — | Managed-issue title prefix (default `[AICR]`) |
| `outputs.channels[].marker_label` | string | — | Hidden body marker scoping managed issues |
| `outputs.channels[].label_ids` | int[] | — | Gitea label IDs to attach |
| `outputs.channels[].labels` | string[] | — | GitHub label names to attach |
| `outputs.channels[].issue_mode` | enum | — | `per_problem`, `consolidated`, `per_commit` |
| `outputs.channels[].issue_link_card` | enum | — | Feishu/WeCom report content when the summary route also records a managed issue or PR/MR review and the IM message links to it: `brief` (default, headline + review target/repository + count + link), `titles` (adds one title line per problem), `full` (complete problem sections); `feishu_bot`/`feishu_app`/`wecom_bot`/`wecom_app` only |
| `outputs.channels[].image_connection` | string | — | Optional `im.connections` name of the same-tenant Feishu app used for `feishu_bot` diagram uploads. Webhooks without a connection use text. |
| `outputs.channels[].resolved_action` | enum | — | `none`, `close`, `mark_resolved`, `delete` (Gitea only) |
| `outputs.channels[].reopen_on_recurrence` | boolean | `false` | Reopen a verified, unchanged consolidated issue for the same PR or MR when a later commit reintroduces a resolved fingerprint. Requires `close` or `mark_resolved` and a stored closure receipt. |
| `outputs.channels[].assign_committer` | boolean | — | Assign the resolved review author to new managed issues (default `true`); email blacklist blocks API/pusher fallback; OWNERS remain independent |
| `outputs.channels[].owners_file` | string | — | Owners file path (default `OWNERS`) |
| `outputs.channels[].add_owners_as_assignees` | boolean | — | Add matched OWNERS entries as assignees |
| `outputs.channels[].severity_label_prefix` | string | — | Auto-create/attach a severity label such as `aicr:problem:high` |
| `outputs.channels[].severity_label_colors` | map | — | Severity-to-color map for auto-created labels |
| `outputs.channels[].review_mode` | enum | — | `auto`, `review`, `comment` |
| `outputs.channels[].review_event` | enum | — | `COMMENT` or `REQUEST_CHANGES` |
| `outputs.channels[].review_update_strategy` | enum | — | `always_new` or `update_existing` |
| `outputs.channels[].notify_feishu` | object | — | Issue-created Feishu notification (`webhook_url_env` or literal `webhook_url`, optional `secret_env`/literal `secret`) |
| `outputs.channels[].token` | string | — | Literal channel API token; mutually exclusive with `token_env`; sealed when published to the database |
| `outputs.channels[].webhook_url` | string | — | Literal bot webhook URL (feishu_bot/wecom_bot); mutually exclusive with `webhook_url_env`; sealed when published to the database |
| `outputs.channels[].secret` | string | — | Literal Feishu signing secret; mutually exclusive with `secret_env`; sealed when published to the database |
| `outputs.author_resolution` | object | — | `email_mappings` map, `email_blacklist` array and `directory_cache_ttl_seconds` |
| `outputs.author_resolution.directory_cache_ttl_seconds` | int | 43200 | Global member-directory cache duration, 0–604800 seconds; 0 disables reuse |
| `outputs.routes.default` | object | — | Default route applied when no rule matches |
| `outputs.routes.rules[]` | array | `[]` | Ordered routing rules |
| `outputs.routes.rules[].match.trigger` | string | — | Trigger name to match |
| `outputs.routes.rules[].match.repo_ref` | string | — | Exact, case-sensitive repository reference; combine with trigger and target kind. No glob or regex. Rules retain first-match order. |
| `outputs.routes.rules[].match.target_kind` | enum | — | Target kind (`pull_request`, `push`, `commit`, `issue`, `manual`, `scheduled`); `pr` is normalized to `pull_request`. GitLab MRs are reported as `pull_request`. |
| `outputs.routes.rules[].line_comments` | string[] | — | Channel names to receive line-comment output |
| `outputs.routes.rules[].summary` | string[] | — | Channel names to receive summary output |

### Feishu application channel fields

These fields apply to `feishu_app`; see the [IM bots guide](/en/integrations/im-bots/#feishu-custom-application).

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `outputs.channels[].app_id` | string | — | Required custom application ID |
| `outputs.channels[].app_secret` | string | — | Literal App Secret; sealed in database config; mutually exclusive with `app_secret_env` |
| `outputs.channels[].app_secret_env` | string | — | Environment variable holding the App Secret |
| `outputs.channels[].receive_id` | string | — | Required report recipient |
| `outputs.channels[].receive_id_type` | enum | — | `chat_id`, `open_id`, `user_id`, `union_id` or `email`; runtime default `chat_id` |
| `outputs.channels[].member_directory.chat_id` | string | — | Source group whose members form the identity directory |
| `outputs.channels[].member_directory.cache_ttl_seconds` | int | — | Directory cache duration, 0–604800 seconds; overrides `outputs.author_resolution.directory_cache_ttl_seconds`; runtime default 43200 (12h) |
| `outputs.channels[].user_mappings.<id>` | string | — | Exact author/workspace identifier to the application's `open_id` |
| `outputs.channels[].guess_author` | boolean | — | Runtime default true; permits workspace heuristics and dedicated model fallback after exact matching; `mention_author` separately enables notifications |

### Member directory sources and IM channel links

`member_directory` accepts the historical Feishu API form (`chat_id`, optionally
`cache_ttl_seconds`), an explicit `source: feishu_api` form with the same fields,
and a `source: file` form backed by a strict YAML/JSON member file. The supported
WeCom/Feishu channel kinds consume their corresponding directory and target
fields; see the [IM bots guide](/en/integrations/im-bots/). Named connections
are consumed by the application/Bot senders. Slack, Discord and Telegram require
named connections and exact destinations, and reject member-directory and
author-mapping fields.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `outputs.channels[].member_directory.source` | enum | — | `feishu_api` (explicit form of the historical directory) or `file` (external member directory); omitted means the legacy `{chat_id, cache_ttl_seconds}` form |
| `outputs.channels[].member_directory.path` | string | — | `file` only: member file path resolved against the config file's base directory, never the process working directory |
| `outputs.channels[].member_directory.directory_id` | string | — | `file` only: name of the directory inside the member file that this channel uses |
| `outputs.channels[].member_directory.identity_scope.kind` | enum | — | `file` only: identity namespace kind — `wecom_corp`, `feishu_app` or `feishu_tenant` |
| `outputs.channels[].member_directory.identity_scope.id` | string | — | `file` only: corp/app/tenant namespace id; equal ids in different scopes never merge |
| `outputs.channels[].member_directory.watch` | boolean | — | `file` only: runtime default `true`; `false` keeps only the periodic reload check |
| `outputs.channels[].member_directory.debounce_ms` | int 50–2000 | — | `file` only: watch debounce window; runtime default 300 |
| `outputs.channels[].member_directory.poll_interval_seconds` | int 5–300 | — | `file` only: periodic content-digest check interval; runtime default 30 |
| `outputs.channels[].member_directory.allowed_root` | string | — | `file` only: trusted root for real-path boundary checks; defaults to the config base directory |
| `outputs.channels[].author_mappings.<id>` | string | — | Exact author/workspace identifier to a file member key; mutually exclusive with `user_mappings` |
| `outputs.channels[].connection` | string | — | Reference into `im.connections`; required for `wecom_app`, `slack_app`, `discord_bot`, `telegram_bot`; replaces inline credentials on `feishu_app` |
| `outputs.channels[].target` | object | — | `wecom_app` only: `{kind: recipients, users/parties/tags}` or `{kind: appchat, chat_id}` — recipients lists and appchat targets are mutually exclusive |
| `outputs.channels[].target.kind` | enum | — | WeCom only: `recipients` or `appchat` |
| `outputs.channels[].target.users` | string[] | — | `recipients` only: up to 1000 exact user IDs; at least one recipient list must be non-empty |
| `outputs.channels[].target.parties` | string[] | — | `recipients` only: up to 100 department IDs |
| `outputs.channels[].target.tags` | string[] | — | `recipients` only: up to 100 tag IDs |
| `outputs.channels[].target.chat_id` | string | — | `appchat` only: exact application group ID |

## `im`

IM connections and command bindings ([IM bots guide](/en/integrations/im-bots/)).
Bindings are disabled by default. Enable the connection callback and an exact
binding to receive commands. `review` additionally requires a durable SQLite or
PostgreSQL store, database config snapshots and a ready worker. The three new
platforms use HTTP callbacks; their identities and credentials are listed below.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `im.connections.<id>` | object | — | Named connection map; connection ids match `[A-Za-z0-9][A-Za-z0-9_-]*`; `kind` selects `wecom_app` (`corp_id`, `agent_id`, `app_secret`/`app_secret_env`), `wecom_aibot` (`corp_id`; callback mode adds `callback` and an optional `aibot_id`, long-connection mode adds `aibot_id` plus `secret`/`secret_env`) or `feishu_app` (`app_id`, `app_secret`/`app_secret_env`, optional `base_url`, `tenant_key`), each with an optional `callback` (`enabled` defaults to false at runtime; WeCom `token`/`encoding_aes_key` and Feishu `verification_token`/`encrypt_key`, each as a literal or `*_env` pair that enabled callbacks must provide). Both `wecom_aibot` and `feishu_app` pick their receive mode by `callback.enabled`: `true` serves the event callback (`GET/POST /callbacks/im/<id>`); without an enabled callback the server dials out instead (WeCom needs `aibot_id`+`secret`, Feishu needs `app_id`+`app_secret` via the official SDK long connection) Additional kinds `slack_app`, `discord_bot`, `telegram_bot` use the HTTP-only credentials listed in the next section. |
| `im.connections.<id>.kind` | enum | — | `wecom_app`, `wecom_aibot`, `feishu_app`, `slack_app`, `discord_bot` or `telegram_bot` |
| `im.connections.<id>.enabled` | boolean | — | Runtime default true; false disables the connection |
| `im.connections.<id>.corp_id` | string | — | WeCom corporate identity domain; required for both WeCom kinds |
| `im.connections.<id>.agent_id` | positive int | — | Required WeCom application agent ID |
| `im.connections.<id>.app_secret` | string | — | WeCom/Feishu application secret; sealed on persistence; mutually exclusive with `app_secret_env` |
| `im.connections.<id>.app_secret_env` | string | — | WeCom/Feishu application secret environment reference; one of the credential pair is required |
| `im.connections.<id>.aibot_id` | string | — | WeCom API bot ID; required for long connection, optional for HTTP callback |
| `im.connections.<id>.secret` | string | — | WeCom API bot long-connection secret; sealed; mutually exclusive with `secret_env` |
| `im.connections.<id>.secret_env` | string | — | WeCom API bot long-connection secret environment reference |
| `im.connections.<id>.app_id` | string | — | Required Feishu or Slack application ID |
| `im.connections.<id>.base_url` | string | — | Feishu only: `https://open.feishu.cn` or `https://open.larksuite.com`; runtime default is the Feishu origin |
| `im.connections.<id>.tenant_key` | string | — | Feishu tenant identity; required when callbacks are enabled |
| `im.connections.<id>.callback.enabled` | boolean | — | Runtime default false; enabled callbacks require kind-specific verification credentials |
| `im.connections.<id>.callback.token` | string | — | WeCom callback verification token; sealed; mutually exclusive with `token_env` |
| `im.connections.<id>.callback.token_env` | string | — | WeCom callback verification token environment reference |
| `im.connections.<id>.callback.encoding_aes_key` | string | — | WeCom callback AES key; sealed; mutually exclusive with `encoding_aes_key_env` |
| `im.connections.<id>.callback.encoding_aes_key_env` | string | — | WeCom callback AES key environment reference |
| `im.connections.<id>.callback.verification_token` | string | — | Feishu callback verification token; sealed; mutually exclusive with `verification_token_env` |
| `im.connections.<id>.callback.verification_token_env` | string | — | Feishu callback verification token environment reference |
| `im.connections.<id>.callback.encrypt_key` | string | — | Feishu callback encryption key; sealed; mutually exclusive with `encrypt_key_env` |
| `im.connections.<id>.callback.encrypt_key_env` | string | — | Feishu callback encryption key environment reference |
| `im.command_bindings.<id>.enabled` | boolean | — | Runtime default false; disabled drafts can be saved; enabled review needs persistent snapshots and a ready worker |
| `im.command_bindings.<id>.connection` | string | — | Named reference into `im.connections`; enabling a binding requires an existing, enabled connection |
| `im.command_bindings.<id>.actors[]` | object | — | Matcher array; any hit authorizes. Scope matchers discriminate on `kind`: `any` (any authenticated actor), `wecom_department` (`recursive` defaults to true), `wecom_tag` (the role/user-group carrier), `wecom_position`, `wecom_extattr` (name+value custom field), `feishu_chat` (chat_id membership), `feishu_department`, `feishu_job_title`; matchers adapt to the connection's platform and resolve against server-side directory snapshots — a missing directory fails that dimension closed |
| `im.command_bindings.<id>.actors[].type` | enum | — | Exact principal: `wecom_userid`, `wecom_encrypted_userid`, `feishu_open_id`, `slack_user_id`, `discord_user_id`, `telegram_user_id`; identity namespace comes from the connection |
| `im.command_bindings.<id>.actors[].id` | string | — | Exact typed platform id; no fuzzy or directory-derived authorization |
| `im.command_bindings.<id>.actors[].expires_at` | string | — | RFC 3339 timestamp; an expired matcher (exact principals and `any` alike) stops matching on its own — the general temporary-authorization mechanism |
| `im.command_bindings.<id>.actors[].kind` | enum | — | Matcher discriminator; omitted for exact typed principals. Slack/Discord/Telegram accept `conversation_users` for authenticated command senders in configured groups/channels, without a member-directory query; private/broadcast contexts are rejected. Other directory scopes and `any` are unsupported on these platforms |
| `im.command_bindings.<id>.actors[].recursive` | boolean | — | `wecom_department` only: runtime default true, includes child departments |
| `im.command_bindings.<id>.actors[].value` | string | — | Exact position, custom-field value or job title for the corresponding scope matcher |
| `im.command_bindings.<id>.actors[].name` | string | — | `wecom_extattr` only: exact custom-field name |
| `im.command_bindings.<id>.actors[].chat_id` | string | — | `feishu_chat` only: group ID used for membership authorization |
| `im.command_bindings.<id>.conversations[]` | object | — | `app_direct` (WeCom/Feishu applications), `bot_direct` (WeCom API bot) or `group` with a non-empty `id`; kinds must match the connection protocol |
| `im.command_bindings.<id>.conversations[].kind` | enum | — | `app_direct`, `bot_direct`, `group` or `channel`; Slack/Discord use `channel`, Telegram uses `bot_direct` or `group` |
| `im.command_bindings.<id>.conversations[].id` | string | — | Exact group/channel ID; required for `group` and `channel`, absent for direct conversations |
| `im.command_bindings.<id>.allow_all_repositories` | boolean | — | Runtime default false; when enabled, repo aliases additionally resolve by exact workspace id or full repo name against observed projects (the projects table), applying to query and review commands |
| `im.command_bindings.<id>.commands` | enum[] | — | Unique subset of `help`, `chat-id`, `review`, `status`, `cancel`, `feedback` plus the query commands `projects`, `reviews`, `commits`, `prs`, `detail`, `prdetail`, `queue`, `running` |
| `im.command_bindings.<id>.repositories.<id>.workspace` | string | — | Repo alias target: workspace id, validated against routing/VCS scope at publish |
| `im.command_bindings.<id>.repositories.<id>.source_trigger` | string | — | Repo alias target: source trigger name, validated against routing/VCS scope at publish |
| `im.command_bindings.<id>.repositories.<id>.repo_ref` | string | — | Repo alias target: repository reference, validated against routing/VCS scope at publish |
| `im.command_bindings.<id>.report_policy` | enum | — | `workspace_routes` only; runtime default |

### Slack, Discord and Telegram connection fields

These kinds use Bot API output and HTTP callbacks; Slack also supports Socket Mode. See the
[Slack](/en/integrations/slack/), [Discord](/en/integrations/discord/) and
[Telegram](/en/integrations/telegram/) guides. Exact principal types are
`slack_user_id`, `discord_user_id`, `telegram_user_id`; conversation kinds are
`channel` (Slack/Discord), `group` or `bot_direct` (Telegram).
Supported commands are `help`, `chat-id`, `review`, `status` and `feedback`. Use explicit repository aliases.
Scope actors and `allow_all_repositories: true` are rejected.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `im.connections.<id>.team_id` | string | — | Slack workspace identity |
| `im.connections.<id>.bot_user_id` | string | — | Slack Bot user identity; Slack also requires `app_id` |
| `im.connections.<id>.feedback_messages` | boolean | `false` | Slack channel feedback and revisions. Requires message events and a `feedback` grant |
| `im.connections.<id>.application_id` | string | — | Discord application snowflake |
| `im.connections.<id>.guild_id` | string | — | Discord guild snowflake |
| `im.connections.<id>.bot_id` | string | — | Telegram Bot numeric ID; positive and no greater than `9007199254740991` |
| `im.connections.<id>.token` | string | — | Bot API credential; mutually exclusive with `token_env`; sealed on persistence |
| `im.connections.<id>.token_env` | string | — | Bot API credential environment reference |
| `im.connections.<id>.socket_mode.enabled` | boolean | — | Slack only; runtime default false; mutually exclusive with enabled HTTP callback |
| `im.connections.<id>.socket_mode.app_token` | string | — | Slack App-Level Token with connections:write; sealed on persistence; mutually exclusive with app_token_env |
| `im.connections.<id>.socket_mode.app_token_env` | string | — | App-Level Token environment reference; one credential required when Socket Mode is enabled |
| `im.connections.<id>.callback.signing_secret` | string | — | Slack HMAC secret; mutually exclusive with its `_env` reference; sealed |
| `im.connections.<id>.callback.signing_secret_env` | string | — | Slack signing secret reference |
| `im.connections.<id>.callback.public_key` | string | — | Discord Ed25519 key, 64 hex characters; public data |
| `im.connections.<id>.callback.secret_token` | string | — | Telegram webhook secret; mutually exclusive with its `_env` reference; sealed |
| `im.connections.<id>.callback.secret_token_env` | string | — | Telegram webhook secret reference |
| `outputs.channels[].channel_id` | string | — | Slack/Discord exact channel ID |
| `outputs.channels[].chat_id` | string | — | Telegram signed decimal chat ID, quoted; within `-9007199254740991` to `9007199254740991` |

Enabled connections require a token; enabled callbacks require their verification material.
Output channels require a matching `connection` and reject inline credentials, custom API origins,
directories, native mentions and thread/topic fields. File-only output is supported;
review commands additionally require a durable config snapshot and worker.

## `prompts`

Named system-prompt documents (markdown, optional frontmatter metadata; only the
body reaches the model). A workspace's `prompt.system_prompt` references one name
to replace the built-in base prompt; `prompt.extra_system_prompt` references one
to append after the base. The built-in base
(`prompts/system/code-reviewer.system.md`) is never stored; the management UI
offers it read-only with a "copy as new config" action.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `prompts.system.<id>` | string | — | Name → system-prompt document |

## `agent`

Narrative: [Agent and sandbox](/en/configuration/agent/).

Set `agent.default: builtin` for v2 deployments. The compatibility values in
the reference tables apply when reading earlier configuration revisions.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `agent.default` | enum | `builtin` | Built-in Pi SDK Agent |
| `agent.timeout_seconds` | int > 0 | `1800` | Hard timeout for one built-in Agent execution pass |
| `agent.review_progress_hints` | boolean | `true` | Suggest next steps after repeated reads or near a built-in review deadline |
| `agent.auto_approve` | boolean | `true` | Passed to the selected CLI adapter; false removes automatic approval where supported; unused by `native-llm` |
| `agent.sandbox` | object | `{}` | CLI sandbox backend; unused by `native-llm` |
| `agent.sandbox.kind` | enum | — | Sandbox kind (see enum table) |
| `agent.sandbox.engine` | enum | — | Container engine selection |
| `agent.sandbox.image` | string | — | Container image to use |
| `agent.context_compaction` | object | `{ auto: true, prune: true }` | Conversation-level auto-compaction injected into each agent |
| `agent.packages` | map | — | Desired versions keyed by canonical npm package name, with optional `source`, `version`, and `auto_update` |
| `agent.plugins` | map | — | Activation policy keyed by package name, with optional `enabled`, `phases`, and resource filters |
| `agent.packages.<id>.source` | string | — | npm source or source plus exact version or range |
| `agent.packages.<id>.version` | string | — | Exact version, patch range with `~`, or compatible range with `^` |
| `agent.packages.<id>.auto_update` | boolean | — | Allow the version owner to track allowed updates |
| `agent.plugins.<id>.enabled` | boolean | — | Whether the package is eligible for activation |
| `agent.plugins.<id>.phases` | enum[] | — | Allowed review phases. An empty list disables activation. |
| `agent.plugins.<id>.resources.extensions` | string[] | — | Pi extension filters. An empty list disables extensions. |
| `agent.plugins.<id>.resources.skills` | string[] | — | Pi skill filters |
| `agent.plugins.<id>.resources.prompts` | string[] | — | Pi prompt-template filters |
| `agent.plugins.<id>.resources.themes` | string[] | — | Pi theme filters |
| `agent.package_store` | object | — | Package check interval and non-decreasing retry delays in hours. |
| `agent.package_store.check_interval_hours` | int 6–168 | `24` | Check interval for movable packages. |
| `agent.package_store.retry_delays_hours` | int[] | `[24, 72]` | Long retry delays. The defaults allow three total attempts. |
| `agent.improvement_loop` | object | — | Post-task analysis for the built-in v2 DAG. Set `model_chain` and `knowledge_dir` to enable it. |
| `agent.improvement_loop.model_chain` | string | — | Named group in `llm.model_chain` for the diagnosis requests. The group needs known input and output price and token limits. |
| `agent.improvement_loop.knowledge_dir` | string | — | Host directory for Markdown indexes and issue cards. Relative paths resolve against the deployment base directory. Set this in global configuration. |
| `agent.improvement_loop.max_knowledge_mib` | integer | 256 | Combined UTF-8 library JSON limit in MiB per deployment namespace. Set a positive integer in global configuration. |
| `agent.context_compaction.auto` | boolean | `true` | Enable auto-compaction |
| `agent.context_compaction.threshold_percent` | int 1–100 | — | Compaction trigger threshold |
| `agent.context_compaction.trigger_tokens` | int > 0 | — | Absolute token threshold. The built-in Agent uses 262144 when omitted and also applies the percentage and model-window limits. |
| `agent.context_compaction.prune` | boolean | `true` | Prune compacted history |
| `agent.web_search` | object | `{ enabled: false }` | Built-in search tool control per agent (omp/kilo/opencode config-level, claude-code/copilot-cli switch-only, zoo/pi none); AICR always materializes the explicit switch |
| `agent.web_search.enabled` | boolean | `false` | Enable the agent's built-in web search tool for reviews (omp `web_search.enabled`; kilo permission + activation env; opencode permission plus activation env on v1 or a config switch on v2; claude-code/copilot-cli CLI switch) |
| `agent.web_search.providers` | string[] | `[]` | Ordered providers: full omp chain; kilo accepts `exa`; opencode selects the first `exa`/`parallel` |
| `agent.web_search.exclude` | string[] | `[]` | Provider ids removed from the search chain → `providers.webSearchExclude` |
| `agent.web_search.timeout_seconds` | int 1–300 | — | Per-provider transport timeout → `providers.webSearchTimeoutSeconds` |
| `agent.web_search.credentials` | map | `{}` | Search credential id → host env var name; enabled adapters inject supported native env vars via `${VAR}` references |
| `agent.web_search.searxng` | object | — | Self-hosted SearXNG settings (keeps queries inside your network) |
| `agent.web_search.searxng.endpoint` | string | — | SearXNG endpoint URL |
| `agent.web_search.searxng.categories` | string | — | SearXNG categories filter |
| `agent.web_search.searxng.engines` | string | — | SearXNG engines filter |
| `agent.web_search.searxng.language` | string | — | SearXNG language filter |
| `agent.web_search.searxng.safesearch` | int 0–2 | — | SearXNG safe-search level |

## `observability.review_metrics`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `observability.review_metrics.query_plan_sample_rate` | number | — | Probability from 0 to 1 of collecting query-plan diagnostics from a managed code search. Runtime default `0`. |
| `observability.review_metrics.retention_days` | number | — | Number of days to keep recorded code search activity. Accepts whole days from 1 to 365. Runtime default `30`. |
| `observability.review_metrics.cache_scan_interval_seconds` | integer | — | Run bounded search cache inventory every 60–3,600 seconds. Runtime default `3600`. |
| `observability.review_metrics.routing_window_hours` | integer | — | Export routing gauges over a rolling window of 1–168 hours. Runtime default `24`. |
| `observability.review_metrics.prometheus.enabled` | boolean | — | Add shared gauges to `/metrics`. Defaults to `false`. |
| `observability.review_metrics.prometheus.families` | array | — | Select `tgrep`, `routing`, or both. Both are selected by default. |
| `observability.review_metrics.prometheus.workspace_labels` | boolean | — | Add workspace labels to the authenticated `/api/admin/metrics/review` scrape. Defaults to `false`. |
| `observability.review_metrics.prometheus.workspace_allowlist` | array | — | Include up to 16 exact workspace IDs on the authenticated scrape. Defaults to empty. |
| `observability.review_metrics.otlp.enabled` | boolean | — | Push business metrics to the configured Collector. Defaults to `false`. |
| `observability.review_metrics.otlp.protocol` | enum | — | Metrics transport. Defaults to `http/protobuf`. |
| `observability.review_metrics.otlp.endpoint` | string | — | Full HTTPS receiver URL, such as `https://collector.example.org/v1/metrics`. HTTP is allowed on loopback. |
| `observability.review_metrics.otlp.headers.<id>.env` | string | — | Read a header value from an environment variable with a grant for the exact destination. |
| `observability.review_metrics.otlp.headers.<id>.value` | string | — | Literal header value. Pair it with `bound_endpoint` and leave `env` unset. Database overrides seal the value. |
| `observability.review_metrics.otlp.headers.<id>.bound_endpoint` | string | — | Exact effective receiver URL that authorizes use of a literal header. |
| `observability.review_metrics.otlp.families` | array | — | Select `tgrep`, `routing`, or both. Both are selected by default. |
| `observability.review_metrics.otlp.interval_seconds` | integer | — | Export interval from 15 to 3,600 seconds. Runtime default `60`. |
| `observability.review_metrics.otlp.timeout_seconds` | integer | — | HTTP deadline from 1 to 30 seconds. Runtime default `10`. |
| `observability.review_metrics.otlp.workspace_allowlist` | array | — | Include up to 16 exact workspace IDs in push exports. Defaults to empty. |

## `search.tgrep`

These server settings apply to indexed Git reviews. See [MCP tools](/en/integrations/mcp-tools/) for query options.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `search.tgrep.enabled` | boolean | `true` | Enable indexed code search when tgrep is installed. |
| `search.tgrep.incremental` | boolean | `true` | Choose full or incremental Git builds per repository based on recent build times. Use `false` to disable. Requires tgrep 1.2.7, Linux user and network namespaces, Landlock, and a supported local filesystem. AICR uses a full build when these requirements are unavailable. Restart the service to apply the value. |
| `search.tgrep.data_dir` | string | `<instanceRoot>/.tgrep-cache` | Optional server-local cache root. Relative paths resolve from the configuration base directory. |
| `search.tgrep.index_ttl_seconds` | int > 0 | `86400` | Maximum age for reusing a snapshot. The next review of that revision builds a fresh snapshot. |
| `search.tgrep.cleanup_after_days` | int > 0 | `7` | Idle retention for recent snapshots and the private build cache. Active reviews keep their snapshots. |
| `search.tgrep.build_timeout_seconds` | int > 0 | `600` | Time limit for one Git archive and tgrep index build. Reviews continue with VCS context when indexing fails. |

## `review`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `review.languages_auto_detect` | boolean | `true` | Auto-detect review languages |
| `review.include` | string[] | `["**/*"]` | Path globs: `*` stays within a directory; `**` spans zero or more directories |
| `review.exclude` | string[] | `["**/vendor/**", "**/*.min.js", "**/*.lock"]` | Glob patterns to exclude (applied after include) |
| `review.max_files` | int > 0 | `2000` | Max analyzed files per review; counts only files that pass the `review.include`/`exclude` filters — filter-passing paths beyond the cap are dropped with a visible truncation log, excluded files never count |
| `review.max_task_requests` | positive integer | unset | Cumulative requests on a built-in auto-commit run. Requires durable receipts. Includes classification, summaries, review and retries. |
| `review.max_task_tokens` | positive integer | unset | Stop before the next request when reported tokens reach the threshold. The final call can exceed it and missing usage cannot be measured. |
| `review.max_task_seconds` | 1–2147483 | unset | Built-in auto-commit analysis time. On recovery count from the first request, including delays. Publication recovery is separate. |
| `review.max_patch_bytes` | int > 0 | `20971520` | UTF-8 patch budget (20 MiB) over the analyzed diff only: files dropped by the review filters never count toward it; oversized analyzed patches are rejected before model calls and the rejection reason shows as a failed run in Recent Runs |
| `review.routing.enabled` | boolean | off | Enable classification before review dispatch. Workspaces and matching rules can override this setting. |
| `review.routing.strategy_name` | string | `tiered-review` | Name saved with each review routing decision for Admin statistics. |
| `review.routing.classifier_model_chain` | string | — | Nonempty `llm.model_chain` group for tool-free classification when host rules cannot already select the complex tier. Required when routing is enabled. |
| `review.routing.simple_model_chain` | string | — | Nonempty model group for changes classified as simple with complete evidence. Required when routing is enabled. |
| `review.routing.evaluation.enabled` | boolean | `true` when tiered routing is enabled | Store a versioned sampling decision and accept inline assessments from sampled, initially complex built-in reviews. |
| `review.routing.evaluation.sample_rate` | number | `1` | Primary evaluation probability for both initial tiers. Use a value from 0 to 1. For example, 0.25 samples 25%. |
| `review.routing.evaluation.simple_shadow_rate` | number | Inherits `sample_rate` | Optional override for sampling initially simple reviews for a complex-chain comparison. Range 0–1. |
| `review.routing.evaluation.complex_simple_replay_rate` | number | `0` | Independent probability from 0 to 1 of selecting an initially complex review for a simple-chain comparison. |
| `review.routing.evaluation.min_effective_samples_per_tier` | integer | `30` | Minimum effective sample size in each initially assigned tier with traffic before the dashboard shows a point estimate. |
| `review.routing.evaluation.shadow_daily_budget_usd` | number | `0` | UTC daily comparison budget in USD per workspace, shared by both comparison directions. Zero keeps inline assessments available with zero comparison requests. |
| `review.routing.evaluation.candidate_daily_budget_usd` | number or `"unlimited"` | `0` | Use `unlimited` to allow calls without a daily cost limit, including unpriced models. Separate UTC daily budget per workspace for candidate verification. Zero disables it. Requires evaluation, persistent storage and `AICR_CONFIG_SECRETS_KEY`. |
| `review.routing.evaluation.specialist_daily_budget_usd` | number or `"unlimited"` | `0` | Use `unlimited` to allow calls without a daily cost limit, including unpriced models. Independent UTC daily budget per workspace for specialist checks and verification. Zero disables them. Requires evaluation, persistent storage and `AICR_CONFIG_SECRETS_KEY`. |
| `review.routing.evaluation.specialist_timeout_seconds` | number | inherited | Seconds for each discovery or verification, including retries. Defaults to the effective `agent.timeout_seconds`. |
| `review.routing.evaluation.specialist_max_attempts` | number | inherited | Attempts including the first. Inherits provider, LLM, then queue settings. The queue default is 3. |
| `review.routing.evaluation.blind_audit_model_chain` | string | inherited | Existing model group for blind audits. Omit to inherit the final review chain. Each audit calls only its first model. |
| `review.routing.evaluation.blind_audit_enabled` | boolean | `false` | Enable independent AI sampling for completed reviews. Requires evaluation, a persistent store, `AICR_CONFIG_SECRETS_KEY` and a positive budget. |
| `review.routing.evaluation.blind_audit_sample_rate` | number | `0.1` | Fraction from 0 to 1, selected by workspace and run ID. |
| `review.routing.evaluation.blind_audit_daily_budget_usd` | number | `0` | Separate UTC daily budget per workspace, up to 1,000,000 USD. Zero disables requests. Requires prices and token limits. |
| `review.routing.evaluation.specialist_max_roles` | number | `4` | Maximum roles per batch, from 1 to 9. At most one additional verification per selected role. |
| `review.routing.evaluation.specialist_extended` | boolean | `false` | Allow access, deployment, memory safety, concurrency, compatibility, configuration and performance under the same specialist budget. |
| `review.routing.evaluation.candidate_context_enabled` | boolean | `false` | Let verification reuse explicitly cited lines already read in the current session. |
| `review.routing.evaluation.specialist_data_paths` | string[] | `[]` | Additional files or directories for recovery checks. Enter repository-relative paths without globs or trailing slashes. Up to 32 per layer, 256 characters each. Inherited paths remain active. |
| `review.routing.evaluation.shadow_max_concurrency` | integer | `1` | Concurrent comparisons per workspace across replicas sharing the business database. Range 1–32. |
| `review.routing.complex_model_chain` | string | effective primary model group | Model group for complex changes and classification fallbacks. |
| `review.routing.orchestration.enabled` | boolean | `false` | Admit read-only v2 long tasks from a fixed machine API source. |
| `review.routing.orchestration.strategy_name` | string | `score-based-dag` | Name saved with a newly admitted v2 long task. Hosted reviews use the built-in `fixed-review-dag` name. |
| `review.routing.orchestration.mode` | enum | `shadow` | Record only the accepted plan in `shadow`. Use `execute` to dispatch authorized nodes. |
| `review.routing.orchestration.max_parallel_nodes` | integer | `2` | Maximum leased nodes per run across replicas sharing its database. Range 1–8. |
| `review.routing.orchestration.stages.<id>.model_chain` | string | — | Stage override for planner, replan, verify, review or summary. The planner group is required when enabled. |
| `review.routing.orchestration.execution_tiers[].min_score` | integer | — | Unique inclusive minimum reasoning score from 0 to 100. The lowest threshold is the fallback. |
| `review.routing.orchestration.execution_tiers[].model_chain` | string | — | Nonempty named model group for an execution tier. |
| `review.routing.orchestration.memory.enabled` | boolean | `false` | Store verified conclusions as workspace-scoped file hints. |
| `review.routing.orchestration.memory.ttl_days` | integer | `30` | Hint lifetime in days. Range 1–90. |
| `review.incremental` | boolean | `true` | False adds complete head files, bounded by max_patch_bytes |
| `review.skip_lgtm` | boolean | `true` | Skip reviews that look clean |
| `review.output_language` | string | `zh-CN` | Output language for summaries |
| `review.commit_strategy` | enum | `aggregate` | Aggregate endpoints, labelled per-commit patches in one analysis, or head-only; rewritten history retains endpoint comparison |
| `review.log_thinking` | boolean | `true` | Log orchestrator thinking/execution traces (set `false` to silence) |
| `review.git.allow_deepen` | boolean | `false` | Allow `git fetch --deepen` for shallow clones |
| `review.labels.ignore` | string[] | `["aicr:ignore", "aicr-ignore"]` | Labels that skip review |
| `review.labels.auto_tag` | string | — | Fixed tag added when AICR starts |
| `review.labels.reviewed_tag` | string | — | Tag added when review completes |
| `review.problem_issue.max_recent_issues` | int 1–200 | `30` | Cap on recent open managed issues reconciled per run |
| `review.fetch_extra.max_bytes` | int > 0 | — | Total UTF-8 extra-context bytes per run, including concurrent requests |
| `review.fetch_extra.max_files` | int > 0 | — | Distinct extra-context paths per run |
| `review.fetch_extra.allow_paths` | string[] | — | Allowed path globs for extra-context fetch |
| `review.reflection.enabled` | boolean | `false` | Enable reflection memory |
| `review.reflection.mode` | enum | — | `off`, `light`, `thorough` |
| `review.reflection.memory.max_size_kb` | int > 0 | — | Max memory size in KB |
| `review.reflection.memory.max_entries` | int > 0 | — | Max memory entries |
| `review.reflection.memory.retention_days` | int > 0 | `90` | Memory TTL in days |
| `review.auto_commit.delay_seconds` | int 0–31536000 | `300` | First-receive delay before an automatic commit becomes due; `0` disables the wait |
| `review.auto_commit.queued_timeout_hours` | int 0–8760 | `72` | Maximum wait since admission for automatic entries/batches and IM requests; expired work closes with `queued_timeout` and IM notification; running work with a valid lease is preserved; `0` disables expiration |
| `review.auto_commit.schedule.timezone` | string | `UTC` | IANA timezone for the execution schedule |
| `review.auto_commit.schedule.rules[]` | object[] | — | Weekly rule groups (`days` weekday set + `windows` `HH:mm` ranges, union across groups); `rules: []` lifts all weekly limits |
| `review.auto_commit.exclude_sources[]` | object[] | — | Bot/CI source exclusion rules (`id`, `vcs`, `match` field matchers with exactly one of `glob`/`regex`); `[]` clears inherited rules |
| `review.exclude_branches` | string[] | — | Exact case-sensitive push branches and PR/MR target branches to ignore. Omit `refs/heads/`. The nearest list wins and `[]` clears inheritance. Exclusions override allowlists. Branchless events are unaffected. |
| `review.auto_commit.include_branches` | string[] | — | Exact, case-sensitive branch names without `refs/heads/` (no glob/regex); unlisted automatic pushes are ignored before receipt persistence, PR/MR/comment flows and branchless P4/SVN hooks are unaffected; nearest layer wins, `[]` accepts all branches |
| `review.pull_request.schedule.timezone` | string | `UTC` | IANA timezone for the PR/MR execution schedule |
| `review.pull_request.schedule.rules[]` | object[] | — | Weekly rule groups for PR/MR review (`days` weekday set + `windows` `HH:mm` ranges, union across groups); `rules: []` lifts all weekly limits; unset everywhere falls back to `review.auto_commit.schedule` |
| `review.pull_request.include_target_branches` | string[] | — | Exact, case-sensitive PR/MR target (base) branch names (no glob/regex); unlisted targets are ignored at reception, unknown targets are allowed, and push/issue/manual flows are unaffected; nearest layer wins, `[]` accepts all target branches |

## `review_api`

Machine credentials apply only to the versioned workspace review endpoints. Define them in trusted deployment configuration or in the dashboard's machine credential editor. Choose one credential source per token. Database values supplied inline are sealed at rest.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `review_api.enabled` | boolean | `false` | Enable the machine API and durable submission for configured Git, SVN, classic P4 depots, and P4 streams. |
| `review_api.tokens[].id` | string | — | Key ID, unique across the deployment. |
| `review_api.tokens[].principal` | string | — | Stable caller identity. Keep it when rotating keys for the same caller. |
| `review_api.tokens[].scopes` | string[] | — | One or both of `review:create` and `review:read`. |
| `review_api.tokens[].secret_env` | string | — | Environment variable holding the unpadded base64url encoding of 32 random bytes. |
| `review_api.tokens[].secret.value` | string | — | Inline credential value in the same encoding. |
| `review_api.tokens[].expires_at` | string | — | Optional expiration time with a UTC offset, in ISO 8601 format. |
| `review_api.tokens[].repo_refs` | string[] | — | Optional allowlist of exact configured repository references. |
| `review_api.tokens[].workspaces` | string[] | — | Workspace definition IDs, or `['*']` to grant across workspaces. |
| `workspaces.instances.<id>.review_api.tokens[].id` | string | — | Deployment-unique key ID bound to this workspace definition. |
| `workspaces.instances.<id>.review_api.tokens[].principal` | string | — | Stable caller identity within this workspace definition. |
| `workspaces.instances.<id>.review_api.tokens[].scopes` | string[] | — | One or both of `review:create` and `review:read`. |
| `workspaces.instances.<id>.review_api.tokens[].secret_env` | string | — | Environment variable holding the scoped credential. |
| `workspaces.instances.<id>.review_api.tokens[].secret.value` | string | — | Inline scoped credential value. |
| `workspaces.instances.<id>.review_api.tokens[].expires_at` | string | — | Optional expiration time with a UTC offset, in ISO 8601 format. |
| `workspaces.instances.<id>.review_api.tokens[].repo_refs` | string[] | — | Optional allowlist of exact repository references within this workspace. |
| `workspaces.instances.<id>.review_api.branches.<id>` | object | — | Trusted branch alias. Set exactly one of `svn_path`, `p4_depot`, and `p4_stream`. An Admin override replaces the alias map, and clearing the override restores the file configuration. |
| `workspaces.instances.<id>.review_api.branches.<id>.svn_path` | string | — | Relative directory inside the workspace's bound SVN source. |
| `workspaces.instances.<id>.review_api.branches.<id>.p4_depot` | string | — | Configured P4 depot subtree, with a final `/...` wildcard. |
| `workspaces.instances.<id>.review_api.branches.<id>.p4_stream` | string | — | Exact stream name within the authorized depot scope. Reviews pin the historical view and import limits. A numeric stream changelist requires a workspace bound to that exact stream. |

## `queue`

Narrative: [Queue and retry](/en/configuration/queue/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `queue.kind` | enum | `memory` | Queue backend: `memory`, `sqlite`, `redis`; `rabbitmq` is reserved (warns and falls back to `memory`) |
| `queue.sqlite.path` | string | `data/queue.sqlite` | SQLite queue DB path |
| `queue.sqlite.lock_ttl_seconds` | int > 0 | `300` | Stale-running job reclaim TTL |
| `queue.workers.concurrency` | int > 0 | `4` | Global worker concurrency |
| `queue.workers.per_workspace_concurrency` | int > 0 | `1` | Per-workspace concurrency cap |
| `queue.workers.lock_ttl_seconds` | int > 0 | `1800` | Reserved; lock expiry is configured by the queue backend |
| `queue.rate_limit.per_provider_rps` | map | — | Per-provider requests-per-second cap |
| `queue.retry.attempts` | int > 0 | `3` | Trigger-level retry attempts (legacy `max_attempts` normalized) |
| `queue.retry.backoff` | object | `exponential`, 5000→60000ms with jitter | `kind`, `base_ms`, `max_ms`, `jitter` |
| `queue.dead_letter.enabled` | boolean | — | Reserved — accepted by the schema but not consumed at runtime |
| `queue.dead_letter.max_age_hours` | int > 0 | — | Reserved — accepted by the schema but not consumed at runtime |

## `config_sources`

Dynamic configuration source switch (file-only by default). This section is
bootstrap-owned: the database can never edit it.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `config_sources.database.enabled` | boolean | `false` | Enable the database configuration source. When enabled, admissions adopt the durable config head and the admin config API can publish revisions; when disabled the process stays file-only. |
| `config_sources.database.backend` | enum | `storage` | `storage` rides `storage.database` (SQLite/PostgreSQL); `redis` reuses the `storage.cache.redis` connection declaration. |
| `config_sources.database.namespace` | string | `default` | Config namespace: 1–64 letters, digits, dots, underscores or hyphens; starts with a letter or digit. |
| `config_sources.runtime.refresh_interval_seconds` | int 1–3600 | `5` | Background generation refresh cadence. Not the admission consistency barrier: every webhook admission re-reads the durable head regardless. |
| `config_sources.secret_refs[].env` | string | — | Deployment-authorized environment variable name |
| `config_sources.secret_refs[].target` | string[] | — | Exact path tokens; entity IDs/names and context repository aliases replace array indices |
| `config_sources.secret_refs[].destinations.<id>` | unknown | — | Exact destination context, including kind, endpoints and linked trigger destination; see example/config.yaml |

## `storage`

Narrative: [Storage](/en/configuration/storage/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `storage.database.kind` | enum | `sqlite` | Database backend (`sqlite` or `postgres`) |
| `storage.database.sqlite.path` | string | `/app/data/aicr.sqlite` | SQLite DB path |
| `storage.database.postgres.url_env` | string | — | Postgres connection-string env var |
| `storage.database.migrate` | enum | `auto` | Startup schema-migration mode (`auto` applies, `verify` checks config and business schemas) |
| `storage.cache.kind` | enum | `memory` | Cache backend |
| `storage.cache.redis.url_env` | string | — | Redis connection-string env var |
| `storage.cache.ttl_seconds` | int > 0 | — | Cache TTL |
| `storage.object.kind` | enum | `filesystem` | Object storage backend |
| `storage.object.filesystem.root` | string | `/app/data/objects` | Filesystem object root |
| `storage.object.s3.endpoint_url_env` | string | — | S3-compatible endpoint env var (AWS S3, MinIO, RustFS) |
| `storage.object.s3.bucket` | string | — | Bucket name |
| `storage.object.s3.region_env` | string | — | Region env var |
| `storage.object.s3.access_key_id_env` | string | — | Access key id env var |
| `storage.object.s3.secret_access_key_env` | string | — | Secret access key env var |
| `storage.object.s3.force_path_style` | boolean | — | Use path-style addressing (MinIO/RustFS) |
| `storage.retention.deleted_project_grace_days` | int ≥ 0 | `30` | Soft-deleted project grace period before hard delete |
| `storage.retention.recent_runs.max_count` | int 1–1000000 | `2000` | Most recent run details to retain; aggregate statistics remain available |
| `storage.retention.recent_runs.max_age_months` | int 1–1200 | `6` | Maximum age of run details in UTC calendar months, from start time |
| `storage.retention.events.max_count` | int 1–1000000 | `2000` | Most recent received events to retain |
| `storage.retention.events.max_age_months` | int 1–1200 | `6` | Maximum age of events in UTC calendar months, from receipt time |
| `storage.retention.queue.max_count` | int 1–1000000 | `1000` | Most recent terminal automatic-commit batches to retain; active and retrying work is protected |
| `storage.retention.queue.max_age_months` | int 1–1200 | `6` | Maximum age of terminal batch history in UTC calendar months, from creation time |

## `compression`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `compression.trigger_tokens` | int > 0 | derived from the model, see below | Token threshold that triggers diff compression |
| `compression.max_input_ratio` | number 0–1 | `0.6` | Max input ratio before compression |
| `compression.summarize_model_role` | string | `light` | Model role used for summarize stage (`light`/`heavy`/`any`) |
| `compression.keep_hunks_top_k` | int > 0 | `30` | Number of highest-risk hunks to keep verbatim |
| `compression.context_lines` | int > 0 | `5` | Context lines retained around kept hunks |
| `compression.per_model_overrides` | map | — | Per-model `trigger_tokens` overrides |

When `compression` is omitted, bootstrap derives a default
`trigger_tokens = min(131072, max(8192, floor(contextWindow × 0.6)))` from the
review model's context window.

## `server`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `server.port` | int > 0 | `8080` | HTTP listen port |
| `server.hostname` | string | `0.0.0.0` | Listen hostname |
| `server.trust_proxy` | boolean \| enum \| string[] | `false` | Trust proxy setting (`loopback`/`linklocal`/`uniquelocal` or CIDR list) |
| `server.base_url` | string | — | External base URL |
| `server.path_prefix` | string | — | URL path prefix (reverse-proxy subpath) |
| `server.auth.api_key_env` | string | — | Global API key env var (protects `/triggers/*`) |
| `server.auth.api_key` | string | — | Literal global API key; mutually exclusive with `api_key_env` (literal wins) |
| `server.auth.enabled` | boolean | `true` | Toggle global API key |

## `admin`

Narrative: [Dashboard and logs](/en/start/dashboard/).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `admin.username_env` | string | `AICR_ADMIN_USERNAME` | Admin username env var |
| `admin.password_env` | string | `AICR_ADMIN_PASSWORD` | Admin password env var |
| `admin.password_hash_env` | string | — | Admin password hash env var (`sha256:<hex>`); takes precedence over `password_env` |
| `admin.password` | string | — | Literal admin password; mutually exclusive with `password_env` (literal wins) |
| `admin.password_hash` | string | — | Literal admin password hash (`sha256:<hex>`); mutually exclusive with `password_hash_env` |
| `admin.session_ttl_seconds` | int > 0 | `86400` | Session TTL in seconds (not minutes) |
