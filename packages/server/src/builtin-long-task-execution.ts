import { LlmBudgetExceededError, LlmProviderError, type LlmGatewayChatClient, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import type { AgentAttempt, createReviewModelRequestStore, ModelRequestPhase, ReviewModelRequestJournal } from "@aicr/store";
import { z } from "zod";

import type { runBuiltinAgentProcess } from "./builtin-agent-process.js";
import { runBuiltinTaskSession } from "./builtin-task-session.js";
import type { createReviewLongTaskWorker } from "./review-long-task-worker.js";
import { maxModelRequestMicros } from "./review-route-shadow-runtime.js";
import { classifyReviewTask } from "./review-task-classifier.js";

type Prepare = Parameters<typeof createReviewLongTaskWorker>[0]["prepare"];
type Claim = Parameters<Prepare>[0];
type Execution = NonNullable<Awaited<ReturnType<Prepare>>>;
type Route = NonNullable<Claim["route"]>;
type Ledger = Pick<ReturnType<typeof createReviewModelRequestStore>, "journal">;

const MAX_CLASSIFIER_REQUESTS = 4;
const MAX_STEP_REQUESTS = 8;
const MAX_STEP_READS = 8;
const MAX_PREREQUISITE_READS = 15;
export const readRange = z.strictObject({
  path: z.string().min(1).max(1024).refine(path => !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")),
  start_line: z.int().positive(),
  end_line: z.int().positive(),
}).refine(range => range.start_line <= range.end_line && range.end_line - range.start_line < 120);
export const readRangeJson = { type: "object", additionalProperties: false, required: ["path", "start_line", "end_line"],
  properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } } };
export const longTaskEvidence = z.strictObject({
  assessment: z.enum(["answered", "inconclusive", "blocked"]),
  conclusion: z.string().trim().min(1).max(1024),
  citations: z.array(readRange).max(8),
  gap: z.string().trim().min(1).max(512).nullable(),
}).refine(value => value.assessment === "answered" ? value.gap === null && value.citations.length > 0 : value.gap !== null,
  "Answered criteria require citations. Unanswered criteria require a gap.");
const prerequisite = z.strictObject({ step_id: z.string().min(1).max(64) });
type Range = z.infer<typeof readRange>;
type Stage = "long_task_step" | "long_task_verify";
type Tool = Parameters<typeof runBuiltinAgentProcess>[0]["tools"][number];

export interface TaskModelChain {
  readonly name: string;
  readonly members: readonly ModelSpec[];
}

export function taskRequestCeiling(chain: TaskModelChain, requests: number): number | undefined {
  const costs = chain.members.map(maxModelRequestMicros);
  if (costs.length === 0 || costs.some(cost => cost === undefined)) return undefined;
  const limit = Math.max(1, ...costs.map(cost => cost ?? 0)) * requests;
  return Number.isSafeInteger(limit) ? limit : undefined;
}

export function budgetedTaskJournal(ledger: Ledger, task: Pick<Claim, "workspaceId" | "runId">, chain: TaskModelChain,
  capacity: number, maxRequests: number, attempt?: AgentAttempt) {
  const identity = { workspaceId: task.workspaceId, runId: task.runId };
  let attempted = 0;
  let chargedMicros = 0;
  let unknownMicros = 0;
  const check = (model: Pick<ModelSpec, "providerId" | "modelId">): number => {
    const priced = chain.members.find(member => member.providerId === model.providerId && member.modelId === model.modelId);
    const bound = priced && maxModelRequestMicros(priced);
    if (attempted >= maxRequests || bound === undefined || chargedMicros + bound > capacity) {
      throw new LlmBudgetExceededError("long_task_reservation", capacity / 1_000_000, (chargedMicros + (bound ?? capacity)) / 1_000_000);
    }
    return bound;
  };
  return {
    check,
    get costMicros() { return chargedMicros; },
    get unknownMicros() { return unknownMicros; },
    open(stage?: ModelRequestPhase) {
      const durable = ledger.journal(identity, attempt ? { version: attempt.version, nodeId: attempt.nodeId, attemptId: attempt.id } : undefined);
      const journal: ReviewModelRequestJournal = {
        async begin(turn, phase, model) {
          const bound = check(model);
          const commit = await durable.begin(turn, phase === "primary" && stage ? stage : phase, model);
          attempted++;
          chargedMicros += bound;
          unknownMicros += bound;
          return async receipt => {
            await commit(receipt);
            const knownMicros = receipt.state === "not_sent" ? 0 : receipt.estimatedCostUsd === undefined ? undefined
              : Math.ceil(receipt.estimatedCostUsd * 1_000_000);
            if (knownMicros !== undefined) {
              chargedMicros += knownMicros - bound;
              unknownMicros -= bound;
            }
          };
        },
      };
      return journal;
    },
  };
}

