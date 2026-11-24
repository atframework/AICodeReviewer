# CLI Adapter Sources

Read only the record for the external contract being changed. Dates describe the
last evidence check, not guaranteed current behavior. Retained records were not
revalidated by the 2026-09-12 layout change unless explicitly marked below.

## Per-run user directories

- Sources:
  - <https://nodejs.org/api/os.html#oshomedir>
  - <https://opencode.ai/docs/config/>
  - <https://code.claude.com/docs/en/settings>
- Evidence: Node resolves the home directory from HOME on POSIX and USERPROFILE on Windows. OpenCode documents its global XDG config directory. The AICR orchestrator now supplies isolated HOME/USERPROFILE, APPDATA/LOCALAPPDATA and XDG directories for every adapter, with CLAUDE_CONFIG_DIR for Claude. Credentials remain explicit environment references; host login stores are not copied. This check covers directory selection, not a refresh of every adapter's CLI or output contract below.
- Local checks: `packages/server/test/review-orchestrator.test.ts` exercises concurrent stateful sandbox instances and distinct home sentinels; `packages/agents/test/index.test.ts` checks the generated MCP child's environment allowlist.
- `last_checked`: 2026-09-12
- `next_review`: 2026-12-12
- `update_trigger`: Changing home/config environment overrides, sandbox lifecycle, or credential forwarding.

## Kilo Code and Zoo Code

- Sources:
  - <https://kilo.ai/docs/customize/agents-md>
  - <https://kilo.ai/docs/customize/skills>
  - <https://kilo.ai/docs/customize/custom-instructions>
  - <https://docs.zoocode.dev/>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/cli/cmd/run.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/session/message-v2.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/session/processor.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/session/session.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/tool/websearch.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/tool/mcp-exa.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/tool/registry.ts>
  - <https://github.com/Kilo-Org/kilocode/blob/v7.2.40/packages/opencode/src/config/variable.ts>
  - <https://docs.zoocode.dev/getting-started/installing>
  - <https://docs.zoocode.dev/roo-to-zoo-migration>
  - <https://marketplace.visualstudio.com/items?itemName=ZooCodeOrganization.zoo-code>
  - <https://github.com/Zoo-Code-Org/Zoo-Code/tree/8d4ed32f0606a4c7f45aac959540508aeac0b0e2>
  - <https://github.com/Zoo-Code-Org/Zoo-Code/blob/8d4ed32f0606a4c7f45aac959540508aeac0b0e2/apps/cli/src/index.ts>
  - <https://github.com/Zoo-Code-Org/Zoo-Code/blob/8d4ed32f0606a4c7f45aac959540508aeac0b0e2/apps/cli/src/lib/storage/config-dir.ts>
  - <https://github.com/Zoo-Code-Org/Zoo-Code/blob/8d4ed32f0606a4c7f45aac959540508aeac0b0e2/src/core/config/CustomModesManager.ts>
- Evidence: Dated Kilo source verifies native config/MCP/skill surfaces, disjoint completed-step usage and explicit websearch activation/deny. Zoo retains roo binary and .roo/.roomodes compatibility paths in the checked revision. Version checks are evidence, not current Dockerfile installation pins.
- `last_checked`: 2026-08-27
- `next_review`: 2026-11-08
- `update_trigger`: Re-check before changing the pinned Kilo CLI version or JSON-stream parser, the `zoo` adapter kind, Zoo CLI binary, `.roo`/`.roomodes` compatibility paths, `.kilo`/`.kilocode` path rules, kilo.json `instructions`/`skills.paths`/`mcp` wiring, adapter-native skill materialization, or the websearch permission/activation mapping (`KILO_ENABLE_EXA`, `permission.websearch`).

## OpenCode

