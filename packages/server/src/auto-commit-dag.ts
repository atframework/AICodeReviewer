import { contentHashOf, type AutoCommitStore, type CommitBatchRecord, type ReviewEvent } from "@aicr/core";
import type { AgentRun, createAgentOrchestrationStore } from "@aicr/store";
import { reviewEventForBatch, type AutoCommitExecutionResult } from "./auto-commit-runtime.js";
import type { BatchExecutionContext } from "./auto-commit-scheduler.js";
import type { createHostedReviewDag } from "./hosted-review-dag.js";
import type { RuntimeConfigGeneration, RuntimeConfigManager } from "./runtime-config.js";

type Queue = ReturnType<typeof createAgentOrchestrationStore>;
type Outcome = Parameters<Queue["finishHostedBatch"]>[1];

// Manual re-arm changes createdAt and can pin a new configuration. Automatic
// retries keep both, so they share the same DAG and diagnosis contribution.
function operationId(batch: CommitBatchRecord): string {
  const hash = contentHashOf(["auto_commit", batch.batchId, batch.runId, batch.createdAt, batch.configSnapshotId]);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function resultForBatch(batch: CommitBatchRecord): Outcome | undefined {
  const checkpoint = batch.executionCheckpoint;
  if (batch.status === "completed") {
    const result = checkpoint?.result as AutoCommitExecutionResult | undefined;
    if (result?.deliveryPartial) return "publication_partial";
    return result?.reviewRun?.status === "skipped" ? "skipped" : "succeeded";
  }
  if (batch.status !== "skipped" && batch.status !== "dead") return undefined;
  if (batch.lastError === "cancelled_by_user") return "cancelled";
  if (batch.lastError === "queued_timeout") return "skipped";
  const receipts = checkpoint?.publication?.receipts ?? [];
  if (receipts.some(receipt => receipt.status === "pending" || receipt.status === "unknown")
    || checkpoint?.publication?.remote?.operations.some(operation => operation.status === "unknown")) {
    return "publication_unknown";
  }
  if (receipts.some(receipt => receipt.status === "failed")) {
    return receipts.some(receipt => receipt.status === "published") ? "publication_partial" : "publication_rejected";
  }
  return checkpoint?.phase === "publication_pending" ? "publication_unknown" : "review_failed";
}

export function createAutoCommitDag(options: {
  readonly store: AutoCommitStore;
  readonly queue: Queue;
  readonly start: ReturnType<typeof createHostedReviewDag>;
  readonly config: RuntimeConfigManager;
  readonly enabled: (generation: RuntimeConfigGeneration, event: ReviewEvent, resumePublication: boolean) => boolean;
}) {
  const { store, queue } = options;
  let after = "";
  return {
    async prepare(context: BatchExecutionContext, event: ReviewEvent, resumePublication: boolean) {
      const { batch, leaseToken, signal } = context;
      const generation = await options.config.resolveGeneration(batch.configSnapshotId);
      if (!options.enabled(generation, event, resumePublication)) return undefined;
      const id = operationId(batch);
      return options.start({
        owner: "auto_commit", lease: leaseToken, requestId: id, runId: id, admissionId: id,
        revision: batch.head, fixedSource: [batch.sourceNamespace, batch.scopeRef, batch.base, batch.head, batch.members],
        source: { requestId: batch.batchId, runId: batch.runId, revision: batch.head },
        generation, event, preview: false, resumePublication,
        async authorize() {
          signal?.throwIfAborted();
          const found = await store.readBatch(batch.batchId);
          if (!found || operationId(found) !== id || found.status !== "running" || found.leaseToken !== leaseToken ||
            found.leaseExpiry === null || found.leaseExpiry <= Date.now()) throw new Error("The automatic review batch lease was lost.");
        },
      });
    },

    async reconcile(signal: AbortSignal) {
      const roots = await queue.listHostedBatches(after);
      for (const run of roots) {
        signal.throwIfAborted();
        const batch = await store.readBatch(run.source.requestId);
        const outcome = batch && operationId(batch) === run.runId ? resultForBatch(batch)
          : batch || run.deadline <= Date.now() ? "review_receipt_unavailable" : undefined;
        if (outcome) await queue.finishHostedBatch(run, outcome);
        after = run.runId;
      }
      if (roots.length < 16) after = "";
    },

    async source(run: AgentRun, generation: RuntimeConfigGeneration, signal: AbortSignal) {
      signal.throwIfAborted();
      const batch = await store.readBatch(run.source.requestId);
      if (!batch || operationId(batch) !== run.runId || batch.runId !== run.source.runId ||
        batch.workspaceId !== run.workspaceId || batch.head !== run.source.revision ||
        batch.configSnapshotId !== generation.snapshotId || !resultForBatch(batch)) return undefined;
      const [first] = batch.members;
      if (!first) return undefined;
      const members = await store.readMembers([first.memberId]);
      const receiptId = members[0]?.coverReceiptId;
      const receipt = receiptId && await store.getReceipt(receiptId);
      if (!receipt) return undefined;
      return {
        event: reviewEventForBatch({ batch, members, receipt: receipt.receipt }),
        async authorized(current: RuntimeConfigGeneration) {
          signal.throwIfAborted();
          if (!current.config.triggers.some(trigger => trigger.name === batch.triggerName && trigger.enabled !== false)) return false;
          const live = await store.readBatch(batch.batchId);
          return !!live && operationId(live) === run.runId && resultForBatch(live) !== undefined;
        },
      };
    },
  };
}
