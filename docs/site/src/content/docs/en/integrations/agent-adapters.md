---
title: Agent adapters
description: The supported agent CLIs and how AICR translates models, instructions, and MCP tools into each one's runtime bundle.
---

AICR does code reasoning through external agent CLIs or its built-in
`native-llm` direct-LLM mode. Each CLI kind is wrapped by an `AgentAdapter` that turns
AICR's provider-neutral model spec into the agent's native configuration. The
adapter also materializes an isolated runtime bundle per run, so AICR never
mutates your global agent CLI config directory.

For the config fields referenced here, see
[Agent and sandbox](/en/configuration/agent/). For the MCP tools the agent
calls back into, see [MCP tools](/en/integrations/mcp-tools/).

## How a runtime bundle is materialized

For every CLI agent run, AICR writes a complete, isolated bundle into the run's
`agent/` directory and runs the agent with that directory as its config root.
The bundle contains:

- The LLM provider/model configuration, translated to the agent's native
  format.
- The MCP configuration pointing at the local `aicr-output` server, wired
  through the agent's native MCP surface (config file or CLI flags).
- A combined `AGENTS.md` with the effective repository instructions — the one
  instruction file every supported CLI discovers natively.
- Activated skills in the canonical Agent Skills layout
  (`.agents/skills/<name>/SKILL.md`), plus adapter-native copies where the CLI
  needs a different root.
- Environment-variable injection.
- A `manifest.json` recording exactly what was injected, what was delegated
  to the tool's native catalog, what was downgraded, and which native
  surfaces (instructions/skills/MCP) were wired — so capability gaps are
  auditable rather than silently dropped.

