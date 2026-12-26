import { buildKnowledgeScopeKey, makeSourceRef, readTemporaryScope, TEMP_SCOPE_COLLECTION,
  type ReviewKnowledgeDelta } from "@aicr/knowledge";
import { createSdkError, digestStructured, ErrorCode, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ChangeStatusResult } from "@aicr/plugin-sdk/contracts/source";
import type { Queue } from "@aicr/plugin-sdk/contracts/storage";
import type { ReviewRunRecord } from "@aicr/review";

import { auditMutation } from "../bootstrap/diagnostics.js";

import type { configureKnowledgeMaintenance } from "./knowledge-maintenance.js";
import { temporaryKnowledgeIdentity, temporaryKnowledgeWindow } from "./knowledge-scopes.js";
import { diffReader, type EvidenceManifest } from "./maintenance-diff.js";

type RecoveryOptions = Pick<Parameters<typeof configureKnowledgeMaintenance>[0],
  "stateStore" | "authorize" | "resolveConfig" | "source" | "readBody" | "now" | "modelPrice" | "modelRevision">;

export interface RecoveryRequest {
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly sourceRevision: string;
  readonly deltaKey: string;
  readonly confirm?: string;
  readonly actor?: string;
}

export interface KnowledgeCoverage {
  readonly operationKey?: string;
  readonly manifest: EvidenceManifest;
  readonly scope: string;
  readonly sourceRevision: string;
  readonly status: ChangeStatusResult;
  readonly blockBytes: number;
  readonly recordedAt: number;
}

export interface RecoveryApproval {
  readonly operationKey?: string;
  readonly previewId: string;
  readonly proof: string;
  readonly at: number;
  readonly targetRevision?: string;
  readonly failed?: string;
}

export const deltaKeyFor = (run: ReviewRunRecord, purpose: "formal" | "temporary") =>
  run.workspaceUid + ":" + purpose + ":" + run.runId;
export const recoveryKey = (run: ReviewRunRecord) => ({ collection: "review_knowledge_recovery", key: deltaKeyFor(run, "formal") });
export const progressKey = (key: string) => ({ collection: "review_knowledge_progress", key });
export const coverageKey = (key: string) => ({ collection: "review_knowledge_coverage", key });

export function temporaryScope(run: ReviewRunRecord, binding: string) {
  return buildKnowledgeScopeKey({
    workspaceUid: run.workspaceUid, purpose: "temporary", permissionDomain: binding,
    repositoryId: run.revisions.repositoryId, changeIdentity: temporaryKnowledgeIdentity(run.intent),
    changeOpenSeq: run.intent.changeOpenSeq ?? 1, revisionWindow: temporaryKnowledgeWindow(run.revisions),
  });
}

export function maintenanceBlockBytes(input: RecoveryOptions, run: ReviewRunRecord) {
  const config = input.resolveConfig(run.workspaceUid);
  const chain = config?.knowledge.maintenance_chain;
  const primary = chain ? config?.resolvedChains[chain]?.primary : undefined;
  const model = primary ? input.modelPrice(run.workspaceUid, primary) : undefined;
  const window = Math.min(config?.context.model_window_tokens ?? Infinity, model?.contextWindow ?? Infinity,
    config?.context.max_input_tokens ?? Infinity, model?.maxInputTokens ?? Infinity);
  // Bound only the in-flight working set. Each block is drained, never a cap on
  // evidence bytes. Leave room for quoted patch data, instructions and facts.
  return Math.max(4, Math.floor(Math.min(window / 2, 64 * 1024)));
}

export function recoveryProof(input: RecoveryOptions, run: ReviewRunRecord, binding: string, status: ChangeStatusResult,
  manifest: EvidenceManifest) {
  const config = input.resolveConfig(run.workspaceUid);
  const chain = config?.knowledge.maintenance_chain;
  return digestStructured([run.workspaceUid, run.runId, run.revisions, binding, status.targetRevision, manifest,
    config?.knowledge.trusted_integration_ref, chain && config?.resolvedChains[chain], input.modelRevision?.(run.workspaceUid)]);
}

/** Recompute paths from the immutable source rather than trusting a legacy
 * truncated job payload or an administrator-supplied list. */
