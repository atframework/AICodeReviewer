# Agent Adapter Contracts

Read the section for the adapter/capability being changed. Current local source
is `packages/agents/src/` with matching tests. Refresh only that tool's external
record via [the source map](../source-index.md); old flags/versions are evidence
snapshots, not a current CLI specification.

## Shared translation

- Test generated config against the upstream schema and actual CLI, not only a
  plausible local fixture. Audit model config, native MCP, skills, instruction
  files, isolated environment and manifest together. Unsupported capabilities
  must degrade visibly; unknown required provider authentication must fail.
- Preserve model metadata units (USD per million tokens), explicit user overrides,
  and complete limit/cost pairs where required. Do not fabricate missing limits.
- Compaction flows config → bootstrap → bundle → adapter. A contextWindow is
  needed for model-based compaction, notably Kilo; keep catalog/override guidance
  and `AgentContextOverflowError`. Bootstrap derives default compression and
  prompt budgets from the resolved workspace model when not explicitly configured.

## Kilo, Zoo, OpenCode, Claude and Copilot

- Kilo: redirect XDG config/data to bundle-local sandbox-visible paths; host
  global config validation and stale session DBs can break otherwise valid runs.
  Provider keys use `{env:NAME}`; forward that exact env name, not only KILO_API_KEY
  aliases. Native model metadata uses `limit.context/output`, `cost` and
  `attachment`, not Zoo's `contextWindow`/`maxTokens` fields. Keep native
  `kilo.json` MCP/compaction wiring (`agents/test/provider-presets.test.ts`).
  Current Kilo rejects env references in untrusted project configuration. Set
  `KILO_CONFIG` to the sandbox-visible generated bundle file in the orchestrator;
  never trust a repository-owned file this way. Check actual CLI discovery as
  well as JSON shape (`server/test/review-orchestrator.test.ts`).
- OpenCode: the adapter reads the CLI major from `<binary> --version` in the
  target execution environment (`cliMajorVersion` pins it; a never-probed
  adapter assumes v1). The orchestrator supplies `probeVersion` to
  `resolveRunIsolation` for native and container runs. Use the run's HOME/XDG
  paths for the probe because OpenCode v2 opens its log before printing
  `--version`. Thread `cliMajorVersion` through isolation → runtime bundle →
  `buildCommand` so concurrent runs can target different versions. Both majors
  emit the kilo-compatible JSON stream. Explicit reasoning effort takes
  precedence over the model default.
  - v1: root `--pure` before `run`, then `--dir` and `--variant`.
  - v2: `run --format json --standalone [--auto] --model provider/model#variant`;
    `--pure`, `--dir` and `--variant` are rejected. `Variant.resolve` emits
    protocol/model subsets (for example `@ai-sdk/openai-compatible` exposes
    only `low|medium|high`, dropping `minimal` and `max` even for GLM-5.4), so
    v2 materializes `models.<id>.variants` to avoid `VariantUnavailableError`.
    v2 also drops boolean `interleaved` (preserving string field names) and
    sets `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_FILEWATCHER_DISABLE=1`
    for one-shot runs.
  - v2 stream errors carry `error.type` (durable `provider.quota`/`budget-limit`
    /`free-limit`/`go-limit` distinct from transient `provider.rate-limit`) and
    `error.response.body`. The orchestrator always extracts the stream's last
    `error` event even when `stderr` has warnings, preserves `type` and bounded
    `response.body` for quota fallback and overflow classification, and falls
    back to bounded plain-text `stdout` when both are empty.
  - v2 `run` trusts `$PWD` over the working directory and walks every ancestor
    directory for config, skills and plugins. `resolveRunIsolation` pins `PWD`
    and delivers the bundle through `OPENCODE_CONFIG` with project discovery
    disabled; the orchestrator then mirrors the bundle `AGENTS.md` into the
    run's isolated XDG config directory (recorded in manifest
    `nativeSurfaces.instructions`), and the config `skills` entry restores
    `.agents/skills`.
  - A v2 bundle denies `websearch` (offered without any activation env) and
    sets `codemode: false` on MCP servers, whose tools would otherwise be
    reachable only through Code Mode's `execute` tool.
  - Shared: provider map keyed by ID, models nested beneath it, transport/auth
    under provider `options`, request parameters under model `options`, and
    `provider/model` CLI IDs. Discover root `opencode.json` via sandbox
    cwd/`--dir`; never set a host-only `OPENCODE_CONFIG` in containers. Known
    providers can delegate catalog metadata; custom compatible providers need
    valid model entries. v2 normalizes these v1-shaped blocks on load.
