# Embedded Pi worker

Use the [runtime contract](../builtin-agent-runtime.md) for the current path.
The external CLIs retired in [M43](../milestones/M43.md). Their source
records describe historical releases.

## Model and session boundaries

- Resolve the model and context window for the pinned workspace. Keep the
  provider identity, effective output cap, price units and transport together
  on fallback. Do not pass host credentials into worker configuration.
- Pi can check its compaction threshold after a failed request. Saving a
  synthetic assistant error at that point replaces the pre-send checkpoint.
  Preserve the previous tool or user boundary and the original retry count.
  Reject incomplete legacy replies before resuming. Test the queued retry,
  checkpoint identity and tool count in `v12-model-transport.test.ts`.
- A single Pi assistant entry with parallel calls expands into one ACP
  message per call. Compare the exact ordered expansion and effective set
  against the kernel, then restore the original Pi IDs for recall. Never split
  a tool batch or parse a call ID on `#`. Exercise the first and middle entries
  in `upstream-context.test.ts` and repeated cuts in `v12-model-transport.test.ts`.
- Long recall sequences can fill Pi's recent window while ACP still protects
  earlier entries. In billion-context-pi 0.1.83, `computeProtectedRefs` skips
  `search_context`, `decompress`, `read` and `bash` calls and results. Count
  their size in Pi, retain enough eligible history at a whole batch boundary
  and keep exact ACP ID checks. Run the long recall cases with and without
  private frames in `v12-model-transport.test.ts` when updating either package.
  If the retained messages alone exceed the hard input limit, reject before
  paying for a summary and still validate the final projection on success.
- A normal model stop can still carry no result. Check staged findings,
  summary and authorized skip before accepting an empty turn. Test the
  publication decision in `v12-specialist-coverage.test.ts`. Distinct causes
  can share a title and location. Require an explicit cause for ambiguous
  confirmations and retain separate receipt IDs in T02/T102. The verifier
  can add an anchor for a unique candidate. Check both reads before matching.
  Main-only reports can retain an anchor stripped by the joiner. Look up the
  exact feedback source first. Test managed issue history across changing
  collision sets and delayed legacy reopens in `v124-coverage.test.ts`.
- A successful summary response can still exceed ACP's default 20,000
  characters. Set `summaryMaxChars` on that range to its actual string length.
  Keep the minimum, exact block equality and Pi's final projection checks.
  Exercise a long response through the worker in `upstream-context.test.ts`.
- Check both the equality boundary and output reserve for compaction.
  Test the actual worker and resumed leaf in `review-orchestrator.test.ts`.
  Use the committed checkpoint only after successful settlement and exit.

## Tool discovery and package preparation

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
- Use the isolated `PI_CODING_AGENT_DIR` and explicitly authorized package
  paths. The embedded loader disables default extensions and ambient project
  discovery. Never load an executable extension from a review checkout.
- Count final assistant `message_end` usage once. A preview or `agent_end`
  cannot commit a review. Require non-aborted settlement and successful exit,
  and distinguish interrupted requests from zero-cost completions.

## Task transport and web search

- HTTP 200 can precede an interrupted model stream. Built-in streaming models
  with a large output window can exceed a fixed wire limit because SSE repeats
  metadata. Size that limit from the model's output cap, keep an absolute bound,
  and retain an interrupted request receipt. `builtin-agent-process.test.ts`
  covers both the regular limit and the absolute bound.

- The embedded worker uses framed stdio. The host sends model and search
  requests. Keep the `pi-web-access` public-search restriction and exercise
  enabled and denied calls in `review-orchestrator.test.ts`.
- If built-in Pi workers fail before settlement after a filtered dependency install,
  check the worker's module imports. Missing workspace links can hide the original
  import error. Restore the full workspace with `pnpm install --frozen-lockfile`
  and rerun `review-orchestrator.test.ts` before diagnosing model failures.