export async function maintenancePaths(input: RecoveryOptions, run: ReviewRunRecord, call: Call) {
  const revisions = run.revisions;
  const base = revisions.diffBaseRevision ?? revisions.baseRevision;
  const paths = new Set<string>();
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await input.source.listChanges({ repo: revisions.repositoryId,
      ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
      ...(base ? { base } : {}), head: revisions.headRevision, ...(cursor ? { cursor } : {}) }, call);
    for (const item of page.items) {
      if (item.oldPath) paths.add(item.oldPath);
      paths.add(item.path);
    }
    cursor = page.next;
    if ((!cursor && page.truncated) || (cursor && seen.has(cursor))) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_coverage_incomplete");
    }
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...paths];
}

export function configureKnowledgeRecovery(input: RecoveryOptions & { readonly queue?: Queue }) {
  return async (request: RecoveryRequest, call: Call) => {
    const { workspaceUid, repositoryId, sourceRevision, deltaKey, confirm, actor } = request;
    const denied = () => createSdkError(ErrorCode.Denied, "errors.knowledge_recovery_denied");
    if (workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId) || !deltaKey.startsWith(workspaceUid + ":") ||
        (confirm && !actor?.trim())) throw denied();
    const prefix = deltaKey.startsWith(workspaceUid + ":temporary:") ? "temporary" : "formal";
    const runId = deltaKey.slice((workspaceUid + ":" + prefix + ":").length);
    const runRef = { collection: "review_run", key: runId };
    const row = await input.stateStore.read<ReviewRunRecord>(runRef, call);
    const run = row?.value;
    if (!row || !run || run.workspaceUid !== workspaceUid || run.revisions.repositoryId !== repositoryId ||
        run.revisions.headRevision !== sourceRevision || run.status !== "completed" || run.issueInput || run.comparison ||
        run.intent.isFork || run.revisions.isFork || (run.intent.sourceRepositoryId && run.intent.sourceRepositoryId !== repositoryId) ||
        run.revisions.headRevision.startsWith("@=") || deltaKeyFor(run, prefix) !== deltaKey) {
      throw denied();
    }
    const binding = input.authorize(run, call);
    const original = { collection: "review_knowledge_delta", key: deltaKey };
    const delta = await input.stateStore.read<ReviewKnowledgeDelta>(original, call);
    const temp = prefix === "temporary" ? await readTemporaryScope(input.stateStore, temporaryScope(run, binding), call) : undefined;
    // After temporary evidence expires we can still re-read the original run's
    // immutable revisions after an actual merge. No expired knowledge is read.
    if (!delta && !(temp?.value.status === "sealed_merged" && temp.value.lastRevision === sourceRevision)) throw denied();
    if (delta && (delta.value.rootRunId !== runId || delta.value.workspaceUid !== workspaceUid ||
        delta.value.purpose !== prefix || delta.value.sourceRevision !== sourceRevision ||
        delta.value.repositoryId !== repositoryId)) throw denied();
    const config = input.resolveConfig(workspaceUid);
    if (!config) throw denied();
    const status = await input.source.changeStatus?.({ repo: repositoryId,
      ...(run.revisions.repositoryPath ? { repositoryPath: run.revisions.repositoryPath } : {}),
      changeRef: makeSourceRef(config.knowledge.trusted_integration_ref, sourceRevision, workspaceUid),
    }, call) ?? { state: "unknown" as const };
    const paths = await maintenancePaths(input, run, call);
    const formalKey = deltaKeyFor(run, "formal");
    const existingCoverage = await input.stateStore.read<KnowledgeCoverage>(coverageKey(formalKey), call);
    const reader = diffReader(input, run, paths, existingCoverage?.value.blockBytes ?? maintenanceBlockBytes(input, run));
    const manifest = await reader.inspect(call);
    const formal = await input.stateStore.read<ReviewKnowledgeDelta>({ collection: original.collection, key: formalKey }, call);
    const approval = await input.stateStore.read<RecoveryApproval>(recoveryKey(run), call);
    const progress = await input.stateStore.read<{ reviewed: number }>(progressKey(formalKey), call);
    // v1.2.0 used the original queue ID for receipt lookup. If the job is
    // no longer identifiable, a dead-letter replay cannot be priced safely.
    const legacy = formal && !existingCoverage && !approval?.value.operationKey && formal.value.maintenanceStatus !== "completed";
    const originalJob = legacy ? (await input.queue?.inspect?.({ workspaceUid, status: "dead", limit: 200 }, call))?.items
      .find((item) => item.workspace === workspaceUid && item.topic === "review.maintain_knowledge" && item.key === runId) : undefined;
    const operationKey = existingCoverage?.value.operationKey ?? approval?.value.operationKey ?? originalJob?.jobId;
    const proof = recoveryProof(input, run, binding, status, manifest);
    const previewId = digestStructured([proof, operationKey, deltaKey, row.version, delta?.version, temp?.version,
      formal?.version, progress?.version, approval?.version, existingCoverage?.version]);
    const chain = config.knowledge.maintenance_chain;
    const primary = chain && config.resolvedChains[chain]?.primary;
    const price = primary ? input.modelPrice(workspaceUid, primary) : undefined;
    const remaining = manifest.parts.slice(progress?.value.reviewed ?? 0);
    const estimatedInputTokens = remaining.reduce((total, part) => total + Math.ceil((part.end - part.start) / 3), 0);
    const reasonCode = legacy && !operationKey ? "errors.knowledge_original_receipt_required"
      : status.state !== "integrated" ? status.reasonCode ?? "errors.knowledge_source_not_integrated"
      : !chain ? "errors.knowledge_maintenance_unconfigured"
        : manifest.uncovered.length || manifest.parts.some((part) => !part.paths.length) ? "errors.knowledge_coverage_incomplete" : undefined;
    const result = {
      repositoryId, sourceRevision, deltaKey, previousPurpose: prefix, previewId,
      ...(status.targetRevision ? { targetRevision: status.targetRevision } : {}),
      paths: paths.length, bytes: manifest.bytes, parts: manifest.parts.length,
      uncovered: manifest.uncovered, binaryPaths: manifest.binaryPaths ?? [], remainingParts: remaining.length, estimatedInputTokens,
      ...(price ? { estimatedInputMicros: Math.ceil(estimatedInputTokens * price.inputPerMTokMicros / 1_000_000) } : {}),
      ...(reasonCode ? { reasonCode } : {}),
    };
    if (formal?.value.maintenanceStatus === "completed") return { ...result, status: "completed" as const, remainingParts: 0 };
    if (approval && !approval.value.failed && (!confirm || confirm === approval.value.previewId)) {
      return { ...result, status: "pending" as const, previewId: approval.value.previewId };
    }
    if (!confirm) return { ...result, status: reasonCode ? "blocked" as const : "preview" as const };
    if (!actor?.trim()) throw denied();
    if ((approval && !approval.value.failed) || previewId !== confirm || reasonCode || input.authorize(run, call) !== binding) {
      throw createSdkError(ErrorCode.Conflict, "errors.knowledge_recovery_stale");
    }
    const at = input.now();
    await input.stateStore.commit({
      preconditions: [
        { ...runRef, expectedVersion: row.version }, { ...original, expectedVersion: delta?.version ?? null },
        ...(prefix === "temporary" ? [{ collection: original.collection, key: formalKey, expectedVersion: formal?.version ?? null }] : []),
        ...(temp ? [{ collection: TEMP_SCOPE_COLLECTION, key: temp.key, expectedVersion: temp.version }] : []),
        { ...progressKey(formalKey), expectedVersion: progress?.version ?? null },
        { ...coverageKey(formalKey), expectedVersion: existingCoverage?.version ?? null },
        { ...recoveryKey(run), expectedVersion: approval?.version ?? null },
      ],
      mutations: [
        { ...recoveryKey(run), op: "put", value: { previewId, proof, at, ...(operationKey ? { operationKey } : {}),
          ...(status.targetRevision ? { targetRevision: status.targetRevision } : {}) } satisfies RecoveryApproval },
        auditMutation({ type: "knowledge", action: "knowledge.recover", actor, workspaceUid,
          target: deltaKey, eventId: previewId }, at, call.operationId),
      ],
      outbox: [{ topic: "review.maintain_knowledge", key: "recovery:" + previewId, dueAt: at,
        payload: { workspaceUid, runId, changedPaths: paths } }],
    }, call);
    return { ...result, status: "pending" as const };
  };
}
