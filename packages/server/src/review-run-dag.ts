import { reviewEventSchema, type ReviewEvent } from "@aicr/core";
import { getReviewRunById, type AgentRun, type StoreDb } from "@aicr/store";
import { receiptStatusForDispatch } from "./auto-commit-runtime.js";
import type { createHostedReviewDag } from "./hosted-review-dag.js";
import { persistFailedRunToStore, persistReviewRunToStore } from "./index.js";
import {
  runReviewOrchestration,
  summarizeReviewOrchestrationForWebhook,
  type ReviewOrchestrationContext,
  type ReviewOrchestrationResult,
  type ServerReviewOrchestrationOptions,
} from "./review-orchestrator.js";
import type { RuntimeConfigGeneration, RuntimeConfigManager } from "./runtime-config.js";

export function reviewRunDeliveryOutcome(result: ReviewOrchestrationResult) {
  const failures = result.dispatchResults.filter((dispatch, index) => {
    if (dispatch.status === "published") return false;
    if (dispatch.status !== "buffered") return true;
    return !result.dispatchResults.slice(index + 1).some(later => later.channel === dispatch.channel &&
      later.status === "published" && (later.raw as { readonly collected?: unknown } | undefined)?.collected !== true);
  });
  if (failures.some(dispatch => receiptStatusForDispatch(dispatch, "summary")?.status !== "failed")) return "publication_unknown";
  const published = result.dispatchResults.some(dispatch => dispatch.status === "published");
  if (failures.length) return published ? "publication_partial" : "publication_rejected";
  if (result.dispatchResults.some(dispatch => receiptStatusForDispatch(dispatch, "summary")?.lastError === "recipient_partial")) {
    return "publication_partial";
  }
  return result.status === "published" || result.status === "dry_run" ? "succeeded" : "skipped";
}

export function createReviewRunDag(options: {
  readonly store: StoreDb;
  readonly start: ReturnType<typeof createHostedReviewDag>;
  readonly config: RuntimeConfigManager;
  readonly enabled: (generation: RuntimeConfigGeneration, event: ReviewEvent) => boolean;
  readonly requireV2: boolean;
}) {
  return {
    async run(context: ReviewOrchestrationContext, orchestration: ServerReviewOrchestrationOptions): Promise<ReviewOrchestrationResult> {
      const following = { ...orchestration, runWithReviewDag: undefined };
      const generation = await options.config.resolveGeneration(context.configSnapshotId ?? null);
      const { reviewEvent: event, runId, signal } = context;
      const preview = orchestration.dryRun === true && event.targetKind === "manual";
      const revision = event.headSha || (preview ? "working_tree" : undefined);
      if (!options.enabled(generation, event)) return runReviewOrchestration(context, following);
      if (!runId || !revision) {
        if (options.requireV2) throw new Error("A v2 review requires a request ID and a fixed revision.");
        return runReviewOrchestration(context, following);
      }
      const dag = await options.start({ owner: "review_run", requestId: runId, runId, admissionId: runId,
        attempt: context.attempt ?? 1, revision, fixedSource: [event.triggerName, event.repoRef, event.baseSha, revision],
        event, generation, preview: orchestration.dryRun === true, resumePublication: false,
        authorize() {
          signal?.throwIfAborted();
          return Promise.resolve();
        },
      });
      if (!dag?.recordDelivery) throw new Error("The v2 review did not claim a delivery receipt.");
      const recordDelivery = dag.recordDelivery;
      const started = Date.now();
      let publicationStarted = false;
      try {
        const result = await runReviewOrchestration({
          ...context,
          hostedDag: true,
          publicationRecovery: {
            ...context.publicationRecovery,
            async onChannelStart(channel) {
              await recordDelivery("started");
              publicationStarted = true;
              await context.publicationRecovery?.onChannelStart?.(channel);
            },
          },
        }, {
          ...following,
          async optionsResolver(active) {
            const configured = await orchestration.optionsResolver?.(active);
            return { ...configured, ...dag.optionsFor(configured) };
          },
        });
        await recordDelivery(reviewRunDeliveryOutcome(result));
        if (preview) await persistReviewRunToStore(options.store, runId, event,
          summarizeReviewOrchestrationForWebhook(result), Date.now() - started, started, { strict: true });
        return { ...result, orchestrationTaskId: runId };
      } catch (error) {
        if (preview) await persistFailedRunToStore(options.store, runId, event, Date.now() - started, started, error);
        if (publicationStarted && !signal?.aborted) {
          throw Object.assign(new Error("Review publishing had already started.", { cause: error }), { retryable: false });
        }
        throw error;
      }
    },

    async source(run: AgentRun, _generation: RuntimeConfigGeneration, signal: AbortSignal) {
      signal.throwIfAborted();
      const row = await getReviewRunById(options.store, run.source.runId);
      if (!row?.reviewEventJson || row.workspaceId !== run.workspaceId) return undefined;
      const parsed = reviewEventSchema.safeParse(JSON.parse(row.reviewEventJson));
      if (!parsed.success) return undefined;
      const event = parsed.data;
      const localPreview = run.mode === "shadow" && event.targetKind === "manual" && run.source.revision === "working_tree";
      if (!localPreview && row.headSha !== run.source.revision) return undefined;
      return { event, authorized: async ({ config }: RuntimeConfigGeneration) =>
        run.mode === "shadow" && event.targetKind === "manual"
        || config.triggers.some(trigger => trigger.name === event.triggerName && trigger.enabled !== false) };
    },
  };
}
