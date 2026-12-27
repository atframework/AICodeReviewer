# Prompt, MCP and Sandbox Contracts

Read for Prompt Manager, orchestration, context/repair, or sandbox changes.
Adapter-specific details live in [agent adapters](AGENTS.agent-adapters.md).
Links to retired modules point to the last revision before their migration.

## Long review storage

Repeated session snapshots and model requests can fill the disk before
retention expires. A successful liveness probe can coincide with failed
writes. Check the data mount's available blocks and inodes and the
`/readyz` response. Keep the original byte length, digest, range semantics and
expiry across compression. Test the filesystem reader after restart against
both formats in `p03-storage-auth-sandbox-egress.test.ts` and check recovery
in `storage-readiness.test.ts`.

## Discovery and materialization

Sources: `packages/core/src/prompt-manager.ts`,
`packages/agents/src/runtime-bundle.ts`, and their tests.

- Preserve duplicate skill-name, overlapping path-instruction, and alias versus
  Copilot conflict detection. Root/nearest discovery must not inject the same
  asset twice. Keep protected rules above project/path/common/alias precedence.
- Use `materializeRuntimeBundle` for every agent attempt, including fallback.
  Instructions, skills, model config, MCP, environment, and manifest belong in
  one isolated bundle. Never mutate developer-global agent state.
- Expose one active native instruction surface per adapter. Source copies under
  `instructions/` are for audit; do not load them again through a config glob.
  Reject normalized output-path collisions before writing generated skills.
- Tool names/schema come from `createAicrOutputToolRegistry`, not prompt prose.
  Only advertise implemented tools. Preserve the base-prompt placeholders
  and test assembly after prompt edits.
- Keep shared review assets under `prompts/system/`. The [built-in specialist
  plugin](../../../plugins/policy/specialists/src/index.ts) loads its own focus
  prompts and verifier from `plugins/policy/specialists/templates/`. Strip YAML
  frontmatter and normalize line endings before adding the body to a session.
  Verify the actual model input with `packages/server/test/p13-deployment-migration-and-acceptance.test.ts`.
