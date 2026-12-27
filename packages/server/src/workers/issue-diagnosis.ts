import { BUILTIN_SPECIALIST_ROLES, TARGETED_SUBAGENT_ROLES } from "@aicr/plugin-policy-specialists";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { AdminIssueAnalysis, AdminIssueCard } from "@aicr/plugin-sdk/browser";
import { issueDiagnosisSchema } from "@aicr/plugin-sdk/contracts/admin-diagnostics";
import type { ModelProvider, ModelReply } from "@aicr/plugin-sdk/contracts/model";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import {
  BACKGROUND_MODEL_DEFERRED, backgroundModelJobWindow, decodeReply, rejectedBeforeGeneration, replyKey,
  resolveBackgroundBudgetPolicy, type EffectiveWorkspacePlatformConfig,
} from "@aicr/runtime";

import { CARDS, type configureDiagnostics } from "../bootstrap/diagnostics.js";
import type { configureModelObservations, ModelObservation } from "../bootstrap/model-observations.js";
import type { BackgroundReplies } from "./background-replies.js";

export const ISSUE_DIAGNOSIS = "issue_diagnosis";
const INTERVAL = 5 * 60_000;
const BATCH_SIZE = 12;

type Facts = Pick<AdminIssueAnalysis, "recovered" | "pendingCost">;
type Counts = Facts & { seen: number; unverified: number };
type Item = { card: AdminIssueCard; facts: Facts; missing: number; fresh: Counts; count: number };
type Progress = Record<string, { count: number; at: number }>;
type Claim = { expiresAt: number; through: Progress; items: { cardId: string; version: number; count: number; facts: Facts }[] };
type Diagnostics = ReturnType<typeof configureDiagnostics>;

const empty: Counts = { seen: 0, unverified: 0, recovered: 0, pendingCost: 0 };

function logical(row: ModelObservation) {
  return digestStructured([row.workspaceUid, row.logicalCallId, row.runId, row.sampleId, row.role, row.dimension, row.candidateId]);
}

// Only link physical failures with their original event receipt and a later,
// non-truncated success. A new run on the same binding proves nothing.
async function collectFacts(rows: ModelObservation[], cards: AdminIssueCard[], through: Progress, diagnostics: Diagnostics, call: Call) {
  const ids = new Set(cards.map(card => card.cardId));
  const relevant = new Set(cards.map(card => JSON.stringify([card.stage, card.reasonCode])));
  const latest = new Map<string, number>();
  const replies = new Map<string, number>();
  for (const row of rows) {
    if (row.success && !row.truncated && row.logicalCallId) {
      const key = logical(row);
      replies.set(key, Math.max(row.startedAt, replies.get(key) ?? 0));
      if (row.completeResponse && !row.usage?.usageMissing && row.usage?.costMicros !== undefined) {
        latest.set(key, Math.max(row.startedAt, latest.get(key) ?? 0));
      }
    }
  }
  const counts = new Map<string, { total: Counts; fresh: Counts }>();
  for (const row of rows) {
    if (row.success || row.dimension === ISSUE_DIAGNOSIS ||
        !relevant.has(JSON.stringify([row.role, row.error ?? "model_failed"]))) continue;
    const receipt = await diagnostics.eventCard(row.workspaceUid, row.physicalCallId, call);
    if (!receipt || !ids.has(receipt.cardId)) continue;
    const id = receipt.cardId;
    const previous = counts.get(id);
    const key = logical(row);
    const end = row.startedAt + row.latencyMs;
    const recovered = (latest.get(key) ?? -1) >= end;
    const unverified = !recovered && (replies.get(key) ?? -1) >= end;
    const unknown = (row.usage?.costMicros === undefined || row.usage.usageMissing) &&
      !rejectedBeforeGeneration(row.error, row.status);
    const add = (base = empty) => ({ seen: base.seen + 1, recovered: base.recovered + Number(recovered),
      unverified: base.unverified + Number(unverified), pendingCost: base.pendingCost + Number(!!unknown) });
    // Legacy events have no sequence. They belong to the first batch only.
    const fresh = !through[id] || (receipt.sequence ?? 0) > through[id].count;
    counts.set(id, { total: add(previous?.total), fresh: fresh ? add(previous?.fresh) : previous?.fresh ?? empty });
  }
  return counts;
}

