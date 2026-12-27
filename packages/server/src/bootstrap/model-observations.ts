import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { AdminAnalyticsView, ModelQualityRow, ModelTelemetryRow } from "@aicr/plugin-sdk/browser";
import type { CacheUsage, ModelAttribution, ModelProvider, ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { isModelRequestTimeout, rejectedBeforeGeneration, type ModelLimits } from "@aicr/runtime";

import type { Assignment } from "../workers/chain-evaluation.js";
import type { configureReviewFeedback } from "../workers/review-feedback.js";

const COLLECTION = "model_physical_call";
const DAY = 86_400_000;

export interface ModelObservation extends ModelAttribution {
  readonly physicalCallId: string;
  readonly workspaceUid: string;
  readonly executedBinding: string;
  readonly executedProvider: string;
  readonly executedModel: string;
  readonly modelSource: "gateway" | "binding" | "unknown";
  readonly reasoningEffort: string | null;
  readonly maxOutputTokens: number | null;
  readonly capabilityVersion?: string;
  readonly startedAt: number;
  readonly latencyMs: number;
  readonly success: boolean;
  readonly error?: string;
  readonly status?: number;
  readonly usage?: CacheUsage;
  /** Older observations did not distinguish an interrupted reply from a completed one. */
  readonly completeResponse?: boolean;
  readonly truncated: boolean;
  readonly continuation: boolean;
}

function groupBy<T>(items: readonly T[], key: (item: T) => unknown[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = JSON.stringify(key(item));
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups.values();
}

function identity(row: ModelObservation) {
  return [row.executedProvider, row.executedModel, row.reasoningEffort];
}

function percentile(sorted: number[], p: number) {
  return sorted[Math.ceil(p * sorted.length) - 1]!;
}

/** Aggregate only after authorization and time filtering, so p95 is computed
 * from the merged population and never from per-workspace percentiles. */
type Outcome = Awaited<ReturnType<ReturnType<typeof configureReviewFeedback>["outcomes"]>>[number] & { workspaceUid: string };
const decisionKey = (row: ModelObservation) => JSON.stringify([row.workspaceUid, row.logicalCallId]);
const sampleKey = (row: Pick<ModelObservation, "workspaceUid" | "sampleId" | "role" | "dimension" | "candidateId">) =>
  JSON.stringify([row.workspaceUid, row.sampleId, row.dimension, row.role, row.candidateId]);

export function aggregateModelCalls(rows: readonly ModelObservation[], assignments: readonly Assignment[] = [], outcomes: readonly Outcome[] = []): Pick<AdminAnalyticsView, "models" | "quality"> {
  const models: ModelTelemetryRow[] = [];
  const decisionsWithFallback = new Set(rows.filter((row) => row.fallbackDepth > 0).map(decisionKey));
  for (const group of groupBy(rows, identity)) {
    const first = group[0]!;
    const calls = group.length;
    const decisions = [...new Set(group.map(decisionKey))];
    const successes = group.filter((row) => row.success).length;
    const latencies = group.map((row) => row.latencyMs).sort((a, b) => a - b);
    const total = (key: keyof CacheUsage) => {
      const available = group.flatMap(({ usage }) => typeof usage?.[key] === "number" && !usage.usageMissing ? [usage[key] as number] : []);
      return available.length ? available.reduce((sum, value) => sum + value, 0) : null;
    };
    const outputTokens = total("outputTokens");
    const reasoningTokens = total("reasoningTokens");
    const content = group.flatMap(({ usage }) => !usage?.usageMissing && usage?.outputTokens !== undefined &&
      usage.reasoningTokens !== undefined ? [Math.max(0, usage.outputTokens - usage.reasoningTokens)] : []);
    const knownCache = group.filter((row) => row.usage?.cacheReadTokens !== undefined && !row.usage.usageMissing);
    models.push({
      provider: first.executedProvider, model: first.executedModel, reasoningEffort: first.reasoningEffort,
      calls, decisions: decisions.length, successes, failures: calls - successes,
      successRate: successes / calls, errorRate: (calls - successes) / calls,
      rateLimitRate: group.filter((row) => row.status === 429).length / calls,
      fallbackRate: decisions.filter((id) => decisionsWithFallback.has(id)).length / decisions.length,
      p50Ms: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95),
      inputTokens: total("inputTokens"), outputTokens, reasoningTokens,
      contentTokens: content.length ? content.reduce((sum, value) => sum + value, 0) : null,
      cacheReadTokens: total("cacheReadTokens"), cacheWriteTokens: total("cacheWriteTokens"),
      cacheHitRate: knownCache.length ? knownCache.filter((row) => row.usage!.cacheReadTokens! > 0).length / knownCache.length : null,
      truncationRate: group.filter((row) => row.truncated).length / calls,
      continuations: group.filter((row) => row.continuation).length, costMicros: total("costMicros"),
      pendingCostCalls: group.filter((row) => (row.usage?.costMicros === undefined || row.usage.usageMissing) &&
        (row.success || !rejectedBeforeGeneration(row.error, row.status))).length,
    });
  }
  const labels = new Map(assignments.map((assigned) => [sampleKey(assigned), assigned]));
  const feedback = new Map<string, Outcome[]>();
  for (const item of outcomes) {
    if (!item.originNodeId || !["confirmed", "false_positive", "duplicate"].includes(item.category ?? "")) continue;
    const id = JSON.stringify([item.workspaceUid, item.runId + ":" + item.originNodeId]);
    const existing = feedback.get(id);
    if (existing) existing.push(item);
    else feedback.set(id, [item]);
  }
  const samples = [];
  for (const group of groupBy(rows.filter((item) => item.success), (item) =>
    [item.workspaceUid, item.sampleId, item.dimension, item.role, item.candidateId])) {
    const first = group[0]!;
    const trial = labels.get(sampleKey(first));
    if (first.candidateId && !trial?.completed) continue;
    const findings = !first.candidateId && (first.dimension === "main" || first.dimension === "specialists")
      ? feedback.get(JSON.stringify([first.workspaceUid, first.sampleId])) : undefined;
    const verdict = trial?.comparison?.agreed ?? (findings?.length ? findings.every((item) => item.category === "confirmed") : undefined);
    const mixed = new Set(group.map((item) => JSON.stringify(identity(item)))).size > 1;
    samples.push({ verdict, findings, dimension: first.dimension, role: first.role, complexity: first.complexity ?? null,
      candidateId: first.candidateId ?? null, requestedChain: first.requestedChain,
      provider: mixed ? null : first.executedProvider, model: mixed ? "mixed_fallback" : first.executedModel,
      mixedFallback: mixed, reasoningEffort: mixed ? null : first.reasoningEffort,
      fallback: group.some((row) => row.fallbackDepth > 0) });
  }
  const quality: ModelQualityRow[] = [];
  for (const group of groupBy(samples, (row) => [row.dimension, row.role, row.complexity, row.candidateId, row.requestedChain,
    row.provider, row.model, row.reasoningEffort])) {
    const count = (category: string) => group.reduce((sum, row) =>
      sum + (row.findings?.filter((item) => item.category === category).length ?? 0), 0);
    const { verdict: _verdict, findings: _findings, fallback: _fallback, ...first } = group[0]!;
    quality.push({ ...first, confirmed: count("confirmed"), falsePositive: count("false_positive"), duplicate: count("duplicate"), samples: group.length, comparable: group.filter((item) => item.verdict !== undefined).length,
      agreements: group.filter((item) => item.verdict === true).length,
      fallbackRate: group.filter(({ fallback }) => fallback).length / group.length });
  }
  return { models, quality };
}

export function configureModelObservations(input: {
  store: StateStore;
  now: () => number;
  onFailure?: (observation: ModelObservation, call: Call) => Promise<void>;
}) {
  const { store, now } = input;

  async function record(row: ModelObservation, call: Call) {
    const key = { collection: COLLECTION, key: digestStructured(row.workspaceUid) + ":" + digestStructured(row.physicalCallId) };
    // Settlement remains safe after a cancelled request or a lost worker lease.
    const { queueLease: _lease, ...base } = call;
    const signal = AbortSignal.timeout(10_000);
    const deadlineMs = Date.now() + 10_000;
    const scope = { ...base, fence: 0, signal, deadlineMs, scope: { ...base.scope, signal, deadlineMs } };
    for (let attempt = 0; attempt < 8; attempt++) {
      const previous = await store.read<ModelObservation>(key, scope);
      let value = row;
      if (previous) {
        const old = previous.value.usage;
        if (!row.usage || row.usage.usageMissing) return;
        // An incomplete receipt may carry placeholder zeros. A complete
        // receipt wins, and subsequent deliveries only fill absent fields.
        const usage = old?.usageMissing ? row.usage : { ...row.usage, ...old };
        if (old && digestStructured(old) === digestStructured(usage)) return;
        value = { ...previous.value, usage };
      }
      try {
        await store.commit({ preconditions: [{ ...key, expectedVersion: previous?.version ?? null }],
          mutations: [{ ...key, op: "put", value }] }, scope);
      } catch (error) {
        if (error instanceof SdkError && error.code === ErrorCode.Conflict) continue;
        throw error;
      }
      if (!row.success && !previous) await input.onFailure?.(row, scope);
      return;
    }
    throw createSdkError(ErrorCode.Conflict, "errors.model_observation_conflict");
  }

  async function complete(model: ModelProvider, limits: ModelLimits, request: ModelRequest, call: Call) {
    call.signal.throwIfAborted();
    const startedAt = now();
    let response: ModelReply | undefined;
    let failure: unknown;
    try {
      response = await model.complete(request, call);
      return response;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const effort = request.providerOptions?.["reasoning_effort"];
      // The HTTP adapter wraps both user cancellation and a request timeout
      // as Cancelled. Preserve the first abort reason before reporting it.
      const timedOut = isModelRequestTimeout(failure, call.signal);
      const error = timedOut ? ErrorCode.Timeout :
        failure instanceof SdkError ? String(failure.args["reasonCode"] ?? failure.code) : "transport_error";
      const status = failure instanceof SdkError ? failure.args["status"] : undefined;
      await record({
        ...request.attribution ?? { logicalCallId: call.logicalCallId, requestedChain: request.modelRef, fallbackDepth: 0,
          role: request.purpose, dimension: request.purpose, sampleId: call.operationId },
        physicalCallId: call.callId, workspaceUid: call.scope.workspaceUid ?? call.scope.workspaceId,
        executedBinding: request.modelRef, executedProvider: limits.provider ?? "unknown",
        executedModel: response?.executedModel ?? limits.model ?? "unknown",
        modelSource: response?.executedModel ? "gateway" : limits.model ? "binding" : "unknown",
        ...(limits.capabilityVersion ? { capabilityVersion: limits.capabilityVersion } : {}),
        reasoningEffort: typeof effort === "string" ? effort : null, maxOutputTokens: request.limits.maxTokens ?? null,
        startedAt, latencyMs: Math.max(0, now() - startedAt), success: !!response,
        ...(!response ? { error } : {}), ...(typeof status === "number" ? { status } : {}),
        ...(response?.usage ? { usage: response.usage } : {}),
        ...(response && { completeResponse: (response.finishReason === "stop" && !!response.content.trim()) ||
          (response.finishReason === "tool_calls" && !!response.toolCalls.length) }),
        truncated: response?.finishReason === "length", continuation: request.outputContinuation === true,
      }, call).catch(() => console.error("model_observation_record_failed"));
    }
  }

  async function window(workspaces: readonly string[], from: number, to: number, call: Call) {
    const rows: ModelObservation[] = [];
    for (const workspace of new Set(workspaces)) {
      let cursor: string | undefined;
      do {
        const page = await store.scan<ModelObservation>({ collection: COLLECTION, prefix: digestStructured(workspace) + ":",
          limit: 512, ...(cursor ? { cursor } : {}) }, call);
        for (const { value } of page.items) {
          if (value.workspaceUid === workspace && value.startedAt >= from && value.startedAt <= to) rows.push(value);
        }
        cursor = page.next;
      } while (cursor);
    }
    return rows;
  }

  let nextSweep = 0;
  async function sweep(call: Call) {
    if (now() < nextSweep) return;
    let cursor: string | undefined;
    do {
      const page = await store.scan<ModelObservation>({ collection: COLLECTION, limit: 256, ...(cursor ? { cursor } : {}) }, call);
      const expired = page.items.filter(({ value }) => value.startedAt < now() - 30 * DAY);
      if (expired.length) await store.commit({ preconditions: expired.map(({ key, version }) =>
        ({ collection: COLLECTION, key, expectedVersion: version })), mutations: expired.map(({ key }) =>
        ({ collection: COLLECTION, key, op: "delete" })) }, call);
      cursor = page.next;
    } while (cursor);
    nextSweep = now() + 3_600_000;
    return true;
  }
  return { complete, record, window, sweep };
}
