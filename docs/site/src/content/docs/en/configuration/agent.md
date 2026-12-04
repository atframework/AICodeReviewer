---
title: Agent and Sandbox
description: Choose an agent CLI or AICR's direct LLM mode, then configure CLI timeouts, compaction, and sandboxing.
---

AICodeReviewer runs an external agent CLI (Kilo Code by default) inside a
sandbox, or calls its configured LLM directly with `native-llm`. The `agent`
namespace selects the execution mode. Timeout, auto-approval, context compaction,
web search, and sandbox settings apply to CLI runs.

```yaml
agent:
  default: kilo
  timeout_seconds: 1800
  auto_approve: true
  context_compaction:
    auto: true
    prune: true
  web_search:
    enabled: false
  sandbox: {} # unset kind = auto-detect with native fallback
```

## `agent.default` — execution mode

| Value | Behavior |
| --- | --- |
| `kilo` (default) | Kilo Code. The supported default path. |
| `opencode` | opencode adapter. Set only when validating that adapter. |
| `zoo` | Zoo Code adapter. Set only when validating that adapter. |
| `copilot-cli` | GitHub Copilot CLI adapter. |
| `claude-code` | Claude Code adapter. |
| `pi` | pi (`@earendil-works/pi-coding-agent`) adapter. Requires catalog-supplied `context_window` / `max_output_tokens`. |
| `oh-my-pi` | oh-my-pi (`omp`, pi fork) adapter. Same model-metadata requirements as `pi`. |
| `native-llm` | AICR calls the configured LLM through its gateway without launching an agent CLI. |
| `builtin` | Embedded Pi SDK pilot. Uses the AICR worker and host-mediated review tools. Requires a known context window and output limit. |

:::note[Stick with the default]
`kilo` is the validated default. Switch to another CLI kind when validating
that adapter. The `pi` and `oh-my-pi` adapters support the
provider kinds `openai_compatible`, `ollama`, `anthropic`, and
`google_ai_studio`, and both require the model's context window and output-token
limit — enable `llm.model_catalog` (or set overrides) before using them. The
runtime image built from `deploy/Dockerfile` ships pinned Kilo and `omp` CLIs,
which covers the native sandbox inside that image; any other sandbox image needs
the matching CLI preinstalled (the binaries are on the sandbox command allowlist
by default).
:::

The `builtin` pilot accepts streaming chat endpoints for `openai_compatible`,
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

Set `agent.plugins.pi-lens.enabled: true` globally or in a workspace to offer
`aicr_read_structure` on explicitly enabled reviews of a fixed Git commit. It
reads a named symbol or the structure around a line in eligible changed files.
The worker gets a bounded source copy and caps each excerpt. It runs without
language-server installation, background indexing, or source edits. Use the
AICR context tools for other files and VCS providers.

`native-llm` uses the same model route, review prompt, diff compression, and
structured-output parsing as the direct-LLM fallback. It does not launch a
sandbox or materialize a CLI runtime bundle. The model receives the prepared
prompt and cannot inspect mounted files, invoke MCP tools, run skills, or request
more context through agent tools. Auxiliary context repositories are skipped.
Choose this mode when the review can be completed from the prepared prompt.

The selected mode, timeout, approval, compaction and web-search settings merge
global → workspace defaults → instance → route analysis for each task. Arrays replace
inherited lists; nested search credentials merge by key and remain subject to deployment
purpose grants. Unsupported CLI adapter capabilities appear in the CLI runtime manifest.
Repository-owned configuration can select `agent.default`; it cannot increase approval,
search credential or sandbox permissions.

Every CLI review creates an independent sandbox. HOME, USERPROFILE, APPDATA, XDG and
temporary directories belong to that run; MCP children inherit the same paths.
Supply authentication through configured environment variables. The runtime does
not copy developer OAuth/auth stores. Operator templates and `.agents/skills`
can fall back read-only to the definition's legacy policy directory; see the
[configuration field reference](/en/reference/config-fields/).

## `agent.timeout_seconds` — hard per-run cap

```yaml
agent:
  timeout_seconds: 1800  # the default; lower it for small-PR environments
```

This is a **hard cap on a single CLI agent pass**; it does not limit a
`native-llm` gateway request. When the timeout fires, the
sandbox kills the **whole process tree** — the agent binary plus every worker
subprocess it spawned, including workers that `setsid` into their own session.
A run therefore cannot overrun by leaving orphaned workers behind.