- Sources:
  - <https://opencode.ai/docs/rules/>
  - <https://opencode.ai/docs/agents/>
  - <https://opencode.ai/docs/skills/>
  - <https://opencode.ai/docs/cli/>
  - <https://opencode.ai/docs/mcp-servers/>
  - <https://opencode.ai/docs/config/>
  - <https://opencode.ai/docs/providers/>
  - <https://opencode.ai/docs/models/>
  - <https://opencode.ai/config.json>
  - <https://github.com/anomalyco/opencode/releases/tag/v2.4.0>
  - <https://github.com/anomalyco/opencode/releases/tag/v2.4.1>
  - <https://github.com/anomalyco/opencode/blob/v2.4.1/packages/cli/src/run/run.ts>
  - <https://docs.docker.com/reference/cli/docker/container/run/>
  - <https://docs.podman.io/en/latest/markdown/podman-run.1.html>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/cli/src/commands/commands.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/cli/src/run/run.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/cli/src/run/noninteractive.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/cli/src/server-process.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/config/discovery.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/config/normalize.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/tool/plugin/websearch.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/model-resolver.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/variant.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/config/plugin/provider.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/models-dev.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/core/src/session/to-session-error.ts>
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/ai/src/provider-error.ts>
  - <https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/cli/cmd/run.ts>
- Evidence (v1, 2026-08-27; flags re-read at v1.19.6): project
  `opencode.json`, a provider-keyed model map, env references, native MCP and
  canonical skill discovery. Root `--pure` disables external plugins; `run`
  takes `--dir`, `--variant` and `--auto`.
- Evidence (v2.4.1, 2026-11-24): The released Windows binary opens its log
  under the data directory during `--version` and fails if the directory is
  read-only. It detects correctly with run-local HOME/XDG paths. The verified
  flags still accept a prompt on stdin and emit a JSON error with exit failure
  when no message arrives. Docker and Podman require `--interactive` to pass
  that stdin through to the container.
- Evidence (v2.4.0, 2026-11-23; read from source and exercised with the release
  binary on Windows against a local mock endpoint and mock/real MCP servers):
  - v2 ships as npm `@opencode/cli` (bins `opencode`, `opencode2`); `opencode-ai`
    stays on v1. The release binary is the TypeScript CLI compiled with Bun;
    `packages/cli-rs` is a parity port, not the shipped CLI.
  - `--version` prints `opencode v2.4.0`; v1 prints the bare version.
  - `run` keeps `--format json` and `--auto` and adds `--standalone`. `--pure`,
    `--variant` and `--dir` are rejected with "Unrecognized flag" (exit 1, help
    on stdout). The reasoning effort is `provider/model#variant`;
    `ModelResolver.withVariant` rejects any variant absent from `model.variants`
    with `VariantUnavailableError`, and `Variant.resolve` emits protocol- and
    model-specific subsets (for example `@ai-sdk/openai-compatible` emits only
    `low`, `medium`, `high`, dropping `minimal` and `max` even for GLM-5.4).
    Declaring `models.<id>.variants` on custom models replaces `Variant.resolve`
    with protocol-specific settings (`reasoningEffort` for OpenAI-compatible,
    `effort` / `thinking` for Anthropic), while on known providers `ConfigProviderPlugin`
    overlays configured variants via `Provider.mergeOverlay`.
  - `run` is a client of a private server (`opencode serve --stdio --port 0`) or
    of a registered background service. The private server inherits the run's
    environment; its stderr is dropped without `--print-logs`, so a JSON-mode
    failure is a stdout `{"type":"error","error":{type,message,status,response:{body}}}`
    event with exit 1. `toSessionError` distinguishes durable quota/budget types
    (`provider.quota`, `provider.free-limit`, `provider.budget-limit`,
    `provider.model-budget-limit`, `provider.go-limit`, `provider.chatgpt-limit`,
    `provider.chatgpt-workspace-limit`) from transient `provider.rate-limit`.
  - `run` changes into `$PWD` before trusting its working directory
    (`process.env.PWD ?? process.cwd()`).
  - Config discovery walks `.opencode`, `.claude`, `.agents` and `opencode.json*`
    in every ancestor directory up to the filesystem root.
    `OPENCODE_CONFIG_PROJECT_DISABLE=1` turns that walk and project `AGENTS.md`
    lookup off; `OPENCODE_CONFIG` loads one explicit file and the global
    `$XDG_CONFIG_HOME/opencode/AGENTS.md` still loads.
  - The JSON stream keeps the v1 shapes: `text` under `part`, `tool_use` with
    `part.tool` and `part.state`, `step_start`/`step_finish` with
    `part.{tokens,cost}`, plus `retry` and `background_wait`.
  - v1-shaped `provider`, `permission`, `mcp`, `compaction` and `skills` blocks
    are normalized on load; `compaction.prune` and model
    `attachment`/`reasoning`/`temperature` and boolean `interleaved` are dropped
    as unsupported (string/`{ field }` `interleaved` stays supported).
  - `websearch` and its providers register unconditionally. Only config
    `websearch: false` hides the tool; a `websearch` deny rule blocks it.
    `OPENCODE_ENABLE_*` and `OPENCODE_WEBSEARCH_PROVIDER` are not read.
  - An MCP server's tools join the Code Mode catalog (`execute`, input
    `{code}`) unless the server sets `codemode: false`. The client probes
    `server/discover` before the legacy `initialize` handshake.
  - `automations` (v2.4) defaults on. `OPENCODE_DISABLE_AUTOUPDATE` is still
    read; `OPENCODE_DISABLE_MODELS_FETCH=1` skips background `models.dev` HTTP
    refreshes while retaining v2's bundled snapshot, and
    `OPENCODE_FILEWATCHER_DISABLE=1` disables the server filewatcher for
    one-shot runs. `OPENCODE_DISABLE_TERMINAL_TITLE` and
    `OPENCODE_DISABLE_LSP_DOWNLOAD` are not read.