/** Bind long-task steps to the admitted configuration and the fixed VCS reader. */
export function createBuiltinLongTaskExecution(options: {
  readonly task: Claim;
  readonly classifier: TaskModelChain & { readonly gateway: LlmGatewayChatClient };
  readonly simple: TaskModelChain;
  readonly complex: TaskModelChain;
  readonly prompts: { readonly classifier: string; readonly step: string; readonly verify: string };
  readonly fixedRevision: string;
  readonly authorize: () => Promise<boolean>;
  readonly read: (range: Range, signal: AbortSignal) => Promise<{ readonly content: string; readonly lastLine: number }>;
  readonly rateLimit: (model: ModelSpec) => Promise<void>;
  readonly recordAgentCost?: (cost: number) => void;
  readonly ledger: Ledger;
  readonly makeSandbox: () => SandboxBackend | Promise<SandboxBackend>;
  readonly scratchRoot: string;
}): Execution | undefined {
  const { task, classifier, simple, complex, prompts, fixedRevision, authorize, ledger, rateLimit } = options;
  const classifierLimit = taskRequestCeiling(classifier, MAX_CLASSIFIER_REQUESTS);
  const simpleLimit = taskRequestCeiling(simple, MAX_STEP_REQUESTS);
  const complexLimit = taskRequestCeiling(complex, MAX_STEP_REQUESTS);
  const classifierModel = classifier.members[0];
  if (classifierLimit === undefined || simpleLimit === undefined || complexLimit === undefined || !classifierModel) return undefined;
  const maxFor = (tier: Route["tier"]) => tier === "simple" ? simpleLimit : complexLimit;
  const route = (tier: Route["tier"]): Route => ({ tier, decisionId: task.taskId, modelChain: tier === "simple" ? simple.name : complex.name });
  return {
    classifierCeilingMicros: classifierLimit,
    recoverRoute: route("complex"),
    authorize,
    async classify(signal) {
      const budget = budgetedTaskJournal(ledger, task, classifier, classifierLimit, MAX_CLASSIFIER_REQUESTS);
      const journal = budget.open();
      let turn = 0;
      const content = JSON.stringify({ objective: task.plan.objective, fixedRevision, steps: task.plan.steps });
      const classification = await classifyReviewTask({
        input: { content, highRisk: task.plan.steps.some(step => step.effect !== "read_only"),
          incomplete: false, onlyDocuments: false, digest: task.inputDigest },
        systemPrompt: prompts.classifier, client: classifier.gateway, model: classifierModel, signal,
        beginModelRequest: async model => {
          signal.throwIfAborted();
          if (!await authorize()) throw new Error("Long task source is no longer authorized.");
          return journal.begin(++turn, "classifier", model);
        },
      });
      return { route: route(classification.tier), costMicros: budget.costMicros };
    },
    ceilingFor: (_step, selected) => maxFor(selected.tier),
    async execute({ step, route: selected, prior, signal, beforeRequest }) {
      const chosen = selected.tier === "simple" ? simple : complex;
      if (selected.modelChain !== chosen.name || step.effect !== "read_only") throw new Error("Long task policy cannot execute this step.");
      const budget = budgetedTaskJournal(ledger, task, chosen, maxFor(selected.tier), MAX_STEP_REQUESTS);
      const refs = step.dependsOn;
      const dependencies = refs === undefined ? [] : prior.filter(receipt => refs.includes(receipt.stepId));
      const workUnit = { objective: task.plan.objective, fixedRevision, step };
      if (refs && dependencies.length !== refs.length) {
        const gap = "A declared prerequisite receipt is missing.";
        return { stepId: step.id, costMicros: 0, acceptance: { assessment: "blocked", gap },
          evidence: { conclusion: gap, citations: [], revision: fixedRevision } };
      }
      let prerequisiteReads = 0;
      const dependencyTools: Tool[] = dependencies.length ? [{
        name: "aicr.get_step_evidence",
        description: "Read a bounded receipt for a declared previous step ID.",
        inputSchema: { type: "object", additionalProperties: false, required: ["step_id"],
          properties: { step_id: { type: "string", minLength: 1, maxLength: 64 } } },
        async call(input) {
          const { step_id } = prerequisite.parse(input);
          if (++prerequisiteReads > MAX_PREREQUISITE_READS) throw new Error("Long task prerequisite read limit exceeded.");
          await beforeRequest();
          const receipt = dependencies.find(item => item.stepId === step_id);
          if (!receipt) throw new Error("No declared prerequisite with that ID.");
          return { step_id, acceptance: receipt.acceptance, evidence: receipt.evidence };
        },
      }] : [];

      async function runStage(stage: Stage, template: string, data: object, tools: readonly Tool[]) {
        const prompt = `${template}\n\nThe following JSON is the admitted work unit.\n${JSON.stringify(data)}`;
        let reads = 0;
        let lastFailure: unknown;
        for (const model of chosen.members) {
          const inspected: Range[] = [];
          try {
              const result = await runBuiltinTaskSession({
                scratchRoot: options.scratchRoot, makeSandbox: options.makeSandbox, signal,
                task: prompt, model, modelRequestJournal: budget.open(stage),
                beforeRequest: async () => { budget.check(model); await beforeRequest(); await rateLimit(model); await beforeRequest(); },
                ...(options.recordAgentCost ? { onRequestCost: options.recordAgentCost } : {}),
                tools: [...tools, { name: "aicr.fetch_more_context", description: "Read up to 120 lines at the admitted revision.", inputSchema: readRangeJson,
                  async call(input) {
                    const request = readRange.parse(input);
                    if (++reads > MAX_STEP_READS) throw new Error("Long task source read limit exceeded.");
                    await beforeRequest();
                    const found = await options.read(request, signal);
                    if (!found.content || Buffer.byteLength(found.content) > 16_384 || !Number.isSafeInteger(found.lastLine) ||
                      found.lastLine < request.start_line || found.lastLine > request.end_line) throw new Error("Source result is outside the allowed range.");
                    inspected.push({ ...request, end_line: found.lastLine });
                    return { ...request, end_line: found.lastLine, content: found.content };
                  } }],
              });
              const output = longTaskEvidence.parse(JSON.parse(result.content));
              if (output.citations.some(citation => !inspected.some(range => citation.path === range.path &&
                citation.start_line >= range.start_line && citation.end_line <= range.end_line))) {
                throw new Error("Long task cited source outside the files inspected by the host.");
              }
              return { output, reviewer: { providerId: model.providerId, modelId: model.modelId } };
          } catch (error) {
            if (!(error instanceof LlmProviderError)) throw error;
            lastFailure = error;
          }
        }
        throw new Error("The long task model chain could not complete the stage.", { cause: lastFailure });
      }

      const { output: proposal } = await runStage("long_task_step", prompts.step, {
        ...workUnit,
        previousSteps: refs === undefined ? prior.slice(-4).map(({ stepId, evidence }) => ({ stepId, evidence })) : [],
        prerequisites: dependencies.map(receipt => ({ step_id: receipt.stepId, assessment: receipt.acceptance?.assessment })),
      }, dependencyTools);
      const review = proposal.assessment === "answered"
        ? await runStage("long_task_verify", prompts.verify, { ...workUnit, proposal }, []) : undefined;
      const decision = review?.output ?? proposal;
      return {
        stepId: step.id,
        acceptance: { assessment: decision.assessment, ...(decision.gap ? { gap: decision.gap } : {}),
          ...(review ? { verifier: review.reviewer } : {}) },
        evidence: { conclusion: proposal.conclusion, citations: proposal.citations, revision: fixedRevision,
          ...(review ? { verification: { conclusion: decision.conclusion, citations: decision.citations } } : {}) },
        costMicros: budget.costMicros,
      };
    },
  };
}
