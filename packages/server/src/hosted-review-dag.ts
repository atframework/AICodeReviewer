import { contentHashOf, fixedReviewPlanningStrategyName, type AgentPlan, type ReviewEvent } from "@aicr/core";
import type { AgentRun, createAgentOrchestrationStore, createReviewModelRequestStore } from "@aicr/store";
import type { ServerReviewOrchestrationOptions } from "./review-orchestrator.js";
import type { RuntimeConfigGeneration } from "./runtime-config.js";
import { improvementBuild } from "./improvement-build.js";

const acceptance = [{ id: "report", criterion: "Reach a review result for the fixed source and record the publication outcome." }];
const plan: AgentPlan = { base_version: 0, idempotency_key: "fixed_review", root_score: 40, root_signals: ["bounded_compare"],
  nodes: [{ id: "review", kind: "review", score: 40, signals: ["bounded_compare"], depends_on: [],
    scope_refs: ["fixed_source"], acceptance_ids: ["report"], deliverable: "Review the fixed change and record the delivery outcome." }] };
const planDigest = contentHashOf(plan);

export type HostedReviewAttachment = Awaited<ReturnType<ReturnType<typeof createHostedReviewDag>>>;

export function createHostedReviewDag(options: {
  readonly queue: ReturnType<typeof createAgentOrchestrationStore>;
  readonly ledger: ReturnType<typeof createReviewModelRequestStore>;
  readonly improvement: (generation: RuntimeConfigGeneration, event: ReviewEvent) => Promise<AgentRun["improvement"]>;
}) {
  return async (input: {
    readonly requestId: string;
    readonly runId: string;
    readonly source?: AgentRun["source"];
    readonly admissionId: string;
    readonly revision: string;
    readonly fixedSource: unknown;
    readonly event: ReviewEvent;
    readonly generation: RuntimeConfigGeneration;
    readonly authorize: () => Promise<void>;
    readonly preview: boolean;
    readonly resumePublication: boolean;
  } & ({ readonly owner: "review_api" | "im_command"; readonly fence: number }
    | { readonly owner: "auto_commit"; readonly lease: string }
    | { readonly owner: "review_run"; readonly attempt: number })) => {
    const { generation, event, owner, requestId, runId, revision, authorize } = input;
    const key = { taskId: requestId, workspaceId: event.workspaceId };
    const snapshot = generation.snapshotId ?? `file:${generation.fileDigest ?? contentHashOf(generation.config)}`;
    const digest = contentHashOf([input.admissionId, snapshot, input.fixedSource, plan]);
    await authorize();
    const existing = await options.queue.read(key);
    let improvement = existing?.improvement;
    if (!existing) {
      // Adopt the saved delivery into v2 without diagnosing the earlier review execution.
      improvement = input.resumePublication ? undefined : await options.improvement(generation, event).catch(() => {
        console.warn(JSON.stringify({ level: "warn", msg: "Could not prepare the v2 review diagnosis." }));
        return undefined;
      });
      const budget = generation.config.llm.budget?.per_run_usd;
      await options.queue.submit({ ...key, runId, snapshot, digest, source: input.source ?? { requestId, runId, revision },
        objective: "Review the accepted fixed change.", acceptance, mode: input.preview ? "shadow" : "execute",
        budgetMicros: budget === undefined ? Number.MAX_SAFE_INTEGER : Math.floor(budget * 1_000_000),
        deadline: Date.now() + 7 * 86_400_000, maxParallel: 1, promptDigest: planDigest,
        planningStrategy: fixedReviewPlanningStrategyName,
        hostedReview: { owner }, ...(improvement ? { improvement } : {}) },
      { version: 1, attemptId: "host", receiptId: requestId, digest: planDigest, plan, routes: { review: "configured_review_route" } });
    }
    const build = improvement ? await improvementBuild().catch(() => undefined) : undefined;
    const claimed = input.owner === "auto_commit"
      ? await options.queue.claimHostedBatch(key, digest, contentHashOf(input.lease), build)
      : input.owner === "review_run" ? await options.queue.claimHostedReviewRun(key, digest, input.attempt, build)
        : await options.queue.claimHostedReview(key, digest, input.fence, input.owner, build);
    if (!claimed) throw new Error("The v2 review node is already owned or its fixed input changed.");
    const attemptId = claimed;
    await authorize();

    function optionsFor(configured: Partial<ServerReviewOrchestrationOptions> | undefined): Partial<ServerReviewOrchestrationOptions> {
      if (configured?.agentAdapter?.kind !== "builtin") throw new Error("The v2 review requires the built-in agent.");
      return { hostedReviewDag: true, allowDirectFallback: false,
        ...(configured.selectReviewRoute ? { selectReviewRoute: async input => {
          await authorize();
          return configured.selectReviewRoute?.(input);
        } } : {}),
        async beforeAgentCall(model) {
          await authorize();
          await configured.beforeAgentCall?.(model);
        },
        async onUnsupportedAgentReviewTool() {
          try {
            await authorize();
            await options.queue.recordHostedDiagnostic(key, attemptId, "unsupported_review_tool");
          } catch {
            console.warn(JSON.stringify({ level: "warn", msg: "Could not store the v2 review output diagnostic." }));
          }
        },
        ...(improvement ? { async onReviewDiagnosticEvidence(evidence) {
          await authorize();
          await options.queue.recordHostedEvidence(key, attemptId, evidence);
        } } : {}),
        builtinModelRequestJournal: () => options.ledger.journal({ workspaceId: key.workspaceId, runId },
          { version: 1, nodeId: "review", attemptId }),
      };
    }

    return {
      optionsFor,
      ...(input.owner === "review_run" ? {
        async recordDelivery(outcome: Parameters<typeof options.queue.recordHostedReviewDelivery>[2]) {
          if (!await options.queue.recordHostedReviewDelivery(key, attemptId, outcome)) throw new Error("The v2 review attempt was lost.");
        },
      } : {}),
    };
  };
}