- Local checks: `packages/agents/test/index.test.ts` (both contracts, v2
  variants, container `probeVersion` hook), `packages/agents/test/provider-presets.test.ts`
  (v1/v2 pinned), `packages/sandbox/test/docker.test.ts` (stdin attachment and
  early pipe closure), `packages/server/test/review-orchestrator.test.ts` (native
  and container probing, run isolation, stream error fallback with warning stderr /
  plain stdout / quota fallback). No real provider request was made.
- `last_checked`: 2026-11-24
- `next_review`: 2027-02-23
- `update_trigger`: Re-check before changing the opencode command line, run
  isolation or config materialization; when a new OpenCode major or a `run` or
  config-schema change ships; or when v2 stops normalizing v1 config blocks.

## GitHub Copilot CLI

- Sources:
  - <https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference>
  - <https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/overview>
  - <https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills>
- Evidence: Standalone copilot replaces the legacy gh extension. Verify programmatic flags, auth precedence, additional MCP config and skill loading. Native web_search exclusion is separate from URL/shell permission checks.
- `last_checked`: 2026-08-27
- `next_review`: 2026-11-08
- `update_trigger`: Re-check before changing the copilot-cli adapter command line, auth env mapping, MCP wiring, or skills materialization for Copilot CLI.

## Compatible provider translation (OpenCode and Kilo)

- Sources:
  - <https://opencode.ai/docs/providers/>
  - <https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/opencode/src/provider/provider.ts>
  - <https://raw.githubusercontent.com/Kilo-Org/kilocode/main/packages/opencode/src/provider/provider.ts>
  - <https://raw.githubusercontent.com/vercel/ai/main/packages/anthropic/src/anthropic-provider.ts>
  - <https://raw.githubusercontent.com/Kilo-Org/kilocode/main/packages/opencode/src/config/config.ts>
- Evidence: Custom provider model selection uses explicit npm before catalog defaults. Both CLIs use provider options, model limit/cost blocks and model entries. Anthropic AI SDK expects a versioned base URL for custom endpoints, sends x-api-key and appends /messages. AICR selects the SDK from the configured protocol, versions only generated AI SDK URLs and forwards the exact key env reference. Native Anthropic without a custom endpoint can still delegate its model catalog in OpenCode.
- Local checks: agents provider-presets tests inspect materialized files, commands, env and manifests using bundled catalog metadata, including Kimi's opposite-protocol catalog npm. Zoo rejects Anthropic rather than emitting OpenAI config. Kilo 7.4.21 debug config accepted the generated SDK/URL/model limits after explicit KILO_CONFIG injection; auto-discovered project config did not load the provider. The orchestrator points KILO_CONFIG only at the generated sandbox-visible bundle, preserving env substitution without trusting repository config. No model request was made; provider authentication and billing remain external acceptance.
- `last_checked`: 2026-09-17
- `next_review`: 2026-12-17
- `update_trigger`: Compatible transport selection, SDK path/auth changes or native provider/model schema changes.
