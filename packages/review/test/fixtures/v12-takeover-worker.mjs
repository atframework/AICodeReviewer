// Use the compiled platform and separate OS processes so a process.exit here
// cannot leave a live Pi session, a timer, or any in-memory retry state.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { REVIEW_DETAIL_COLLECTIONS, ReviewPipeline } from "../../dist/index.js";
import { BackgroundBudgetLedger, LoopGuardLedger, SubscriptionPools, TimelineStore } from "../../../runtime/dist/index.js";
import { createSdkError, ErrorCode, RetryClass } from "../../../plugin-sdk/dist/index.js";
import { createTestCall, createTestScope } from "../../../plugin-sdk/dist/testing/index.js";
import { DEFAULT_LOOP_GUARD_CONFIG } from "../../../plugin-sdk/dist/contracts/telemetry.js";
import { BuiltinTool } from "../../../plugin-sdk/dist/contracts/tool.js";
import { createLocalAuthBundle } from "../../../../plugins/auth/local/dist/index.js";
import { createPiAgentEngine } from "../../../../plugins/engine/pi/dist/index.js";
import { createDagPlanner, createRootCauseJoiner, readBuiltinSpecialistPrompt, resolveBuiltinSpecialistRoles } from "../../../../plugins/policy/specialists/dist/index.js";
import { createFilesystemBlobStore } from "../../../../plugins/storage/filesystem/dist/index.js";
import { createPostgresStorageBundle } from "../../../../plugins/storage/postgres/dist/index.js";
import { createSqliteStorageBundle } from "../../../../plugins/storage/sqlite/dist/index.js";
import { createPinnedFileTools } from "../../../../plugins/tools/files/dist/index.js";
import { createGitRevisionSource } from "../../../../plugins/vcs/git/dist/index.js";

const [dir, backend, scenario, phase, base, head] = process.argv.slice(2);
const now = () => Date.now() + Number(phase) * 10_000;
const log = (data) => appendFileSync(join(dir, "events"), JSON.stringify({ phase, ...data }) + "\n");
const db = backend === "sqlite"
  ? createSqliteStorageBundle({ dbPath: join(dir, "takeover.sqlite"), now })
  : createPostgresStorageBundle({ namespace: basename(dir), connectionString: process.env.AICR_PG_TEST_URL, now });