The orchestrator calls `materializeRuntimeBundle` once per CLI run instead of
mutating any global config. Each adapter then translates the bundle into its
own file layout (for example Kilo's `kilo.json`, opencode's `opencode.json`,
Zoo Code's `.roo/`).

## Native surface wiring

Instructions, skills, and the `aicr-output` MCP server are wired into each
agent's native discovery surfaces; the run manifest records the wiring under
`nativeSurfaces`:

| Surface | kilo | opencode | claude-code | copilot-cli | zoo | pi | oh-my-pi |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Instructions | `AGENTS.md` (auto-loaded) | `AGENTS.md` (v2 also mirrored to `XDG_CONFIG_HOME/opencode/AGENTS.md`) | `AGENTS.md` via `CLAUDE.md` `@AGENTS.md` import | `AGENTS.md` (auto-loaded) | `AGENTS.md` | `AGENTS.md` (auto-loaded) | `AGENTS.md` (auto-loaded) |
| Skills | `kilo.json` `skills.paths` → `.agents/skills` | `.agents/skills/<name>/SKILL.md` + `permission.skill` allow (v2 adds `opencode.json` `skills`) | `.claude/skills/<name>/SKILL.md` | `.agents/skills/<name>/SKILL.md` | `.agents/skills/<name>/SKILL.md` (resource) | `.agents/skills/<name>/SKILL.md` (requires `--approve`) | `.agents/skills/<name>/SKILL.md` |
| `aicr-output` MCP | `kilo.json` `mcp` | `opencode.json` `mcp` | `--mcp-config` + `--strict-mcp-config` CLI flags | `--additional-mcp-config` CLI flag | none (prompt-only) | generated extension `.pi-agent/extensions/aicr-output.ts` (pi has no built-in MCP) | `$PI_CODING_AGENT_DIR/mcp.json` |

The MCP output-state file path is pinned via `AICR_OUTPUT_STATE_PATH` in the
server environment, so the orchestrator reliably collects reported problems
and summaries regardless of which working directory the host CLI spawns MCP
servers with. For pi and oh-my-pi, the orchestrator likewise injects
`PI_CODING_AGENT_DIR` with the sandbox-visible config directory
(`.pi-agent` / `.omp-agent` under the run's `agent/` dir).

## ModelSpec translation

AICR holds a single provider-neutral `ModelSpec` (context window, max
input/output tokens, capability flags, pricing, reasoning effort, etc.).
Each adapter translates `ModelSpec` plus the optional `thinkingLevel` into
the provider-native fields the agent CLI expects (Azure, Vertex, Bedrock,
OpenAI-compatible, Anthropic, Gemini, etc.).

When the [model catalog](/en/configuration/llm/) is enabled, AICR enriches
`ModelSpec` from models.dev before translation. Explicit values you write in
`llm.providers[]` and `model_catalog.overrides` always win over catalog data;
missing fields are never fabricated.

## Capability downgrade

When an adapter cannot express a capability natively, it does **not** silently
drop it. Instead the runtime bundle `manifest.json` records the downgrade
mode for that capability:

- `injected` — AICR wrote the value into the agent's native config.
- `delegated` — the agent CLI resolves it from its own built-in catalog.
- `not_applicable` — the agent has no surface for this capability.

This makes every model-translation decision auditable from the run snapshot.

## Supported agent kinds

### `kilo` (Kilo Code)

The primary deployment-test agent. AICR materializes Kilo's `kilo.json` with
the LLM provider config, the local stdio `aicr-output` MCP server, skills,
instructions, and `compaction.{auto,threshold_percent,prune}` conversation
settings.

Kilo does not read models.dev, so for OpenAI-compatible custom providers AICR
injects `contextWindow`, `maxTokens`, `supportsImages`,
`supportsComputerUse`, `supportsPromptCache`, and per-million-token pricing
into the model info block.

:::caution[Kilo compaction needs a context window]
Kilo only auto-compacts for models that declare a `contextWindow`. If the
model catalog is disabled and no `context_window` override is set, Kilo
silently skips compaction and large PRs overflow. **Always enable
`llm.model_catalog` or set `context_window` in overrides.** See
[Troubleshooting](/en/troubleshooting/).
:::

### `opencode`

opencode resolves known providers from models.dev natively. For custom
`@ai-sdk/openai-compatible` providers that opencode cannot resolve, AICR puts
models under `provider.<provider-id>.models.<model-id>` and injects complete
schema-valid `limit`/`cost` pairs plus supported model capabilities. Injection
is skipped when the provider hits a models.dev known provider, avoiding
double-write conflicts.

AICR supports both OpenCode lines: v1 (npm `opencode-ai`) and v2 (npm
`@opencode/cli`). Install the executable on PATH in the environment that runs
the review. AICR probes `opencode --version` with the run's isolated HOME and XDG
paths in the native or container sandbox, then builds the command and bundle for
the detected major. New deployments can use v2.

- v1 runs `opencode --pure run --format json --auto --dir <agent-dir>` with
  `--model provider/model` and `--variant`.
- v2 runs `opencode run --format json --standalone --auto --model provider/model#variant`.
  `--standalone` gives the run a private server that inherits the bundle's
  environment instead of a shared background service.

Both receive the review prompt on standard input, including in Docker and
Podman, and emit part-wrapped `text` / `tool_use` events plus `step_finish`
usage events. The configured reasoning effort takes precedence over the model
default. Configuration is written to
`opencode.json` in the working-directory root: provider transport and auth
live under provider `options`, model request parameters live under model
`options`, and API keys use `{env:NAME}` references. The file also carries
`compaction.auto`, the `mcp` section for `aicr-output`, and a
`permission.skill` allow rule. Per-source instruction files remain audit
artifacts; the combined `AGENTS.md` is the single active instruction surface.

v1 discovers `opencode.json` through the sandbox cwd/`--dir`. v2 additionally
takes its working directory from `PWD` and scans every ancestor directory for
config, skills and plugins, so AICR pins `PWD` to the bundle, passes the bundle
config through `OPENCODE_CONFIG` with project discovery disabled, and mirrors
`AGENTS.md` into the run's isolated config directory. A v2 bundle also declares
protocol-appropriate model `variants` for configured reasoning efforts, keeps
`aicr-output` tools directly callable (Code Mode opted out), disables web
search and automations, and omits `compaction.prune` and legacy model fields
that v2 ignores. One-shot runs disable update checks on both versions and also
disable background `models.dev` refreshes and file watching on v2.

### `zoo` (Zoo Code)

The Zoo Code adapter exposes `AgentKind: "zoo"`. The CLI binary and project
config paths still use the upstream `roo` / `.roo` / `.roomodes` compatibility
surface, so AICR writes its config into Zoo Code's current `.roo/settings.json`
path rather than inventing a `.zoo` path.

Zoo Code does not read models.dev, so AICR injects `contextWindow`,
`maxTokens`, `supportsImages`, `supportsComputerUse`, `supportsPromptCache`,
`inputPrice`, and `outputPrice` into `apiConfiguration.openAiCustomModelInfo`.
Native auto-condense settings (`autoCondenseContext`,
`condenseContextPercentThreshold`) are written into the same settings file.

### `claude-code` (Claude Code)

The agent runs headless as `claude -p --output-format json` (print mode, with
the review prompt piped via stdin) plus `--dangerously-skip-permissions`
inside the sandbox and `--mcp-config`/`--strict-mcp-config` to wire the
`aicr-output` MCP server in isolation from user/project MCP config. The JSON
result envelope gives the orchestrator the final answer, per-turn token
usage, USD cost, and turn count. Reasoning effort maps to `--effort` (AICR's
`minimal` tier maps to `low`).

Claude Code relies on its built-in Anthropic catalog and environment
variables; there is no file-level model-metadata surface. The environment
translation follows the current Claude Code env-var contract:
`maxOutputTokens` (or explicit `extraParams.max_tokens`) derives
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `contextWindow` derives
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, an explicit thinking budget sets
`MAX_THINKING_TOKENS` plus `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING` (fixed
budgets are ignored on adaptive-reasoning models otherwise), and beta headers
go through `ANTHROPIC_BETAS`. Self-update, telemetry, and print-mode title
generation are disabled for one-shot sandbox runs. Context window and pricing
are otherwise delegated to Claude Code's native catalog; capability gaps are
recorded as `delegated` in the manifest.

Instructions reach Claude Code through a generated `CLAUDE.md` that
`@AGENTS.md`-imports the shared instructions file, and skills are
materialized to `.claude/skills/<name>/SKILL.md`.

Claude Code auto-compacts by default, so AICR does not inject additional
compaction config (opting out sets `DISABLE_AUTO_COMPACT`).

### `copilot-cli` (Copilot CLI)

The adapter targets the current GitHub Copilot CLI (`copilot` binary), not
the deprecated `gh copilot suggest` extension. The agent runs programmatically
as `copilot --prompt <task> --silent --no-ask-user --allow-all-tools
--allow-all-paths`, with `--model`, `--effort` (reasoning effort), and the
`aicr-output` MCP server wired per run via `--additional-mcp-config`.
Headless auth uses `COPILOT_GITHUB_TOKEN` (the CLI's highest-precedence auth
environment variable).

Copilot CLI uses its subscription's fixed model catalog. There is no
injection surface for model metadata, and conversation-level context
management is `not_applicable` (the CLI auto-compacts near the token limit).
AICR records the model as `not_applicable` in the manifest.

### `pi`

The adapter targets the pi CLI (`@earendil-works/pi-coding-agent`, `pi`
binary). The agent runs as `pi --mode json --approve --no-session --model
provider/id -- <task>` with the review prompt as a positional argument and an
empty stdin. `--approve` trusts the per-run bundle directory so pi loads its
project-level `.agents/skills`; the bundle is fully materialized by AICR and
ephemeral, so trusting it is safe. `PI_OFFLINE=1` and `PI_TELEMETRY=0` disable
update checks and install telemetry for the one-shot run.

The config directory is isolated through `PI_CODING_AGENT_DIR`, pointed at the
bundle's `.pi-agent/` (custom providers in `models.json`, compaction on/off in
`settings.json`). pi has **no built-in MCP client** by upstream design, so the
runtime bundle generates a small TypeScript extension
(`extensions/aicr-output.ts`) that bridges the local stdio `aicr-output` MCP
server into pi tools named `pi_aicr_*`; the manifest records this as the
`extension` MCP surface rather than pretending pi reads a config file. Reasoning
effort maps 1:1 onto pi's `--thinking` levels.

pi's custom-model entries require `contextWindow` and `maxTokens`: enable
`llm.model_catalog` (or set overrides) so those limits resolve — the adapter
fails with actionable guidance instead of fabricating them. Supported provider
kinds are `openai_compatible`, `ollama`, `anthropic`, and `google_ai_studio`;
other kinds fail visibly rather than guessing unverified auth plumbing. The
shipped images do not install the `pi` binary, so this kind needs a custom
sandbox image with the CLI present.

### `oh-my-pi` (omp)

oh-my-pi is a pi fork (`omp` binary) with the same JSON event stream, the same
`PI_CODING_AGENT_DIR` isolation, and the same model-catalog requirements (and,
like pi, it needs a custom sandbox image with the `omp` CLI installed). It
runs as `omp -p --mode json --auto-approve --no-session --model provider/id --
<task>`. Unlike pi it has a **native MCP surface**: AICR writes
`.omp-agent/mcp.json` (manifest surface `config_file`) and the `aicr-output`
tools appear as `mcp__aicr_output_aicr_*`. Custom providers go to
`.omp-agent/models.yml` (env-name-first `apiKey`, `auth: none` for keyless
providers) and compaction to `.omp-agent/config.yml`
(`compaction.enabled` + `compaction.thresholdPercent`).

## `native-llm` and direct-LLM fallback

Set `agent.default: native-llm` to use the LLM gateway directly for the initial
review. The same direct path remains the final structured-output fallback for
CLI reviews. This mode creates no CLI adapter, sandbox, or runtime bundle; it
uses only the prepared prompt and cannot call agent tools, inspect mounted
source, or materialize auxiliary context repositories. CLI timeout, approval,
compaction, and web-search settings do not affect it. The orchestrator computes
`maxPromptTokens = floor(contextWindow × 0.6)` and lets the prompt manager
trim memory hints, skills, and instructions to fit; the diff itself is
compressed by the AICR-side compression stage.

## Model catalog injection summary

| Adapter | Reads models.dev natively? | Injection strategy |
| --- | --- | --- |
| opencode | Known providers yes; custom OpenAI-compatible providers no | Use schema-native provider/model nesting; inject complete `limit`/`cost` pairs and supported capabilities for custom providers only |
| kilo | No | Inject `contextWindow`, `maxTokens`, `supportsImages`, `supportsComputerUse`, `supportsPromptCache`, pricing |
| zoo | No | Inject into `.roo/settings.json` `openAiCustomModelInfo` |
| claude-code | No (built-in Anthropic catalog) | Derive `CLAUDE_CODE_MAX_OUTPUT_TOKENS`; delegate the rest |
| pi | No | Custom provider in `$PI_CODING_AGENT_DIR/models.json`; `contextWindow`/`maxTokens` required (fail with guidance if unknown); `$ENV` apiKey references |
| oh-my-pi | No | Custom provider in `$PI_CODING_AGENT_DIR/models.yml`; same required limits; env-name `apiKey` or `auth: none` |
| copilot-cli | No (fixed subscription catalog) | No injection; recorded as N/A |

Injection only happens for custom or unresolved provider paths; when the tool
resolves the model from models.dev itself, AICR skips injection to avoid
double-write conflicts.

## Choosing an agent

Set `agent.default` globally as the fallback. Per-run, AICR resolves the
execution mode through the layered analysis selection — route analysis →
`workspaces.instances.<id>.agent.default` → `workspaces.defaults.agent.default`
→ global `agent.default` — and builds an adapter for CLI review runs, so
different workspaces can select different modes. Workspace-layer `sandbox`
overrides resolve the same way for CLI runs. See
[Agent and sandbox](/en/configuration/agent/) for the timeout, sandbox, and
context-compaction fields that apply to every agent kind.

### Which agent should I use?

| Agent | Best for | Watch out for |
| --- | --- | --- |
| `kilo` (default) | The validated, supported default path. Best end-to-end test coverage and production hardening. | Needs a declared `contextWindow` to auto-compact — enable `llm.model_catalog` or set `context_window` in overrides, or large PRs will overflow. |
| `claude-code` | Teams already standardizing on Claude Code; Anthropic-native model catalog. | Auto-compacts by default (delegated to Claude Code's built-in behavior). AICR derives output/context limits and explicit thinking budgets; the rest delegates to Claude Code's native catalog. |
| `opencode` | Open-source-first setups; custom OpenAI-compatible providers. | Resolves known providers from models.dev natively. Custom providers need explicit schema-valid provider/model configuration. |
| `zoo` | Teams using Zoo Code as their primary tool. | Always needs `contextWindow`/`maxTokens`/`supportsImages`/pricing injected — enable the model catalog. |
| `copilot-cli` | GitHub Copilot subscription environments where you want zero per-call LLM cost. | Uses the subscription's fixed catalog; no model metadata is injected. No conversation-level auto-compaction surface (`not_applicable`). |
| `pi` | Minimal, hackable pi runtime; teams that want extension-bridged tooling. | Requires catalog-supplied `contextWindow`/`maxTokens`; only `openai_compatible`/`ollama`/`anthropic`/`google_ai_studio` provider kinds; MCP arrives via a generated extension, not a config file. |
| `oh-my-pi` | pi-family runtime with native MCP (`mcp.json`) and finer compaction knobs. | Same model-metadata and provider-kind requirements as `pi`. |
| `native-llm` | Reviews where the prepared prompt contains enough context. | No agent file reading, skills, MCP tools, or auxiliary context repositories. |

### Decision guide

- **Starting out or unsure?** Use `kilo` (the default). It has the deepest
  production validation and is the agent the deployment verification flow
  checks against.
- **Context overflow on large PRs?** Whichever agent you pick, ensure the
  model declares a `contextWindow` (via `llm.model_catalog` or an explicit
  `context_window` override). Without it, Kilo and Zoo cannot track context
  usage and will overflow instead of auto-compacting. If an overflow still
  occurs, AICR throws `AgentContextOverflowError` with the limit, requested
  tokens, and actionable guidance — not a generic `review_orchestration_failed`.
- **Mixing agents?** Set `agent.default` at the workspace layer
  (`workspaces.defaults` or `workspaces.instances.<id>`) or in a routing rule's
  `analysis.agent.default`; each run resolves the selected mode from those
  layers and falls back to the global `agent.default` when no layer sets it.

CLI capability gaps (vision, reasoning, structured output, tool calls) are
recorded in each CLI run's `manifest.json` as `injected`, `delegated`, or
`not_applicable` — they are never silently dropped.
