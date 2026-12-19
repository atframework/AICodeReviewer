---
name: agent-runtime-integration
description: "Maintain built-in Agent bundles, model transport, MCP tools, prompt layers, and skills; skip ordinary review logic or output rendering."
user-invocable: false
---

# Agent Runtime Integration

1. Trace the effective model, sandbox and DAG settings through `bootstrap.ts`,
   `agent-orchestration-runtime.ts`, `builtin-agent-process.ts`, and the embedded
   Pi worker. Verify changed SDK, plugin and provider contracts against the
   [upstream sources](../../../docs/ai/sources/builtin-agent.md).
2. Verify model limits, selected protocol, host request receipts and sandbox
   paths with the shipped Pi worker. Use loopback model endpoints to exercise
   transport failures and model fallback. Keep model and search credentials on
   the host and out of sandbox bundles and logs.
3. Keep protected rules above project instructions. Materialize canonical skills
   in the bundle, reject path collisions, and verify host MCP tools with their
   registered names and permissions.
4. For a configuration change, exercise a previously pinned task and a new task.
   Compare model selection, prompts, search grants and permitted tools. Verify
   cancellation, recovery and output repair through the caller that uses them.

The current bundle copies `SKILL.md` bodies, not their sibling references.
Repository references must be read from the source checkout (or fetched by a
concrete repository-relative context request); do not assume bundle-local links
work or move required runtime safety/output rules behind them.

For built-in runtime changes, use the linked specifications in [Plan.md](../../../Plan.md) and the [acceptance cases](../../../docs/ai/review-refactor-acceptance.md). Preserve the four base-prompt placeholders (`{{REPO_INSTRUCTION_SUMMARIES}}`, `{{ACTIVE_SKILL_SUMMARIES}}`, `{{MEMORY_HINTS}}`, `{{TASK_CONTEXT}}`) and keep the `packages/llm` gateway available for bounded host tasks such as triage, author resolution, diff compression, output repair and classification. Maintain all runtime, specialist (`prompts/system/specialists/`), delegated subagent (`prompts/system/subagents/`), embedded worker, verifier, triage, resolution, identity, feedback, compression, and follow-up system prompts as `.system.md` assets under `prompts/system/` rather than hardcoding prompt prose in TypeScript modules. Keep `outputChannelKindsResolver` / `buildOutputSurfaceHint` aligned on both normal and compressed diff paths.

The v2 [Agent Improvement Loop](../../../docs/ai/builtin-agent-improvement-loop.md)
runs in the host after a root task finishes. Its system template and bounded
request ledger are independent of the execution worker. When changing it, verify
the Admin task response and open the published index and issue card. Check a replay,
shadow preview, and missing configuration through the same entrypoint. For a
host-owned review, verify that diagnosis waits for the durable delivery receipt.
Test repeated model failures with both matching and different host evidence.
When editing response transport, verify that the request receipt preserves a
confirmed host byte-limit failure. Exercise the same failure in different phases
and ensure an interruption without a recorded cause gets a separate card.
Replay a deadline and a read failure on the same model and phase. Verify
separate evidence IDs and host-owned checks with both old and new replies.
When changing review context, repeat an exact range at a full Git commit and
adapter-bound SVN and P4 revisions. Compare with a moving workspace and a
mismatched revision. Revoke the grant after warming the cache. Verify denied
deliveries, byte limits, provisional output clearing and adapter calls.
Check cacheHits separately from repeatedCacheHits. Replay older snapshots
with missing counts and high request volume using the improvement holdout.
For card maintenance, verify the current edition, evidence and scope before
each change. Count resolved and closed separately by status. Check the
exported edition and pendingExport after updating a card.
For changes to delegation roles, build the worker and run the foreground Pi
fixture in `review-orchestrator.test.ts`. Assert the child's actual prompt,
empty tool list and parent request total. The native child loads compiled code.
For evidence citations, check HTTP MCP and text JSON against the same schema,
including an incomplete range and a different revision.
For PR feedback, exercise both line buffering and summary delivery. Verify
the bot's identity, old references after PATCH and read-only recovery after
a lost response. Run the [signed integration test](../../../packages/server/test/review-feedback-store.test.ts)
and the [ledger tests](../../../packages/store/test/review-feedback.test.ts) on both databases.
Keep feedback bodies out of review prompts.
For a v2-only rollout, check the mounted file and current database revision as
separate sources. Exercise a configuration publication and confirm that the
runtime rejects an old Agent choice before saving the revision.