- OpenCode/Kilo custom Anthropic providers need explicit `@ai-sdk/anthropic`
  and model entries. AI SDK appends `/messages`, while Anthropic SDK clients
  append `/v1/messages`: add `/v1` only in the generated AI SDK configuration.
  Choose SDK from `providerKind`; a dual-protocol catalog entry can advertise
  the opposite npm transport (Kimi Code). Zoo currently rejects this protocol.
- Zoo: retain verified `.roo` compatibility paths/binary until upstream changes
  them. Do not invent `.zoo` paths from the adapter name.
- Claude: verify print-mode flags and documented env names. Context/output limits,
  betas, and fixed-thinking budgets have distinct variables; invented Anthropic
  variables silently do nothing. Native MCP isolation is part of the contract.
- Copilot: use the standalone `copilot` CLI, not legacy `gh copilot suggest`.
  Verify programmatic mode, authentication, MCP flags, and tool exclusions.

## pi and oh-my-pi

- Embedded pi-mcp-adapter 7.0.1 ships the host-managed entry as TypeScript.
  Load the explicit entry with Jiti and test the actual package instead of
  importing its source into the TypeScript project. Its ordinary extension
  can defer MCP discovery past session binding. The host-managed `ready()`
  freezes the scoped catalog before the first model request, and each call
  needs the exact AICR allowlist approval. The production regression lives in
  `packages/server/test/review-orchestrator.test.ts`.
- Windows can return `EPERM` when renaming a newly unpacked Pi artifact or
  racing a prior identical artifact. Verify the winning receipt and retry
  only the local atomic move for a bounded interval. Do not re-download or
  reset the persistent attempt counter. The package preparation regression
  lives in `packages/server/test/pi-package-artifact.test.ts`.

- Task is positional after `--`; `buildStdin()` returns empty to avoid feeding
  it twice. The orchestrator injects sandbox-visible `PI_CODING_AGENT_DIR` and
  includes it in manifest env keys, never a host path in container config.
- pi uses `models.json` with `$ENV` key references; omp uses `models.yml` with
  env-name-first keys (`auth: none` for keyless). Both need contextWindow/maxTokens
  and an explicitly supported provider mapping. Never persist auth stores.
- pi MCP is a generated extension, not a fabricated config-file surface. Its
  factory registers hooks; discovery starts/awaits in `session_start`, cleanup
  runs in `session_shutdown`. Server specs come from `AICR_PI_MCP_SERVERS`;
  children receive minimal base env plus server env, not provider secrets from
  `process.env`. Keep the byte-bounded NDJSON buffer and fail/kill on overflow.
- pi's project skill trust gate needs the headless approval flag in the isolated
  bundle. Keep HOME/USERPROFILE and XDG paths inside the run, including the pi
  MCP bridge's minimal child env; Windows home lookup can bypass HOME when
  USERPROFILE is omitted. See the bridge lifecycle test in agents `index.test.ts`.
  omp native MCP can appear as `xd://` writes;
  retain the authoritative MCP state path even when stream tool events are absent.
- Parse only completed assistant `message_end` usage, not cumulative
  `message_update`. Sum disjoint counters when total is absent; do not synthesize
  zero usage. Accept a timed-out pi-family process only when parsed terminal
  `agent_end` proves completion; otherwise retain timeout failure.

## Task transport and web search

- HTTP 200 can precede an interrupted model stream. Built-in streaming models
  with a large output window can exceed a fixed wire limit because SSE repeats
  metadata. Size that limit from the model's output cap, keep an absolute bound,
  and retain an interrupted request receipt. `builtin-agent-process.test.ts`
  covers both the regular limit and the absolute bound.

- Single-argument task adapters declare `taskTransport: "argv"`. Keep the
  orchestrator's Windows full-command and Linux single-string safe budgets;
  oversized tasks go into `.aicr-task.md` after bundle creation, with a short
  sandbox-visible pointer. Remove stale task files each run and cap raw stdout
  and previous-output tails before repair. Stdin adapters stay on stdin.
- Auto-approval does not disable built-in web search. Disabled config must inject
  explicit native denies and no search credentials. Check config and spawn flags
  together (Claude/Copilot exclusions are command-line surfaces).
- Keep supported provider selection, activation flags and env-name indirection
  in adapter source; unsupported optional fields warn rather than breaking mixed
  workspaces. Synchronize omp credential IDs with the core config enum and audit
  `webSearch.mode` in the manifest. OAuth-only stores are unsuitable for ephemeral
  bundles; browser-backed search may need downloads unavailable in the sandbox.
- If built-in Pi workers fail before settlement after a filtered dependency install,
  check the worker's module imports. Missing workspace links can hide the original
  import error. Restore the full workspace with `pnpm install --frozen-lockfile`
  and rerun `review-orchestrator.test.ts` before diagnosing model failures.