await db.ensureSchema?.();
const { blobStore } = createFilesystemBlobStore({ rootDir: join(dir, "blobs"), now });
const git = createGitRevisionSource({ repositories: { demo: join(dir, "repo") }, now });
const workspaceUid = "takeover";
const principal = { domain: "local", externalId: "admin", authStrength: "password", scopes: ["workspace_admin", "workspace:takeover"] };
const pools = { a: "one", b: "two", c: "one", d: "two" };
const chainLimit = scenario === "chain_limit" ? 2 : scenario === "default" ? 3 : 4;
const guardLimit = scenario === "guard_limit" ? 2 : scenario === "default" ? 3 : 4;
const chain = (requestedChain, primary, ...fallbacks) => ({
  requestedChain, primary, fallbacks, maxAttempts: chainLimit,
  candidates: [primary, ...fallbacks].map((binding) => ({ binding, reasoning_effort: "effort-" + binding })),
});
const plan = {
  chains: { quick: chain("quick", "a", "b", "c", "d"), elevated: chain("elevated", "e"), route: chain("route", "r") },
  guardAttempts: guardLimit, maxAttempts: chainLimit, policies: {}, pools, locale: "en",
  routing: { enabled: true, chain: "route", timeout_ms: 5_000, fallback_tier: "medium", eval_candidates: [],
    tier_chains: { simple: "quick", medium: "elevated", high: "elevated" } },
};
const sustained = scenario === "pool_stays_busy";
const timedBusy = scenario === "timeout_busy";
const busy = scenario === "pool_busy" || sustained || timedBusy;
let releaseHeld;
let checks = 0;
let waiting = false;
if (busy) {
  plan.policies.two = { max_parallel: 1 };
  if (phase === "0") {
    // Leave the pool occupied until the worker exits. Its ticket expires before takeover.
    const held = await new SubscriptionPools(db.stateStore, now).acquire("two", plan.policies.two,
      { purpose: "formal_review", role: "primary" }, createTestCall({
        fence: 0, deadlineMs: now() + 5_000, scope: createTestScope({ workspaceId: workspaceUid, workspaceUid }),
      }));
    if (held.blocked) throw Error("missing test capacity");
    if (sustained) releaseHeld = held.finish;
  }
}
const interrupted = scenario === "interrupted";
const comparison = scenario.startsWith("comparison_");
const roles = resolveBuiltinSpecialistRoles(["configuration", "reliability", "compatibility"], {
  configuration: { mode: "required" },
});
let injectConflict = scenario === "receipt_conflict";
const stateStore = {
  ...db.stateStore,
  async read(key, call) {
    if (sustained && waiting && key.collection === "model_subscription_pool") {
      log({ capacityCheck: ++checks });
      if (checks === 3) await releaseHeld();
    }
    return db.stateStore.read(key, call);
  },
  async commit(input, call) {
    const primaryReceipt = phase === "0" && input.mutations.some(({ collection, value }) =>
      collection === "background_budget" && value.formalSettledCalls === 3);
    const withReply = input.mutations.some(({ collection }) => collection === "timeline_run_meta");
    if (primaryReceipt && withReply && injectConflict) {
      injectConflict = false;
      log({ injected: "receipt_conflict" });
      throw createSdkError(ErrorCode.Conflict, "errors.conflict");
    }
    const receipt = await db.stateStore.commit(input, call);
    for (const mutation of input.mutations) {
      if (mutation.collection === "background_budget") {
        log({ settled: mutation.value.formalSettledMicros, calls: mutation.value.formalSettledCalls, withReply,
          detached: !call.queueLease && !call.signal.aborted && call.fence === 0 });
        if (primaryReceipt && (scenario === "after_receipt" || scenario === "cancel_after_receipt")) process.exit(87);
      }
      if (mutation.collection !== "review_model_retry" || !mutation.value?.logicalCallId) continue;
      const { status, modelIndex, attempt, notBeforeMs, deadlineMs, history, logicalCallId } = mutation.value;
      log({ status, modelIndex, attempt, notBeforeMs, deadlineMs, history, logicalCallId });
      if (scenario === "route" && phase === "0" && status === "settled" && logicalCallId.includes(":short:")) process.exit(84);
      if (interrupted && phase === "1" && status === "waiting_retry") process.exit(81);
      if (sustained && status === "waiting_retry") waiting = true;
      if (busy && !sustained && phase === "0" && status === "waiting_retry") process.exit(85);
      if (!interrupted && !busy && phase === "0" && status === "ready" && modelIndex === 1) process.exit(82);
    }
    return receipt;
  },
};
const opts = {
  now, leaseTtlMs: 5_000, stateStore, queue: db.queue, blobStore,
  timelineStore: new TimelineStore({ stateStore, blobStore, now, detailCollections: REVIEW_DETAIL_COLLECTIONS }),
  budgetLedger: new BackgroundBudgetLedger(stateStore, now),
  loopGuard: new LoopGuardLedger(stateStore),
  resolveGuardConfig: () => ({ ...DEFAULT_LOOP_GUARD_CONFIG, max_logical_decision_attempts: guardLimit }),
  authorizer: createLocalAuthBundle({ users: [], now }).authorizer,
  revisionSource: git.source, readVcsBody: (id) => git.readCachedBody(id),
  resolveModelPolicy: () => plan,
  resolveModelChain: () => ({ ...plan.chains.quick, rateLimitPools: pools }),
  specialistPolicy: {
    planner: createDagPlanner(), joiner: createRootCauseJoiner(), promptFor: readBuiltinSpecialistPrompt,
    resolve: () => ({ roles, maxParallel: 8, maxPerReview: 6 }),
  },
  createAgentEngine: (options) => createPiAgentEngine({
    ...options,
    recordEvent(event) {
      if (sustained && event.type === "model.request") log({ request: true });
      if (event.type === "tool.completed") log({ tool: event.payload.name, failed: event.payload.failed });
      return options.recordEvent(event);
    },
  }),
  createToolsForRun(revisions) {
    const tools = createPinnedFileTools({ source: git.source, revisions, readBody: (id) => git.readCachedBody(id) });
    return { provider: tools.provider, getStagedFindings: () => tools.stagedFindings,
      getStagedSummary: () => tools.stagedSummaries[0], getSkipReason: () => tools.skipReasons[0] };
  },
  ...(comparison ? { comparisonModel: () => scenario.startsWith("comparison_admission_") ? {
    ...opts.modelProvider,
    async comparisonNotSent(id) {
      return scenario === "comparison_admission_released" && readFileSync(join(dir, "released"), "utf8") === id;
    },
    async completeComparison(request, scope, onDispatch) {
      if (request.attribution.role === "primary" && phase === "0") {
        if (scenario === "comparison_admission_released") {
          await onDispatch();
          writeFileSync(join(dir, "released"), scope.callId);
          process.exit(91);
        }
        if (scenario === "comparison_admission_crash") process.exit(90);
        if (request.modelRef === "a") throw createSdkError(ErrorCode.Timeout, "errors.fixture_before_send", {
          retryClass: RetryClass.Transient,
        });
      }
      await onDispatch();
      return opts.modelProvider.complete(request, scope);
    },
  } : opts.modelProvider } : {}),
  modelProvider: {
    async complete(request) {
      const role = request.attribution.role;
      const previous = request.messages.filter(({ role }) => role === "tool").length;
      const choices = request.tools?.find(({ name }) => name === BuiltinTool.PublishSummary)
        ?.inputSchema.properties.additionalSpecialists?.items.properties.roleId.enum;
      const upstream = request.messages.some(({ content }) => content.includes("Configuration examined."));
      log({ role, previous, upstream, choices, model: request.modelRef, effort: request.providerOptions?.reasoning_effort, sentAt: now() });
      const reply = (content, toolCalls = []) => ({ content, requestId: randomUUID(), toolCalls,
        finishReason: toolCalls.length ? "tool_calls" : "stop", usage: { inputTokens: 10, outputTokens: 2, costMicros: 3 } });
      if (role === "routing") return reply(JSON.stringify({ complexity: "simple", risks: ["configuration"], reason: "one setting" }));
      if (busy && role === "configuration" && request.modelRef === "a") {
        if (timedBusy) throw createSdkError(ErrorCode.Timeout, "errors.model_request_timeout");
        throw createSdkError(ErrorCode.RateLimited, "errors.limited", {
          retryClass: RetryClass.Transient, retryAfterMs: 60_000, args: { reasonCode: "rate_limit" },
        });
      }
      if (busy && role === "primary") return reply("Finished.");
      if (scenario === "comparison_unconfirmed" && request.attribution.dimension === "comparison" && role === "configuration") {
        throw createSdkError(ErrorCode.Conflict, "errors.model_cost_unconfirmed", { retryClass: RetryClass.Permanent });
      }
      if (role === "configuration") return reply(JSON.stringify({ summary: "Configuration examined.", findings: [] }));
      if (role === "compatibility") return reply(JSON.stringify({ summary: "Compatibility examined.", findings: [] }));
      if (role === "reliability") return reply("Recovery examined.");
      if (comparison) {
        if (request.attribution.dimension === "comparison") {
          if (scenario === "comparison_in_flight" && phase === "0") process.exit(88);
          if (scenario === "comparison_timeout") throw createSdkError(ErrorCode.Timeout, "errors.model_request_timeout");
        }
        return reply("Finished.");
      }
      if (scenario === "late_reply") {
        await pipeline.cancelReview({ runId: request.attribution.runId, workspaceUid, principal, reason: "cancelled" });
        return reply("A late reply must be charged once but must not publish a report.");
      }
      if (scenario === "in_flight" && phase === "0") process.exit(83);
      if (scenario === "timeout" && request.modelRef === "a") {
        throw createSdkError(ErrorCode.Timeout, "errors.model_request_timeout");
      }
      if (["timeout", "receipt_conflict", "after_receipt", "cancel_after_receipt"].includes(scenario)) return reply("Finished.");
      if (interrupted && !previous) return reply("", [{ id: "summary-call", name: BuiltinTool.PublishSummary, args: {
        summary: "Main review.", additionalSpecialists: [
          { roleId: "reliability", reason: "inspect retry", evidence: "unbounded retry for writes" },
          { roleId: "compatibility", reason: "inspect schema", evidence: "configuration version" },
        ],
      } }]);
      if (interrupted && phase === "1") throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable",
        { retryClass: RetryClass.Transient, retryAfterMs: 500 });
      if (interrupted || scenario === "route" || (scenario === "fourth" && request.modelRef === "d")) return reply("Finished.");
      throw createSdkError(ErrorCode.TransportError, "errors.model_upstream_unavailable",
        { retryClass: RetryClass.Transient, args: { reasonCode: "model_unavailable" } });
    },
  },
  async onPhaseCheckpoint(name, runId) {
    if (scenario === "comparison_replay" && phase === "0" && runId.startsWith("comparison-") && name === "after_first_model_call") process.exit(89);
    if (interrupted && phase === "0" && name === "after_first_model_call") process.exit(80);
  },
};
const pipeline = new ReviewPipeline(opts);
try {
  if (phase === "0") {
    const { runId } = await pipeline.submitReview({
      workspaceUid, principal, targetRef: { base, head },
      intent: { sourceInstanceId: "api", sourceEventId: "retry", repositoryId: "demo", targetKind: "commit", targetId: head, action: "review" },
    });
    writeFileSync(join(dir, "run"), runId);
    if (comparison) {
      const call = createTestCall({ fence: 0, deadlineMs: now() + 5_000, scope: createTestScope({ workspaceId: workspaceUid, workspaceUid }) });
      const formal = await pipeline.processNextJob("formal");
      if (formal.status !== "completed") throw Error("missing formal report");
      const update = await pipeline.prepareSharedSkillComparison(runId, call);
      await stateStore.commit(update, call);
      writeFileSync(join(dir, "run"), update.outbox[0].key);
    }
  }
  if (phase === "1" && scenario === "cancel_after_receipt") {
    await pipeline.cancelReview({ runId: readFileSync(join(dir, "run"), "utf8"), workspaceUid, principal, reason: "cancelled" });
  }
  const result = await pipeline.processNextJob("worker-" + phase, comparison ? "comparison" : "review");
  const { run } = await pipeline.getRun(readFileSync(join(dir, "run"), "utf8"), workspaceUid, principal);
  log({ result, report: run.report, routing: run.routing, selection: run.specialistSelection, error: run.errorCode });
} finally {
  await db.close();
}