Two things to keep in mind:

- **The orchestrator may run several passes** (initial review, context-repair,
  direct-LLM fallback), so the wall-clock time of a single review can be a few
  times this value. Set it comfortably above the slowest expected single pass.
- **The "death-spiral" pitfall**: if you set this too low for your typical diff
  size, every pass gets killed mid-work, the orchestrator retries, and you pay
  for partial work that never completes. Raise the value for large PRs rather
  than relying on retries.

## `agent.auto_approve`

```yaml
agent:
  auto_approve: true
```

The orchestrator passes the resolved value to the adapter's command builder.
Setting `false` removes automatic approval where that CLI supports it; unattended
runs may then stop for CLI approval. This field does not add an interactive approval UI.

## `agent.context_compaction` — runtime-side history compaction

Long reviews (large diffs, many tool calls) can exceed the model's context
window before finishing. When enabled, AICodeReviewer injects each agent CLI's
**native** compaction settings so the agent summarizes its own conversation
history before hitting the limit. This **complements** (does not replace) the
top-level `compression` diff-summarization, which runs earlier in the pipeline.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `auto` | bool | `true` | Enable auto-compaction in supported agent runtimes. |
| `threshold_percent` | int (1–100) | `75` for `builtin` | Context-window percentage for supported agents. |
| `trigger_tokens` | positive int | `262144` for `builtin` | Absolute cap. The embedded worker starts compaction at the lowest of this cap, the percentage limit and the model window. |
| `prune` | bool | `true` | Prune old tool outputs between turns (Kilo; opencode v1 only — v2 ignores it). |

```yaml
agent:
  context_compaction:
    auto: true
    threshold_percent: 80   # Kilo: compact at 80% of the context window
    prune: true
```

### Per-adapter injection

Each agent CLI receives compaction config in its own format:

| Agent | Where it lands |
| --- | --- |
| Built-in | Pi SDK in-memory settings, derived from the effective workspace policy and the pinned model window. |
| Kilo | `compaction.{auto,threshold_percent,prune}` in `kilo.json`. |
| opencode | `compaction.{auto,prune}` in `opencode.json` (working-directory root). `prune` is written for v1 only; v2 drops it. |
| Zoo | `autoCondenseContext` / `condenseContextPercentThreshold` in `.roo/settings.json`. |
| Claude Code | Auto-compacts by default (delegated; no config injected). |
| Copilot CLI | Not applicable (no context-management surface). |
| pi | `compaction.enabled` in `settings.json` (pi has no threshold/prune fields; those stay delegated to pi defaults). |
| oh-my-pi | `compaction.enabled` plus `compaction.thresholdPercent` in `config.yml`. |

:::caution[Kilo needs a known context window]
Kilo only auto-compacts when the model's `contextWindow` is known, so
`threshold_percent` has something to measure against. Either:

- enable `llm.model_catalog` so the window is resolved from models.dev, **or**
- set `context_window` (and ideally `max_output_tokens`) in
  `llm.model_catalog.overrides` for the model.

Without a known window, Kilo compaction silently stays inactive. See
[LLM Providers and Models](/en/configuration/llm/) for the catalog and override
fields.
:::

## `agent.web_search` — agent web search control

omp ships a built-in `web_search` tool and enables it by default; kilo,
opencode, claude-code, and copilot-cli likewise ship built-in search tools that
auto-approval leaves reachable. AICR always materializes the explicit switch
(the section defaults to `false`), so reviews stay hermetic unless an operator
opts in. Enabling it lets the agent send review-context queries — code
snippets, symbols, error text — to the configured search engines, which makes
this a data-governance decision, not just a feature toggle.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | Materialize the agent-native allow/deny switch; omp itself defaults `web_search.enabled` to `true`. |
| `providers` | string array | `[]` | omp uses the full ordered chain; kilo accepts only `exa`; opencode selects the first `exa`/`parallel` entry. |
| `exclude` | string array | `[]` | Provider ids removed from the chain → `providers.webSearchExclude`. |
| `timeout_seconds` | int (1–300) | – | Per-provider transport timeout → `providers.webSearchTimeoutSeconds` (omp default 60). |
| `credentials.<provider>` | string | – | Env var name holding that provider's credential on the AICR host; only enabled adapters inject the native env var via a `${VAR}` reference. |
| `searxng.endpoint` | string | – | Self-hosted SearXNG endpoint (keeps queries inside your network). |
| `searxng.categories` / `searxng.engines` / `searxng.language` | string | – | Optional SearXNG result filters. |
| `searxng.safesearch` | int (0–2) | – | SearXNG safe-search level. |