// Stages can be supplied by plugins. Send only known operational terms and
// aggregates, never free-form errors, run IDs, bindings, identifiers or reports.
const stages = new Set([
  "dispatch.feishu_invalid_json", "dispatch.feishu_invalid_code", "dispatch.feishu_conflicting_codes",
  ...[19007, 19021, 19022, 19024, 9499, 11232].map(code => "dispatch.feishu_code_" + code),
  ...BUILTIN_SPECIALIST_ROLES.map(role => role.roleId), ...TARGETED_SUBAGENT_ROLES, "primary", "verifier", "extractor", "routing", "review", "dispatch",
  "knowledge_audit_coverage", "knowledge_audit_extraction", "knowledge_maintenance", "feedback_classification"]);
const reasons = new Set(["timeout", "cancelled", "rate_limit", "concurrency_limit", "transport_error", "unknown", "rejected",
  "quota_exhausted", "model_unavailable", "errors.review_graph_incomplete", "review_failed", "errors.pi_context_limit_exceeded", "errors.review_failed",
  "errors.model_cost_unconfirmed", "errors.review_evaluation_failed", "errors.loop_guard_exceeded"]);

function summary({ card, fresh, count }: Item, index: number) {
  return { index, category: card.category, stage: stages.has(card.stage) ? card.stage : "other",
    reason: reasons.has(card.reasonCode) ? card.reasonCode : "other", count,
    missing: card.category === "model" ? count - fresh.seen : 0, unverified: fresh.unverified, recovered: fresh.recovered, pendingCost: fresh.pendingCost };
}

function batchId(uid: string, items: Pick<Item, "card">[]) {
  return ISSUE_DIAGNOSIS + "-" + digestStructured([uid, items.map(({ card }) => [card.cardId, card.count])]);
}

