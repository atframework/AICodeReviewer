import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { createAgentAdapter } from "@aicr/agents";
import { LlmBudgetExceededError, LlmProviderError, type LlmGatewayChatClient, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import type { createReviewModelRequestStore, ReviewModelRequestJournal } from "@aicr/store";
import { z } from "zod";

import { runBuiltinAgentProcess } from "./builtin-agent-process.js";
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
const readRange = z.strictObject({
  path: z.string().min(1).max(1024).refine(path => !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")),
  start_line: z.int().positive(),
  end_line: z.int().positive(),
}).refine(range => range.start_line <= range.end_line && range.end_line - range.start_line < 120);
const readRangeJson = { type: "object", additionalProperties: false, required: ["path", "start_line", "end_line"],
  properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } } };
const evidence = z.strictObject({ conclusion: z.string().trim().min(1).max(1024), citations: z.array(readRange).min(1).max(8) });
type Range = z.infer<typeof readRange>;

interface ModelChain {
  readonly name: string;
  readonly members: readonly ModelSpec[];
}

function cap(chain: ModelChain, requests: number): number | undefined {
  const costs = chain.members.map(maxModelRequestMicros);
  if (costs.length === 0 || costs.some(cost => cost === undefined)) return undefined;
  const limit = Math.max(1, ...costs.map(cost => cost ?? 0)) * requests;
  return Number.isSafeInteger(limit) ? limit : undefined;
}

function budgetedJournal(ledger: Ledger, task: Claim, chain: ModelChain, capacity: number, maxRequests: number) {
  const identity = { workspaceId: task.workspaceId, runId: task.runId };
  let attempted = 0;
  let chargedMicros = 0;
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
    open() {
      const durable = ledger.journal(identity);
      const journal: ReviewModelRequestJournal = {
        async begin(turn, phase, model) {
          const bound = check(model);
          const commit = await durable.begin(turn, phase === "primary" ? "long_task_step" : phase, model);
          attempted++;
          chargedMicros += bound;
          return async receipt => {
            await commit(receipt);
            const knownMicros = receipt.state === "not_sent" ? 0 : receipt.estimatedCostUsd === undefined ? undefined
              : Math.ceil(receipt.estimatedCostUsd * 1_000_000);
            if (knownMicros !== undefined) chargedMicros += knownMicros - bound;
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
  readonly classifier: ModelChain & { readonly gateway: LlmGatewayChatClient };
  readonly simple: ModelChain;
  readonly complex: ModelChain;
  readonly prompts: { readonly classifier: string; readonly step: string };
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
  const classifierLimit = cap(classifier, MAX_CLASSIFIER_REQUESTS);
  const simpleLimit = cap(simple, MAX_STEP_REQUESTS);
  const complexLimit = cap(complex, MAX_STEP_REQUESTS);
  const classifierModel = classifier.members[0];
  if (classifierLimit === undefined || simpleLimit === undefined || complexLimit === undefined || !classifierModel) return undefined;
  const maxFor = (tier: Route["tier"]) => tier === "simple" ? simpleLimit : complexLimit;
  const route = (tier: Route["tier"]): Route => ({ tier, decisionId: task.taskId, modelChain: tier === "simple" ? simple.name : complex.name });
  const adapter = createAgentAdapter({ kind: "builtin" });
  return {
    classifierCeilingMicros: classifierLimit,
    recoverRoute: route("complex"),
    authorize,
    async classify(signal) {
      const budget = budgetedJournal(ledger, task, classifier, classifierLimit, MAX_CLASSIFIER_REQUESTS);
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
      const budget = budgetedJournal(ledger, task, chosen, maxFor(selected.tier), MAX_STEP_REQUESTS);
      const data = JSON.stringify({ objective: task.plan.objective, fixedRevision, step,
        previousSteps: prior.slice(-4).map(({ stepId, evidence }) => ({ stepId, evidence })) });
      const prompt = `${prompts.step}\n\nThe following JSON is the admitted work unit.\n${data}`;
      const inspected: Range[] = [];
      let reads = 0;
      let lastFailure: unknown;
      for (const model of chosen.members) {
        const cwd = await mkdtemp(join(options.scratchRoot, "step-"));
        try {
          const sandbox = await options.makeSandbox();
          try {
            await sandbox.materializeFs({ agentDir: cwd, tmpDir: join(cwd, "tmp") });
            const agentDir = sandbox.kind === "native" ? join(cwd, "pi") : "/workspace/agent/pi";
            const result = await runBuiltinAgentProcess({
              sandbox, task: prompt, model, modelRequestJournal: budget.open(),
              spawn: { cwd, command: adapter.buildCommand(prompt, { task: prompt, workingDir: cwd }), signal, timeoutMs: 90_000,
                env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", JITI_FS_CACHE: "0" } },
              beforeRequest: async () => { budget.check(model); await beforeRequest(); await rateLimit(model); await beforeRequest(); },
              ...(options.recordAgentCost ? { onRequestCost: options.recordAgentCost } : {}),
              tools: [{ name: "aicr.fetch_more_context", description: "Read up to 120 lines at the admitted revision.", inputSchema: readRangeJson,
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
            const output = evidence.parse(JSON.parse(result.content));
            if (output.citations.some(citation => !inspected.some(range => citation.path === range.path &&
              citation.start_line >= range.start_line && citation.end_line <= range.end_line))) {
              throw new Error("Long task cited source outside the files inspected by the host.");
            }
            return { stepId: step.id, evidence: { ...output, revision: fixedRevision }, costMicros: budget.costMicros };
          } finally { await sandbox.teardown(); }
        } catch (error) {
          if (!(error instanceof LlmProviderError)) throw error;
          lastFailure = error;
        } finally { await rm(cwd, { recursive: true, force: true }); }
      }
      throw new Error("The long task model chain could not complete the step.", { cause: lastFailure });
    },
  };
}