```yaml
agent:
  web_search:
    enabled: true
    providers: ["tavily", "duckduckgo"]
    exclude: ["google", "ecosia", "mojeek"]   # browser-backed scrapers
    timeout_seconds: 30
    credentials:
      tavily: AICR_SEARCH_TAVILY_KEY           # -> TAVILY_API_KEY=${AICR_SEARCH_TAVILY_KEY}
      searxng_basic_username: AICR_SEARCH_SEARXNG_USERNAME
      searxng_basic_password: AICR_SEARCH_SEARXNG_PASSWORD
    searxng:
      endpoint: https://searxng.internal:8080
      language: en
```

The `credentials` keys are limited to providers with a verified
omp-native env var: `tavily`, `brave`, `exa`, `jina`, `kagi`, `parallel`,
`kimi`, `perplexity`, `zai`, `xai`, `anthropic` (search-only key, independent
of the chat key), `tinyfish`, `firecrawl`, `searxng_token`,
`searxng_basic_username`, and `searxng_basic_password`. OAuth-stored
providers (gemini/codex/perplexity OAuth) cannot authenticate inside the
ephemeral per-run agent directory and are unsupported.

Credential-free scrapers (`duckduckgo`, `startpage`) work without keys;
browser-backed ones (`google`, `ecosia`, `mojeek`) attempt a Chromium download
on first use, which fails in locked-down containers and burns provider timeout —
prefer excluding them.

### Per-agent mapping

oh-my-pi has the richest surface; the other agents map what their CLI exposes
and ignore the rest with a startup warning plus a manifest audit entry:

| Agent | Switch | Providers / credentials | Manifest mode |
| --- | --- | --- | --- |
| builtin | `agent.web_search.enabled` | Brave, Exa, Tavily, SearXNG. Requests and credentials stay on the host. | `injected` |
| oh-my-pi | `web_search.enabled` in `config.yml` | Full provider chain, 16 credential env names, SearXNG | `injected` |
| kilo | `permission.websearch: allow/deny` in `kilo.json` + `KILO_ENABLE_EXA` activation env | Exa only (`credentials.exa` → `EXA_API_KEY`) | `injected` |
| opencode | v1: `permission.websearch` in `opencode.json` + activation and `OPENCODE_WEBSEARCH_PROVIDER` env. v2: `permission.websearch` plus the config `websearch` switch (`false`, or `{ provider }`), because v2 offers the tool without any activation env | First listed Exa or Parallel provider; only its credential is injected | `injected` |
| claude-code | `--disallowedTools WebSearch` when disabled | None (Anthropic-owned backend) | `delegated` |
| copilot-cli | `--excluded-tools=web_search,web_fetch` when disabled | None (Copilot subscription backend) | `delegated` |
| zoo / pi | — | No built-in search tool | `not_applicable` |

kilo, claude-code, and copilot-cli run with auto-approval, so their built-in
search tools are otherwise reachable by default; the explicit deny switch is
what keeps reviews hermetic. A single global `agent.web_search` block can serve
mixed workspaces — unsupported provider ids and fields are skipped with a
warning instead of failing the run. Disabled runs receive no search credential
env vars.

For the embedded agent, set `searxng.endpoint` to an HTTPS base URL or a
loopback HTTP URL, and enable JSON output on the server. A base path is
supported. The host sends requests to its `/search` API and rejects redirects.
Use `credentials.searxng_token` or both Basic credential fields when the
reverse proxy requires authentication. Selecting a new endpoint in a narrower
scope clears inherited SearXNG credentials. Enter that endpoint and its key in
YAML or in **Admin → Workspaces → View → Workspace web search overrides**.
File-owned workspace SearXNG overrides require database config format 4.

Independent of web search, kilo reviews never read the developer's global kilo
state: AICR redirects `XDG_CONFIG_HOME`/`XDG_DATA_HOME` into the per-run bundle,
so an unrecognized key in a host `~/.config/kilo` config or a stale session
database from another kilo version cannot break a run.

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