function interpret(response: ModelReply, items: Item[], threshold: number, at: number): AdminIssueAnalysis[] {
  if (response.finishReason !== "stop" || response.toolCalls.length) throw new Error("invalid_diagnosis");
  const payload: unknown = JSON.parse(response.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1"));
  // Some classifiers mirror the input array. Only the envelope may vary.
  const parsed = issueDiagnosisSchema.safeParse(Array.isArray(payload) ? { items: payload } : payload);
  if (!parsed.success || parsed.data.items.length !== items.length) throw new Error("invalid_diagnosis");
  const byIndex = new Map(parsed.data.items.map(item => [item.index, item]));
  return items.map(({ facts, missing }, i) => {
    const row = byIndex.get(i);
    if (!row) throw new Error("invalid_diagnosis");
    const { confidence, note, nextStep, outcome } = row;
    return { ...facts, source: "model", at, confidence, note, nextStep,
      outcome: missing > 0 || confidence < threshold ? "uncertain" : outcome };
  });
}

export function configureIssueDiagnosis(input: {
  store: StateStore;
  now: () => number;
  diagnostics: Diagnostics;
  observations: Pick<ReturnType<typeof configureModelObservations>, "window">;
  backgroundReplies?: Pick<BackgroundReplies, "forCall">;
  resolveConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  authorized: (workspace: WorkspaceId) => boolean;
  model: (uid: WorkspaceUid, config: EffectiveWorkspacePlatformConfig, check: (call: Call) => Promise<void>) => Pick<ModelProvider, "complete">;
}) {
  const { diagnostics, now, store } = input;

  // v1.2.7 rejected bare arrays after settling the request. The private store
  // retains the reply for seven days. Rebuild only untouched first batches and
  // require the original ordered card IDs and event counts to match exactly.
  // If any card changed, skip its whole batch rather than realigning indices.
  async function recover(uid: WorkspaceUid, candidates: Item[], rows: ModelObservation[],
    feedback: EffectiveWorkspacePlatformConfig["feedback"], call: Call) {
    const replies = input.backgroundReplies;
    if (!replies || !candidates.length) return;
    const permitted = () => {
      const current = input.resolveConfig(uid)?.feedback;
      return input.authorized(call.scope.workspaceId) && current?.classification_chain === feedback.classification_chain &&
        current?.confidence_threshold === feedback.confidence_threshold;
    };
    const byBatch = new Map<string, ModelObservation | null>();
    for (const row of rows) {
      if (row.workspaceUid !== uid || row.dimension !== ISSUE_DIAGNOSIS || row.role !== ISSUE_DIAGNOSIS ||
          !row.success || !row.sampleId) continue;
      byBatch.set(row.sampleId, byBatch.has(row.sampleId) ? null : row);
    }
    for (let start = 0; start < candidates.length; start++) {
      for (let size = 1; size <= BATCH_SIZE && start + size <= candidates.length; size++) {
        const group = candidates.slice(start, start + size);
        const row = byBatch.get(batchId(uid, group));
        if (!row?.completeResponse || row.requestedChain !== feedback.classification_chain ||
            row.truncated || row.usage?.costMicros === undefined || row.usage.usageMissing ||
            !row.physicalCallId.startsWith("background-") || !row.logicalCallId) continue;
        if (!permitted()) return;
        let results: AdminIssueAnalysis[];
        try {
          const key = replyKey(row.physicalCallId.slice("background-".length));
          const saved = await replies.forCall(uid, row.logicalCallId).readReply(key, call);
          if (!saved) break;
          results = interpret(decodeReply(saved), group, feedback.confidence_threshold, now());
        } catch {
          // Missing, revoked or still-invalid replies must never cause a send.
          call.signal.throwIfAborted();
          break;
        }
        // A partial commit would destroy the batch identity needed on restart.
        if (!permitted()) return;
        await diagnostics.saveAnalyses(group.map(({ card }, i) => ({ card, result: results[i]! })), call);
        start += size - 1;
        break;
      }
    }
  }

  const recheck = new Map<string, number>();
  async function analyze(workspace: string, base: Call) {
    const uid = workspace as WorkspaceUid;
    const workspaceId = workspace as WorkspaceId;
    if (!input.authorized(workspaceId)) return;
    const window = backgroundModelJobWindow(now());
    window.signal = AbortSignal.any([base.signal, window.signal]);
    const call: Call = { ...base, ...window, scope: { ...base.scope, workspaceUid: uid, workspaceId,
      signal: window.signal, deadlineMs: window.deadlineMs } };
    const lock = { collection: "admin_issue_diagnosis", key: digestStructured(uid) };
    const prior = await store.read<Claim>(lock, call);
    if (prior && prior.value.expiresAt > now()) return;
    const authorizedWorkspaces = [workspace];
    const through = prior?.value.through ?? {};
    // Maintain the last attempted event sequence even if the card changed during dispatch.
    // A later incident can be diagnosed independently, without re-submitting the old batch.
    async function release(claim: Claim, expectedVersion: number, deferred = false) {
      if (!deferred) for (const { cardId, count } of claim.items) through[cardId] = { count, at: now() };
      const value: Claim = { items: [], through, expiresAt: deferred ? now() + INTERVAL : 0 };
      await store.commit({ preconditions: [], mutations: [{ ...lock, op: "put", value, expectedVersion }] }, call);
    }
    if (prior?.value.items.length) {
      // If a process died after dispatch we cannot prove whether it was billed.
      // Fence those card versions before admitting a differently grouped request.
      for (const item of prior.value.items) {
        const card = await diagnostics.issueDetail({ authorizedWorkspaces, cardId: item.cardId }, call);
        if (card.version === item.version) await diagnostics.saveAnalysis(card, {
          ...item.facts, source: "system", outcome: "uncertain", reason: "interrupted", at: now(),
        }, call);
      }
      await release(prior.value, prior.version);
      return;
    }
    const config = input.resolveConfig(uid);
    if (!config) return;
    const chain = config.feedback.classification_chain;
    const open: AdminIssueCard[] = [];
    const refreshPending = (recheck.get(workspace) ?? 0) <= now();
    const restore = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await diagnostics.listIssues({ authorizedWorkspaces, status: "open", limit: 200, ...(cursor && { cursor }) }, call);
      for (const card of page.items) {
        if (refreshPending && input.backgroundReplies && chain && card.analysis?.reason === "invalid_or_failed_diagnosis" &&
            card.analysis.source === "system" && card.analysis.outcome === "unavailable" &&
            card.analysis.at > now() - 7 * 86_400_000 && card.version === card.count + 1 &&
            !card.history.length && through[card.cardId]?.count === card.count) {
          restore.add(card.cardId);
          open.push(card);
          continue;
        }
        const lastAttempt = through[card.cardId]?.at ?? card.firstAt;
        if (card.lastAt > now() - INTERVAL && lastAttempt > now() - 3 * INTERVAL) continue;
        if (!card.analysis || card.analysis.outcome === "deferred" ||
            (card.analysis.reason === "classification_unconfigured" && chain) ||
            (card.category === "model" && (card.lastAt > now() - 3_600_000 ||
              refreshPending && card.lastAt > now() - 30 * 86_400_000))) open.push(card);
      }
      cursor = page.next;
    } while (cursor);
    if (!open.length) return;
    const models = open.filter(card => card.category === "model");
    const from = open.reduce((min, card) => Math.min(min, card.firstAt), now());
    const rows = models.length || restore.size ? await input.observations.window([uid], from, now(), call) : [];
    const evidence = models.length ? await collectFacts(rows, models, through, diagnostics, call) : undefined;
    if (refreshPending) recheck.set(workspace, now() + 3_600_000);
    const items: Item[] = [];
    const previous: Item[] = [];
    // Fresh cards must progress even when an older batch has no available capacity.
    for (const card of open.reverse().sort((a, b) => Number(!!a.analysis) - Number(!!b.analysis))) {
      const old = card.analysis;
      const counts = evidence?.get(card.cardId);
      const { seen, recovered, pendingCost } = counts?.total ?? empty;
      const facts = { recovered, pendingCost };
      const count = card.count - (through[card.cardId]?.count ?? 0);
      const missing = card.category === "model" ? card.count - seen : 0;
      // Expiration is not a receipt. Only complete coverage may lower a pending count.
      if (old && missing) {
        facts.recovered = Math.max(old.recovered, facts.recovered);
        facts.pendingCost = Math.max(old.pendingCost, facts.pendingCost);
      }
      if (!missing && facts.recovered === card.count && !facts.pendingCost) {
        await diagnostics.saveAnalysis(card, { ...facts, source: "evidence", outcome: "recovered", at: now() }, call);
      } else if (old && old.outcome !== "deferred" && old.reason !== "classification_unconfigured") {
        if (old.recovered !== facts.recovered || old.pendingCost !== facts.pendingCost) {
          await diagnostics.saveAnalysis(card, { ...old, ...facts, at: now() }, call);
        } else if (restore.has(card.cardId)) {
          previous.push({ card, facts, missing, count, fresh: empty });
        }
      } else if (!chain) {
        if (old?.reason !== "classification_unconfigured") await diagnostics.saveAnalysis(card, {
          ...facts, source: "system", outcome: "unavailable", reason: "classification_unconfigured", at: now(),
        }, call);
      } else if (count > 0 && items.length < BATCH_SIZE) {
        items.push({ card, facts, missing, count, fresh: counts?.fresh ?? empty });
      }
    }
    await recover(uid, previous, rows, config.feedback, call);
    if (!items.length || !chain) return;
    const claim: Claim = { through, items: items.map(({ card: { cardId, version, count }, facts }) => ({ cardId, version, count, facts })),
      expiresAt: call.deadlineMs };
    const guards = claim.items.map(item => ({ collection: CARDS, key: item.cardId, expectedVersion: item.version }));
    try {
      await store.commit({ preconditions: guards, mutations: [{ ...lock, op: "put", value: claim,
        expectedVersion: prior?.version ?? null }] }, call);
    } catch (error) {
      if (error instanceof SdkError && error.code === ErrorCode.Conflict) return;
      throw error;
    }
    const expectedVersion = (prior?.version ?? 0) + 1;
    let stale = false;
    const check = async (scope: Call) => {
      const live = input.resolveConfig(uid);
      if (!input.authorized(workspaceId) || !live || digestStructured(live) !== digestStructured(config)) {
        stale = true;
        throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      }
      try {
        await store.commit({ preconditions: [...guards, { ...lock, expectedVersion }], mutations: [] }, scope);
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        stale = true;
        throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
      }
    };
    let results: AdminIssueAnalysis[];
    try {
      await check(call);
      const response = await input.model(uid, config, check).complete({
        purpose: ISSUE_DIAGNOSIS, modelRef: chain, limits: { currency: resolveBackgroundBudgetPolicy(config.background_budget).currency },
        messages: [
          { role: "system", content: [
            "Triage operational review failures using only supplied facts. Return JSON only, an object with array items.",
            "For each index return exactly index, outcome (monitor, investigate or uncertain), confidence (0-1), note and nextStep.",
            "Keep each text under 200 characters. Explain likely causes, distinguish evidence from hypotheses, suggest a read-only check.",
            "Recovered counts later successful requests. Pending costs may overlap. Missing counts unavailable failure receipts. Do not claim a fix or settled charges.",
            "Unverified counts later responses without proof of completion and cost. Do not describe them as recovery.",
            "Old cancellations may include timeouts. Never suggest resending, spending money or changing state.",
            config.language === "zh-CN" ? "请用简体中文作答。" : "Write the explanations in English.",
          ].join("\n") },
          { role: "user", content: JSON.stringify(items.map(summary)) },
        ],
      }, { ...call, operationId: batchId(uid, items) });
      results = interpret(response, items, config.feedback.confidence_threshold, now());
    } catch (error) {
      if (stale) {
        await release(claim, expectedVersion, true);
        return;
      }
      const deferred = error instanceof SdkError && error.messageKey === BACKGROUND_MODEL_DEFERRED;
      const uncertain = error instanceof SdkError && error.messageKey === "errors.model_cost_unconfirmed";
      results = items.map(({ facts }) => ({
        ...facts, source: "system", at: now(), outcome: deferred ? "deferred" : uncertain ? "uncertain" : "unavailable",
        reason: deferred ? "budget_or_capacity" : uncertain ? "cost_unconfirmed" : "invalid_or_failed_diagnosis",
      }));
    }
    if (!input.authorized(workspaceId)) return;
    for (const [i, result] of results.entries()) {
      const card = items[i]!.card;
      const old = card.analysis;
      if (result.outcome === "deferred" && old?.outcome === "deferred" &&
          old.recovered === result.recovered && old.pendingCost === result.pendingCost) continue;
      await diagnostics.saveAnalysis(card, result, call);
    }
    await release(claim, expectedVersion, results[0]?.outcome === "deferred");
  }

  let next = 0;
  let index = 0;
  async function processNext(workspaces: readonly string[], makeCall: () => Call) {
    if (!workspaces.length || now() < next) return { processed: false };
    const workspace = workspaces[index++]!;
    if (index >= workspaces.length) {
      next = now() + INTERVAL;
      index = 0;
    }
    await analyze(workspace, makeCall());
    return { processed: true };
  }
  return { analyze, processNext };
}
