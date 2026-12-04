import { randomUUID } from "node:crypto";

import type { BatchExecutionCheckpoint, PublicationReceipt, RemotePublicationOperation } from "@aicr/core";
import { PublicationJournal } from "@aicr/outputs";
import type { ReviewApiRequestLease, ReviewApiStoredRequest, createReviewApiRequestStore } from "@aicr/store";

import { readResumePublication, receiptStatusForDispatch, type ResumePublicationOutput } from "./auto-commit-runtime.js";
import type { StoredReviewInput, StoredReviewResolution } from "./review-api-requests-http.js";
import type { ReviewOrchestrationContext, ReviewOrchestrationResult, ServerReviewOrchestrationOptions } from "./review-orchestrator.js";

type RequestStore = ReturnType<typeof createReviewApiRequestStore>;
type Publication = NonNullable<BatchExecutionCheckpoint["publication"]>;

interface ApiReviewExecution {
  readonly lease: ReviewApiRequestLease;
  readonly input: StoredReviewInput;
  readonly resolution: StoredReviewResolution;
  readonly signal: AbortSignal;
  readonly checkCurrentGrant: () => Promise<void>;
  readonly publicationRecovery: NonNullable<ReviewOrchestrationContext["publicationRecovery"]>;
  readonly resumePublication?: ResumePublicationOutput;
  readonly onAnalysisComplete: NonNullable<ServerReviewOrchestrationOptions["onAnalysisComplete"]>;
}

class ApiReviewStopped extends Error {
  constructor(readonly code: "lease_lost" | "authorization_revoked" | "cancelled") {
    super(code);
  }
}

function dryRunResult(result: ReviewOrchestrationResult) {
  return {
    dryRunResult: {
      summary: result.outputState.summaries[0]?.markdown.slice(0, 16_384) ?? null,
      skip_reason: result.skipReason ?? null,
      changed_file_count: result.changedFiles.length,
      problem_count: result.problemCount,
      model: { provider_id: result.model.providerId, model_id: result.model.modelId },
      request_count: result.requestCount ?? null,
      total_tokens: result.llmResult.usage?.totalTokens ?? null,
    },
  };
}