## Load by changed interface

| Change | Reference / source |
| --- | --- |
| Prompt discovery, instruction precedence, MCP replay/repair, sandbox processes | [Review runtime](../../../docs/ai/pitfalls/AGENTS.review-runtime.md); prompt-manager, runtime-bundle, mcp-output tests |
| Embedded Pi worker, plugin store/locks, tiered routing, dual-threshold compaction | [Pi runtime](../../../docs/ai/builtin-agent-runtime.md), [plugin store](../../../docs/ai/pi-plugin-store.md), [routing](../../../docs/ai/builtin-agent-routing.md); [upstream sources](../../../docs/ai/sources/builtin-agent.md) |
| Model catalog, workspace groups, quota fallback, live and final usage | [Config and state](../../../docs/ai/pitfalls/AGENTS.config-and-state.md); catalog-service and orchestration tests |
| Hosted candidate verification | [Worker and budget](../../../docs/ai/review-observability.md#候选复核作业) and [dual-store tests](../../../packages/server/test/candidate-shadow.test.ts). Check source pinning, revocation before dispatch, distinct ledger IDs, lease expiry, ciphertext removal and unchanged publication. |
| Risk specialists | [Accounting](../../../docs/ai/review-observability.md#数据完整性专项作业) and [tests](../../../packages/server/test/specialist-review.test.ts). Exercise a clean primary verdict, role grants, configurable batch cap (default four), numeric and unlimited budgets, shared causes, CI origin and revision, cancellation and uncovered risks. Keep role prompts isolated and preserve publication. |
| Memory safety | [Scope and evidence](../../../docs/ai/builtin-agent-whitepaper.md#内存安全专项). Check both diff sides, comments, mixed-language files and independent citations of the anchor and cause. Compare an ownership transfer with missing lifetime evidence. Check the separate request ledger and the extended grant before dispatch. |
| Quality pilot | [Paired replay](../../../docs/ai/review-quality-plan.md#离线配对回放). Pin the same fixtures, tools, model and budget. Check duplicates, new high-risk losses, missing costs and incomplete recovery. Keep synthetic and live evidence separate. |
| Eval candidate verifier | [Shadow comparison](../../../docs/ai/builtin-agent-whitepaper.md#候选复核的影子对照) and [verifier tests](../../../packages/server/test/candidate-verification.test.ts). Keep labels and primary scores out of the request. Test the retry cap at physical dispatch and simulate a lost match without changing primary results. |

For MCP schema changes, update server/client tests and prompt guidance together;
verify host VCS execution and follow-up replay as well as tool discovery.
For tgrep search (architecture §3.17), keep the three surfaces in sync:
`packages/server/src/tgrep-index.ts` (per-workspace cache lifecycle),
`packages/mcp-output/src/search-code.ts` (shared bounded execution), and the
review prompt's search guidance. Keep the snapshot leased through all follow-up
passes and teardown. Container index metadata must name the sandbox-visible
checkout, or tgrep silently scans instead. Verify actual indexed queries with
`--stats`. Search failures fall back to materialized shell reads or VCS context.
For [cross-revision tgrep caching](../../../docs/ai/tgrep-incremental-index.md),
compare searches with a full build on the same archive. Exercise two pinned
revisions while an index update and cache retirement run concurrently. Check
the exact-revision hit and the incremental build as separate outcomes. Keep
the builder in a private Linux namespace with Landlock. Verify a missing or
corrupt posting member is rejected with query-plan sampling off. Keep the
fixed-revision guidance while the review tool contract stays the same.
For live usage, exercise split stdout records before exit and final accounting
after exit; previews must not be added twice. Run applicable final gates from
[the baseline](../../../docs/ai/AGENTS.repository-baseline.md).