- During the [plugin migration](../../design/plugin-platform/extensions.md#模板常量和语言),
  move each plugin's private resources with its loader, registry, tests and
  packaging. Keep shared assets in place and verify Admin can resolve every
  owner. Update runtime guidance when the new loader replaces the current one.

## Structured output and context follow-up

- A restored result may have multiple evidence requests. Applying the replan
  predicate only to new completions pays for a verifier on intermediate plans.
  Recheck formal results against each plan before dispatch. Keep per-request
  authorization and limits. See `p16-review-graph.test.ts` and T104.

- Direct structured-JSON model calls (specialists, candidate verification,
  feedback analysis, task classification, improvement loop, author identity)
  must not set small default `maxTokens` caps: reasoning models share
  `max_tokens` between thinking (`reasoning_content`) and final `content`, so
  a 256–2048 cap truncates before JSON is emitted and collapses into opaque
  `invalid_output`. Leave `maxTokens` unset by default (Anthropic falls back
  to `model.maxOutputTokens ?? 4096`), enforce byte bounds on `reply.content`,
  and preserve normalized `finishReason` plus privacy-safe `InvalidOutputDetail`
  diagnostics in receipts, logs, and dashboard specialist details. See
  `specialist-review.test.ts`, `candidate-verification.test.ts`, and
  `dashboard-routes.test.ts`.
- When diff compression triggers during full-file review, rebuilding the task
  from the compact diff alone drops already fetched files, language hints,
  output-surface diagram hints and the clean-review policy. Reuse the host
  policy block and `outputSurfaceHint` once, without a second source read.
  Compare the actual model input on both paths in the
  [full-file policy regression](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/test/review-orchestrator.test.ts)
  and `packages/server/test/prompt-assets.test.ts`.

- Sequential template replacement can expand slot names or dollar patterns
  embedded in author text. Use a single callback replacement and check literal
  output in [prompt-manager tests](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/core/test/prompt-manager.test.ts).
- A source-only subagent test can pass while the native Pi worker rejects a new
  role as an unknown field. Compile the worker before testing real delegation.
- A webhook can return 202 while the built-in worker retries before the first
  model request. If an offline fixture lacks model limits at runtime, check
  `llm.model_catalog.enabled`. The [catalog](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/src/model-catalog-service.ts)
  applies overrides only when enabled. Keep the fixture offline and confirm
  delivery in [GitLab](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/test/gitlab-flow-live.test.ts).

- A repeated successful context read can duplicate source across passes.
  A cache hit bypasses the adapter's normal read, so recheck its current
  grant before delivery. Require an exact range at a fixed revision, charge
  every delivery and invalidate provisional output. Exercise both paths
  in [review orchestration](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/test/review-orchestrator.test.ts).
- A phase and model alone can merge a deadline with an upstream read failure.
  Include the recorded reason in the evidence ID, keep unclassified receipts
  separate and preserve the host's verification procedure. See the
  [interruption cases](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/test/improvement-receipt-diagnosis.test.ts).

- CLI `review --dry-run` must strip `liveRuns`, `onExecutionStart` and
  `postRunCallback` before invoking orchestration. The publisher's own dry-run
  gate does not prevent durable `analyzing` markers or reflection-memory writes.
  Keep `optionsResolver`, `executionScope` and the conditional runtime directory
  resolver intact (`review-runtime-options.test.ts`).

Sources: `packages/server/src/review-orchestrator.ts`,
`packages/mcp-output/src/index.ts`, `server.ts`, and their tests.

- Native MCP state is authoritative. Normalize adapter tool names to `aicr.*`;
  use stream/JSON/XML compatibility output only when authoritative results are
  absent. Do not collect the same problem again from stdout after MCP/events.
- Clear `.aicr-output-state.json` before each attempt and pin
  `AICR_OUTPUT_STATE_PATH` to the shared writable agent workspace. Container cwd
  is `/workspace/agent`. Native runs rewrite the image-only MCP server path
  `/app/packages/mcp-output/dist/server.js` to its host module-relative location.
- Replay `contextRequests`, `attributionRequests`, and `reviewDataRequests` through VCS handlers.
  A pending response is not proof the file is inaccessible. When context is
  fetched, re-run verification and clear provisional findings, even if the same
  round also emitted problems or skip. Apply this check after every completion,
  including the last agent pass and direct fallback; carry earlier fetched
  context into fresh conversations. Exhausted follow-ups must fail before the
  analysis checkpoint or publisher, never become a successful empty summary.
  See the final-context and incomplete-output regressions in
  `review-orchestrator.test.ts`. Failed invalid requests alone do not invalidate
  otherwise confirmed findings.
- Review commit membership must not reuse the scheduler's first-parent walk:
  merged side commits belong to `base..head`. Pin refs before reading files,
  preserve fork source/target identity, and reject cursors from another run or
  projection. Cover registry, stdio/HTTP state and JSON/stream/native replay
  (`review-commits.test.ts`, `review-data.test.ts`, `review-orchestrator.test.ts`).
- Free-form agent stdout is not a report. Repair summaries claiming issues
  without `report_problem` records and prose asking humans for source/blame.
  If agent repair fails, use direct LLM repair. Explicit no-issue/no-code prose
  normalizes to `skip`, not a generic fallback summary.
- Deduplicate fingerprints in the collector and clear its identity set with
  review outputs. Publisher reconciliation has independent dedup/once guards;
  see [output contracts](AGENTS.outputs.md).

## Sandbox process and secret boundaries

- GNU tar can close its input at the archive end markers before `git archive`
  finishes writing padding. For the tgrep checkout, use `--ignore-zeros` to
  drain the single Git-generated stream to EOF and require both child exits
  to succeed. The delayed-padding regression is in `tgrep-index.test.ts`.
- Git can apply `core.autocrlf` when creating an archive even when the blob
  contains LF. Set `core.autocrlf=false` in the temporary repository when the
  tgrep fixture compares archive bytes. The fast-import fixture uses the same
  LF assertion as the ordinary Git commit path in `tgrep-index.test.ts`.
- A Windows sharing violation can return `EPERM` while promoting a staged
  `.aicr-inventory` directory. Keep the atomic rename and adopt a replica's
  published identity when present. Retry short-lived locks up to four attempts
  and remove staging on exit. See `tgrep-cache-identity.test.ts`.

Sources: `packages/sandbox/src/types.ts`, `native.ts`, `docker.ts`,
`process-tree.ts`, and sandbox tests.

- Enforce `ALLOWED_COMMANDS` in native and container spawns; add a new agent
  executable there as well as to adapter tests. Use the resolved docker/podman
  engine. Adapter mocks do not exercise the sandbox allowlist.
- Keep container env files on the host outside source/agent/tmp mounts and remove
  them after each run. Materialized config contains env references, never keys.
- All mutable per-run state lives under one `runs/<runId>/` root
  (source/agent/tmp/context-repos, HOME/USERPROFILE/APPDATA/XDG). Create a separate
  stateful sandbox backend for every orchestration and forward the factory through
  CLI callers. Reflection reads/writes use instance ID; policy uses definition ID.
  Operator templates/AGENTS/skills use the explicit layout's read-only policyRoot
  fallback, with instance/source assets taking precedence. The shared sourceRoot is a pure repo
  cache. Tests that read run artifacts (task handoff, manifest, mcp.json)
  after the orchestration completes break because the root is cleaned in
  the orchestration `finally` (never after one model call): capture them inside the fake sandbox `spawn`, and honor
  `ws.sourceDir` in fake VCS adapters like the real ones do
  (`packages/server/test/review-orchestrator.test.ts` L09/L12 cases).
- For stdin use spawn-based runners; `execFile` has no synchronous-style `input`
  option. Docker and Podman need `run --interactive` to forward a piped prompt.
  Keep this flag conditional on input and leave TTY allocation off to preserve
  separate stdout/stderr streams. A startup failure can close stdin early, so
  retain the runner's exit status and diagnostics (`sandbox/test/docker.test.ts`).
- Timeout kills the entire descendant tree: Linux `/proc` PPID traversal catches
  `setsid` escapees that process-group signals miss; Windows uses tree termination.
  Keep TERM→KILL escalation and the stdio-destroy/force-resolve backstop. Validate
  inherited-stdio and Linux setsid regressions; outer containers retain `--init`.

- Directory mtime does not track nested writes. Reap stale run roots only when
  their recorded owner belongs to this host and its PID is provably dead; preserve
  unknown/remote owners. Reserve a fresh root before VCS writes and verify source,
  context and agent paths before use and cleanup. Test real source sentinels during
  fallback and direct-path failures (`review-orchestrator.test.ts`).
- IM command admission only creates a durable request. Wire its scanner into
  server startup and drain, pin the accepted configuration, renew the claim
  lease while waiting for shared concurrency, and keep an interrupted running
  publication in `publication_unknown` until remote identity can be reconciled.
  The local worker path is covered by `im-review-runtime.test.ts` and
  `im-combined.test.ts`; mocked worker tests alone do not prove startup wiring.
- A lost PR summary response can trigger a second PATCH inside the HTTP
  transport before the outer publication code sees an error. For feedback
  receipts, keep PATCH retries out of that layer. Count actual writes and
  require a matching bot, channel and references on readback. See
  [feedback recovery](https://github.com/atframework/AICodeReviewer/blob/60682e99f8668675d4964fec2b337f5cdf8d6a94/packages/server/test/review-feedback-store.test.ts).