export function createReviewApiWorker(options: {
  readonly namespace: string;
  readonly store: RequestStore;
  readonly authorized: (request: ReviewApiStoredRequest, input: StoredReviewInput, resolution: StoredReviewResolution) => Promise<boolean>;
  readonly pruneSessionCheckpoints?: () => Promise<void>;
  readonly pruneGitArtifacts?: () => Promise<void>;
  readonly nextAllowedAt?: (request: ReviewApiStoredRequest) => number | undefined;
  readonly execute: (request: ReviewApiStoredRequest, execution: ApiReviewExecution) => Promise<ReviewOrchestrationResult>;
  readonly onError?: (error: unknown) => void;
  readonly leaseMs?: number;
}) {
  const { namespace, store } = options;
  const owner = randomUUID();
  const shutdown = new AbortController();
  const leaseMs = options.leaseMs ?? 90_000;
  let sweep: Promise<void> | undefined;
  let nextPruneAt = 0;

  async function execute(request: ReviewApiStoredRequest): Promise<void> {
    const lease = request.lease!;
    const key = [namespace, request.requestId, lease] as const;
    const input = request.input as StoredReviewInput;
    const resolution = request.resolution as StoredReviewResolution;
    const stopped = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, stopped.signal]);
    const receipts = new Map<string, PublicationReceipt>();
    const channelFailures = new Map<string, "failed" | "unknown">();
    let output: ResumePublicationOutput | undefined;
    let operations: readonly RemotePublicationOperation[] = [];
    let renewing: Promise<void> | undefined;
    let saving = Promise.resolve();
    let invalidCheckpoint = request.state === "publishing";
    const checkpoint = (): Publication => {
      if (!output) throw new Error("API review publication requires final analysis.");
      return { output, receipts: [...receipts.values()], remote: { version: 1, operations } };
    };
    const renew = async () => {
      signal.throwIfAborted();
      const current = await store.renewExecution(...key, leaseMs);
      if (!current) throw new ApiReviewStopped("lease_lost");
      if (current.cancelRequestedAt !== null) throw new ApiReviewStopped("cancelled");
    };
    const checkCurrentGrant = async () => {
      try {
        await renew();
        if (!(await options.authorized(request, input, resolution))) throw new ApiReviewStopped("authorization_revoked");
        signal.throwIfAborted();
      } catch (error) {
        stopped.abort(error);
        throw error;
      }
    };
    const persist = () => {
      const value = checkpoint();
      const saved = saving.then(async () => {
        signal.throwIfAborted();
        if (!(await store.savePublication(...key, value))) throw new ApiReviewStopped("lease_lost");
      });
      saving = saved.catch((error: unknown) => stopped.abort(error));
      return saved;
    };
    const complete = (state: Parameters<RequestStore["completeExecution"]>[3], errorCode: string | null,
      result?: ReturnType<typeof dryRunResult>) => store.completeExecution(...key, state, errorCode, result);
    const ambiguous = () => invalidCheckpoint || operations.some(operation => operation.status === "unknown") ||
      [...receipts.values()].some(receipt => receipt.status === "unknown" || receipt.status === "pending");
    const heartbeat = setInterval(() => {
      if (renewing || signal.aborted) return;
      renewing = renew().catch((error: unknown) => stopped.abort(error)).finally(() => { renewing = undefined; });
    }, Math.floor(leaseMs / 3));
    heartbeat.unref();
    try {
      if (request.state === "publishing") {
        const saved = request.publication as Publication;
        output = readResumePublication({ phase: "publication_pending", publication: saved });
        if (!output) throw new Error("Missing API review publication checkpoint.");
        operations = saved.remote?.operations ?? [];
        for (const receipt of saved.receipts) receipts.set(receipt.channel, receipt);
        invalidCheckpoint = false;
        if (saved.receipts.some(receipt => (receipt.status === "unknown" || receipt.status === "pending") &&
          !operations.some(operation => operation.channel === receipt.channel))) {
          await complete("publication_unknown", "receipt_unknown");
          return;
        }
      }
      await checkCurrentGrant();
      const journal = new PublicationJournal({
        batchId: request.requestId, operations, signal, beforeWrite: checkCurrentGrant,
        save: async (next) => {
          operations = next;
          await persist();
        },
      });
      const result = await options.execute(request, {
        lease, input, resolution, signal, checkCurrentGrant, ...(output ? { resumePublication: output } : {}),
        async onAnalysisComplete(state, analysis) {
          await checkCurrentGrant();
          if (input.dryRun) return;
          output = { problems: state.problems, summaries: state.summaries,
            ...(state.skipReason !== undefined ? { skipReason: state.skipReason } : {}), ...(analysis ? { analysis } : {}) };
          if (!(await store.startPublishing(...key, checkpoint()))) throw new ApiReviewStopped("lease_lost");
        },
        publicationRecovery: {
          remote: journal,
          skipChannels: [...receipts.values()].filter(receipt => receipt.status === "published").map(receipt => receipt.channel),
          async onChannelStart(channel) {
            await checkCurrentGrant();
            const previous = receipts.get(channel);
            receipts.set(channel, { channel, status: channelFailures.get(channel) ?? "unknown",
              attempts: (previous?.attempts ?? 0) + 1, updatedAt: Date.now() });
            await persist();
          },
          async onChannelResult(result, phase, finalForChannel = true) {
            const mapped = receiptStatusForDispatch(result, phase);
            if (!mapped) return;
            if (result.status === "failed") {
              channelFailures.set(result.channel, mapped.status === "failed" && channelFailures.get(result.channel) !== "unknown" ? "failed" : "unknown");
            }
            const status = channelFailures.get(result.channel) ?? (mapped.status === "published" && !finalForChannel ? "unknown" : mapped.status);
            receipts.set(result.channel, { channel: result.channel, status,
              ...(result.externalId === undefined ? {} : { externalId: result.externalId }),
              attempts: receipts.get(result.channel)?.attempts ?? 1, updatedAt: Date.now() });
            await persist();
          },
        },
      });
      signal.throwIfAborted();
      if (ambiguous()) await complete("publication_unknown", "receipt_unknown");
      else if ([...receipts.values()].some(receipt => receipt.status === "failed")) await complete("failed", "publication_rejected");
      else await complete(result.status === "skipped" ? "skipped" : "succeeded", null, input.dryRun ? dryRunResult(result) : undefined);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      const failure = stopped.signal.reason ?? error;
      if (failure instanceof ApiReviewStopped && failure.code === "lease_lost") return;
      if (!(failure instanceof ApiReviewStopped)) options.onError?.(failure);
      if (ambiguous()) await complete("publication_unknown", "receipt_unknown");
      else if (failure instanceof ApiReviewStopped) await complete("cancelled", failure.code);
      else await complete("failed", "review_execution_failed");
    } finally {
      clearInterval(heartbeat);
      await renewing;
      await saving;
    }
  }

  return {
    tick(): Promise<void> {
      if (shutdown.signal.aborted) return Promise.resolve();
      return sweep ??= (async () => {
        const now = Date.now();
        if (now >= nextPruneAt) {
          nextPruneAt = now + 60_000;
          await store.pruneExpired(namespace);
          await options.pruneSessionCheckpoints?.().catch(error => options.onError?.(error));
          await options.pruneGitArtifacts?.().catch(error => options.onError?.(error));
        }
        for (const candidate of await store.ready(namespace)) {
          if (shutdown.signal.aborted) return;
          // Recover an existing run or publication independently of the
          // window for starting a new run.
          const windowStart = candidate.state === "queued" ? options.nextAllowedAt?.(candidate) : undefined;
          if (windowStart !== undefined && windowStart > Date.now()) {
            await store.deferQueuedExecution(namespace, candidate.requestId, windowStart);
            continue;
          }
          const request = await store.claimExecution(namespace, candidate.requestId, owner, leaseMs);
          if (request) {
            await execute(request);
            return;
          }
        }
      })().finally(() => { sweep = undefined; });
    },
    async close(): Promise<void> {
      shutdown.abort();
      await sweep;
    },
  };
}
