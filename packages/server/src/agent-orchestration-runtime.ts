import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { agentCriterion, agentPlanSubmission, agentRubricVersion, agentScoreWeights, contentHashOf, DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB,
  reviewMemoryScope, resolveSearchTgrepConfig, scoreBasedPlanningStrategyName, selectOrchestrationModel, validateAgentPlan,
  type AgentPlanNode, type OrchestrationConfig, type ReviewEvent } from "@aicr/core";
import { LlmProviderError, type LlmGatewayChatClient, type ModelSpec } from "@aicr/llm";
import type { SandboxBackend } from "@aicr/sandbox";
import { IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE, type AgentAttempt, type AgentDiagnosticSignal, type AgentNodeResult, type AgentRun,
  type createAgentOrchestrationStore, type createReviewModelRequestStore, type ImprovementResolution } from "@aicr/store";
import { z } from "zod";
import { cleanImprovementExports, executeAgentImprovement, hasPublishedImprovementLibrary, improvementLeaseMs,
  InvalidImprovementLibrary, publishImprovementLibrary } from "./agent-improvement-loop.js";
import { loadTgrepStrategyEvaluation } from "./tgrep-strategy-evaluation.js";
import { budgetedTaskJournal, longTaskEvidence, readRange, readRangeJson, taskRequestCeiling, type TaskModelChain } from "./builtin-long-task-execution.js";
import { runBuiltinTaskSession } from "./builtin-task-session.js";
import type { createAgentFileMemory } from "./agent-file-memory.js";
import type { createAutoCommitDag } from "./auto-commit-dag.js";
import type { createReviewRunDag } from "./review-run-dag.js";
import type { createReviewApiRuntime } from "./review-api-runtime.js";
import { summarizeLongTaskUsage } from "./review-long-task-runtime.js";
import type { RuntimeConfigGeneration, RuntimeConfigManager } from "./runtime-config.js";
import { improvementBuild } from "./improvement-build.js";

type Queue = ReturnType<typeof createAgentOrchestrationStore>;
type Source = ReturnType<typeof createReviewApiRuntime>["prepareFixedWork"];
type Range = z.infer<typeof readRange>;
type Stage = AgentAttempt["role"];
type Tool = Parameters<typeof runBuiltinTaskSession>[0]["tools"][number];

export const agentOrchestrationSubmission = z.strictObject({
  operation_id: z.uuid(),
  workspace_id: z.string().min(1).max(128),
  source_request_id: z.uuid(),
  objective: z.string().trim().min(1).max(768),
  acceptance: z.array(agentCriterion).min(1).max(16).refine(items => new Set(items.map(item => item.id)).size === items.length),
  budget_micros: z.int().min(1).max(100_000_000),
  timeout_seconds: z.int().min(15).max(3600),
});

const scopeRef = "fixed_source";
const planToolSchema = z.toJSONSchema(agentPlanSubmission);
const leaseMs = 45_000;
const planRequests = 4;
const nodeRequests = 8;
const improvementCleanupIntervalMs = 60 * 60 * 1000;
const runKey = (run: AgentRun) => ({ taskId: run.taskId, workspaceId: run.workspaceId });

function snapshot(generation: RuntimeConfigGeneration) {
  return generation.snapshotId ?? `file:${generation.fileDigest ?? contentHashOf(generation.config)}`;
}

async function verifiedResolution(generation: RuntimeConfigGeneration, resolution: ImprovementResolution) {
  if (resolution.fix === IMPROVEMENT_CLOSED_WITHOUT_EVIDENCE || resolution.verifiedScope) return resolution;
  return { ...resolution, verifiedScope: { build: await improvementBuild(), snapshot: snapshot(generation) } };
}

function nodeChain(policy: OrchestrationConfig, node: AgentPlanNode) {
  const override = node.kind === "execute" ? undefined : policy.stages?.[node.kind]?.model_chain;
  return override ?? selectOrchestrationModel(policy.execution_tiers ?? [], node.score)?.model_chain;
}

function view(run: AgentRun) {
  const active = run.plans.find(plan => plan.version === run.activeVersion);
  return { task_id: run.taskId, run_id: run.runId, workspace_id: run.workspaceId, mode: run.mode,
    status: run.status, stop_reason: run.stopReason, plan_version: run.activeVersion, rubric_version: agentRubricVersion,
    planning_strategy: run.planningStrategy ?? null,
    deadline: new Date(run.deadline).toISOString(), budget_micros: run.budgetMicros, known_micros: run.spent,
    unreconciled_micros: run.unknown, held_micros: run.attempts.reduce((sum, attempt) => sum + attempt.reserved, 0),
    attempts_started: run.attemptsStarted, plans: run.plans.map(({ version, receiptId, plan, routes, plannerChain }) =>
      ({ version, receipt_id: receiptId, ...plan, routes, planner_model_chain: plannerChain ?? null })),
    acceptance: run.acceptance.map(criterion => ({
      ...criterion,
      covered_by: active?.plan.nodes.filter(node => node.kind !== "summary" && node.acceptance_ids.includes(criterion.id))
        .map(node => ({ id: node.id, assessment: run.completed[`${run.activeVersion}:${node.id}`]?.assessment ?? "pending" })) ?? [],
    })),
    completed: run.completed,
    ...(run.hostedReview?.owner === "auto_commit" ? {
      source_batch_id: run.source.requestId, source_run_id: run.source.runId,
    } : {}),
    ...(run.improvementJob ? { improvement_loop: { status: run.improvementJob.status, reason: run.improvementJob.reason,
      preview: run.improvementJob.preview } } : {}),
  };
}

export function createAgentOrchestrationRuntime(options: {
  readonly queue: Queue;
  readonly config: RuntimeConfigManager;
  readonly source: Source;
  readonly batchReview?: Pick<ReturnType<typeof createAutoCommitDag>, "source" | "reconcile">;
  readonly reviewRunSource?: ReturnType<typeof createReviewRunDag>["source"];
  readonly imImprovementSource?: (run: AgentRun, generation: RuntimeConfigGeneration, signal: AbortSignal) =>
    Promise<{ event: ReviewEvent; authorized: (current: RuntimeConfigGeneration) => Promise<boolean> } | undefined>;
  readonly policy: (generation: RuntimeConfigGeneration, event: ReviewEvent) => OrchestrationConfig | undefined;
  readonly model: (generation: RuntimeConfigGeneration, chain: string, scope: string) => TaskModelChain;
  readonly modelPolicy: (generation: RuntimeConfigGeneration, scope: string) =>
    { rateLimit: (model: ModelSpec) => Promise<void>; recordAgentCost?: (cost: number) => void };
  readonly prompts: () => Promise<{ planner: string; step: string; verify: string }>;
  readonly sandbox: (generation: RuntimeConfigGeneration, event: ReviewEvent) => SandboxBackend | Promise<SandboxBackend>;
  readonly scratchRoot: string;
  readonly ledger: ReturnType<typeof createReviewModelRequestStore>;
  readonly memory?: ReturnType<typeof createAgentFileMemory>;
  readonly improvement?: {
    baseDir: string;
    namespace: string;
    maintainExports?: boolean;
    prompt: () => Promise<string>;
    model: (generation: RuntimeConfigGeneration, chain: string, scope: string) => TaskModelChain & { gateway: LlmGatewayChatClient };
  };
  readonly onError: () => void;
}) {
  const { queue, config, ledger } = options;
  const stopping = new AbortController();
  const active = new Map<string, { taskId: string; workspaceId: string; controller: AbortController; done: Promise<void> }>();
  let scanning: Promise<void> | undefined;
  let diagnosing: Promise<void> | undefined;
  let cleaningImprovementExports: Promise<void> | undefined;
  let nextImprovementCleanupAt = 0;

  function improvementPolicy(generation: RuntimeConfigGeneration) {
    const policy = generation.config.agent?.improvement_loop;
    return options.improvement && policy?.model_chain && policy.knowledge_dir
      ? { chain: policy.model_chain, root: resolve(options.improvement.baseDir, policy.knowledge_dir) } : undefined;
  }

  function improvementCapacityMib(generation: RuntimeConfigGeneration) {
    return generation.config.agent?.improvement_loop?.max_knowledge_mib ?? DEFAULT_IMPROVEMENT_KNOWLEDGE_MIB;
  }

  async function scanImprovement() {
    const service = options.improvement;
    if (!service) return;
    for (const candidate of await queue.listImprovementJobs()) {
      if (stopping.signal.aborted) return;
      const claimed = await queue.claimImprovement(candidate, improvementLeaseMs);
      if (!claimed?.lease) continue;
      const { run, lease } = claimed;
      try {
        if (run.improvementJob?.status === "applied" && run.improvementJob.maintenanceRoot && run.improvement) {
          const policy = improvementPolicy(await config.admission());
          const authorized = async () => !stopping.signal.aborted &&
            contentHashOf(improvementPolicy(await config.admission())?.root ?? null) === run.improvementJob?.maintenanceRoot &&
            await queue.ownsImprovement(run, lease);
          if (policy && contentHashOf(policy.root) === run.improvementJob.maintenanceRoot &&
            await publishImprovementLibrary(queue, run.improvement.library, policy.root, authorized)) {
            await queue.finishImprovement(run, lease, "exported");
          } else if (!stopping.signal.aborted) {
            await queue.finishImprovement(run, lease, "skipped", "source_or_configuration_unavailable");
          }
          continue;
        }
        const bound = await bindImprovement(run, stopping.signal);
        const policy = bound && improvementPolicy(bound.generation);
        const prompt = policy && await service.prompt();
        if (stopping.signal.aborted) return;
        if (!bound || !policy || !prompt || contentHashOf(prompt) !== run.improvement?.promptDigest ||
          contentHashOf([service.namespace, policy.root, bound.scope]) !== run.improvement.library) {
          await queue.finishImprovement(run, lease, "skipped", "source_or_configuration_unavailable");
          continue;
        }
        await executeAgentImprovement({ queue, ledger, run, lease, root: policy.root, prompt,
          chain: service.model(bound.generation, policy.chain, bound.scope), stopping: stopping.signal,
          async capacityMib() { return improvementCapacityMib(await config.admission()); },
          searchEvaluation: () => loadTgrepStrategyEvaluation(policy.root),
          incrementalEnabled: () => {
            const search = resolveSearchTgrepConfig(bound.generation.config.search);
            return search.enabled && search.incremental === true;
          },
          async authorized() {
            const current = improvementPolicy(await config.admission());
            return current?.root === policy.root && current.chain === policy.chain && await bound.allowed();
          },
          ...(bound.generation.config.llm.budget?.per_run_usd !== undefined
            ? { budgetMicros: Math.floor(bound.generation.config.llm.budget.per_run_usd * 1_000_000) } : {}),
        });
      } catch (error) {
        if (!stopping.signal.aborted) {
          if (error instanceof InvalidImprovementLibrary) await queue.finishImprovement(run, lease, "failed", error.reason);
          else await queue.deferImprovement(run, lease, "retry_wait");
        }
        options.onError();
      }
    }
  }

  async function cleanIdleImprovementExports() {
    const policy = improvementPolicy(await config.admission());
    if (!policy) return;
    for (const libraryId of await queue.listImprovementLibraryIds()) {
      if (stopping.signal.aborted) return;
      await cleanImprovementExports(policy.root, libraryId).catch(options.onError);
    }
  }

  async function resolveGeneration(run: AgentRun) {
    const current = await config.admission();
    return run.snapshot.startsWith("file:") ? (snapshot(current) === run.snapshot ? current : undefined)
      : await config.resolveGeneration(run.snapshot).catch(() => undefined);
  }

  async function bindImprovement(run: AgentRun, signal: AbortSignal) {
    const owner = run.hostedReview?.owner;
    if (owner !== "im_command" && owner !== "auto_commit" && owner !== "review_run") return bind(run, signal);
    const generation = await resolveGeneration(run);
    const lookup = owner === "auto_commit" ? options.batchReview?.source
      : owner === "review_run" ? options.reviewRunSource : options.imImprovementSource;
    const source = generation && await lookup?.(run, generation, signal);
    if (!generation || !source) return undefined;
    const pinned = options.policy(generation, source.event);
    if (pinned?.enabled !== true || pinned.mode !== "execute") return undefined;
    const allowed = async () => {
      const current = await config.admission();
      if (!await source.authorized(current)) return false;
      const live = options.policy(current, source.event);
      return live?.enabled === true && live.mode === "execute";
    };
    if (await allowed()) return { generation, scope: reviewMemoryScope(source.event), allowed };
  }

  async function bind(run: AgentRun, signal: AbortSignal) {
    const generation = await resolveGeneration(run);
    if (!generation) return undefined;
    const source = await options.source(generation, { workspaceId: run.workspaceId, requestId: run.source.requestId,
      runId: run.source.runId, allowDryRun: run.mode === "shadow",
      ...(run.hostedReview ? { diagnoseHostedReview: true } : {}), signal });
    if (typeof source === "string" || source.revision !== run.source.revision) return undefined;
    const policy = options.policy(generation, source.event);
    if (policy?.enabled !== true) return undefined;
    const prompts = await options.prompts();
    if (!run.hostedReview && contentHashOf(prompts) !== run.promptDigest) return undefined;
    const { event, authorized } = source;
    const allowed = async () => {
      const live = options.policy(await config.admission(), event);
      return live?.enabled === true && (run.mode !== "execute" && !run.hostedReview || live.mode === "execute") && await authorized();
    };
    if (!await allowed()) return undefined;
    const scope = reviewMemoryScope(source.event);
    return { generation, source, policy, scope, allowed, prompts };
  }

  async function perform(run: AgentRun, attempt: AgentAttempt, bound: NonNullable<Awaited<ReturnType<typeof bind>>>,
    chain: TaskModelChain, controller: AbortController) {
    const key = runKey(run);
    const { generation, source, policy, allowed, scope, prompts } = bound;
    const signal = AbortSignal.any([stopping.signal, controller.signal, AbortSignal.timeout(Math.max(1, run.deadline - Date.now()))]);
    const planning = attempt.role === "planner" || attempt.role === "replan";
    const budget = budgetedTaskJournal(ledger, run, chain, attempt.reserved, planning ? planRequests : nodeRequests, attempt);
    const signals: Partial<Record<AgentDiagnosticSignal, number>> = {};
    function record(code: AgentDiagnosticSignal) {
      if (run.improvement) signals[code] = (signals[code] ?? 0) + 1;
    }
    const modelPolicy = options.modelPolicy(generation, scope);
    const checkLease = async () => {
      signal.throwIfAborted();
      if (!await allowed() || !await queue.renew(key, attempt.id, leaseMs)) {
        controller.abort(new Error("Agent run lost its lease or source grant."));
        throw signal.reason;
      }
      signal.throwIfAborted();
    };
    const heartbeat = setInterval(() => { void checkLease().catch(error => controller.abort(error)); }, leaseMs / 3);
    heartbeat.unref();

    async function session<T>(role: Stage, system: string, task: object, tools: readonly Tool[],
      collect: (output: string) => T, resetEvidence?: () => void) {
      const version = contentHashOf(system);
      let providerFailure: LlmProviderError | undefined;
      for (const model of chain.members) {
        resetEvidence?.();
        try {
          const result = await runBuiltinTaskSession({ task: JSON.stringify(task), model, tools, signal, scratchRoot: options.scratchRoot,
            makeSandbox: () => options.sandbox(generation, source.event),
            stage: { role, promptVersion: version, systemInstructions: system }, modelRequestJournal: budget.open(role),
            ...(modelPolicy.recordAgentCost ? { onRequestCost: modelPolicy.recordAgentCost } : {}),
            async beforeRequest() { budget.check(model); await checkLease(); await modelPolicy.rateLimit(model); await checkLease(); },
          });
          return collect(result.content);
        } catch (error) {
          if (!(error instanceof LlmProviderError)) throw error;
          providerFailure = error;
        }
      }
      throw new Error("All candidates for the agent stage failed.", { cause: providerFailure });
    }

    const base = { objective: run.objective, revision: run.source.revision, acceptance: run.acceptance, scope_refs: [scopeRef] };
    const previous = run.plans.find(item => item.version === run.activeVersion);
    try {
      let result: AgentNodeResult | undefined;
      if (planning) {
        let invalid = 0;
        let accepted = false;
        const tool: Tool = { name: "aicr.submit_plan", inputSchema: planToolSchema,
          description: "Submit a DAG with a score and reasoning signals for the root and every node.",
          async call(value) {
            await checkLease();
            if (invalid >= 2) return { status: "invalid", path: "", code: "correction_limit" };
            const parsed = validateAgentPlan(value, [scopeRef], run.acceptance);
            if (parsed.status === "invalid") { invalid++; record("invalid_plan"); return parsed; }
            const plan = parsed.plan;
            const routes = Object.fromEntries(plan.nodes.map(node => [node.id, nodeChain(policy, node) ?? ""]));
            if (Object.values(routes).some(route => !route)) return { status: "invalid", path: "nodes", code: "model_chain_unavailable" };
            const saved = await queue.submitPlan(key, attempt.id, {
              version: attempt.version + 1, attemptId: attempt.id, receiptId: randomUUID(), plan, routes, digest: contentHashOf(plan),
              plannerChain: chain.name,
            });
            if (!saved) return { status: "conflict", active_version: (await queue.read(key))?.activeVersion ?? attempt.version };
            accepted = true;
            return { status: "accepted", version: saved.receipt.version, receipt_id: saved.receipt.receiptId };
          },
        };
        await session(attempt.role, prompts.planner, { ...base, base_version: attempt.version,
          rubric_version: agentRubricVersion, rubric: agentScoreWeights,
          ...(attempt.role === "replan" ? { previous_plan: previous?.plan, previous_results: run.completed } : {}),
        }, [tool], () => undefined).catch(error => { if (!accepted) throw error; });
      } else {
        const node = previous?.plan.nodes.find(item => item.id === attempt.nodeId);
        if (!node) throw new Error("Agent node is not in the active plan.");
        const dependencies = Object.fromEntries(node.depends_on.map(id => [id, run.completed[`${attempt.version}:${id}`]]));
        const criteria = run.acceptance.filter(item => node.acceptance_ids.includes(item.id));
        const adapter = await source.vcsFactory();
        async function collect(role: Stage, system: string, data: object) {
          const reads: Range[] = [];
          let readCount = 0;
          const sourceTool: Tool = { name: "aicr.fetch_more_context", inputSchema: readRangeJson,
            description: "Read an inclusive range of up to 120 lines from the authorized fixed revision.",
            async call(value) {
              await checkLease();
              if (++readCount > 8) throw new Error("Source range limit exceeded.");
              const range = readRange.parse(value);
              const directory = await mkdtemp(join(options.scratchRoot, "source-"));
              try {
                const fetched = await adapter.fetchExtraContext({ path: range.path, revision: run.source.revision,
                  startLine: range.start_line, endLine: range.end_line, reason: "agent node evidence" },
                { id: run.workspaceId, sourceDir: directory });
                const content = fetched.content.replace(/\r?\n$/u, "");
                const last = range.start_line + content.split(/\r?\n/u).length - 1;
                if (!content || Buffer.byteLength(content) > 16_384 || last > range.end_line) throw new Error("Invalid source range.");
                await checkLease();
                const verified = { ...range, end_line: last };
                reads.push(verified);
                return { ...verified, content };
              } catch (error) {
                record("source_read_failed");
                throw error;
              } finally { await rm(directory, { recursive: true, force: true }); }
            },
          };
          return session(role, system, data, [sourceTool], output => {
            let evidence: z.infer<typeof longTaskEvidence>;
            try { evidence = longTaskEvidence.parse(JSON.parse(output)); }
            catch (error) { record("invalid_node_output"); throw error; }
            if (evidence.citations.some(citation => !reads.some(range => citation.path === range.path &&
              citation.start_line >= range.start_line && citation.end_line <= range.end_line))) {
              record("unverified_citation");
              throw new Error("Unverified source citation.");
            }
            return evidence;
          }, () => { reads.length = 0; });
        }
        const memory = run.memory && options.memory
          ? await options.memory.search(scope, run.source.revision, `${run.objective} ${node.deliverable}`) : [];
        const work = { ...base, acceptance: criteria, node, dependencies, memory };
        const role = node.kind;
        const shouldReview = role === "execute";
        const output = await collect(role, prompts.step, work);
        const review = shouldReview && output.assessment === "answered"
          ? await collect("verify", prompts.verify, { ...work, proposal: output }) : undefined;
        const decision = review ?? output;
        result = { assessment: decision.assessment, conclusion: output.conclusion, memoryIds: memory.map(entry => entry.id),
          evidence: { revision: run.source.revision, citations: output.citations, verification: review },
          ...(decision.gap ? { gap: decision.gap } : {}), inputDigest: contentHashOf([run.snapshot, work, chain.name, prompts.step, prompts.verify]) };
      }
      await checkLease();
      await queue.settle(key, attempt.id, budget.costMicros - budget.unknownMicros, budget.unknownMicros, result,
        run.improvement ? signals : undefined);
    } catch {
      if (!signal.aborted) await queue.settle(key, attempt.id, budget.costMicros - budget.unknownMicros, budget.unknownMicros,
        undefined, run.improvement ? signals : undefined);
    } finally {
      clearInterval(heartbeat);
    }
  }

  async function scanMemory() {
    if (!options.memory) return;
    for (const run of await queue.listMemoryJobs()) {
      if (stopping.signal.aborted) return;
      const bound = await bind(run, stopping.signal);
      if (bound && run.memory && bound.policy.memory?.enabled) {
        const plan = run.plans.find(item => item.version === run.activeVersion);
        for (const node of plan?.plan.nodes ?? []) {
          if (node.kind === "summary") continue;
          const receipt = run.completed[`${run.activeVersion}:${node.id}`];
          const citations = z.object({ citations: z.array(readRange).min(1).max(8) }).safeParse(receipt?.evidence);
          if (receipt?.assessment === "answered" && citations.success && await bound.allowed()) {
            await options.memory.remember({ scope: bound.scope, revision: run.source.revision, sourceRunId: run.runId,
              subject: node.deliverable, conclusion: receipt.conclusion, citations: citations.data.citations,
              expires: run.deadline + run.memory.ttlDays * 86_400_000 });
          }
        }
        await options.memory.prune(bound.scope);
      }
      await queue.finishMemory(runKey(run));
    }
  }

  async function scan() {
    await queue.reconcileHostedReviews();
    await queue.reconcileReviewRuns();
    await options.batchReview?.reconcile(stopping.signal).catch(() => {
      if (!stopping.signal.aborted) options.onError();
    });
    for (const run of await queue.listActive()) {
      if (stopping.signal.aborted) return;
      if (active.size >= 8) break;
      const bound = await bind(run, stopping.signal);
      if (!bound) {
        await queue.stopUnavailable(runKey(run), run.activeVersion);
        continue;
      }
      const plan = run.plans.find(entry => entry.version === run.activeVersion);
      const planner = run.activeVersion ? bound.policy.stages?.replan?.model_chain ?? bound.policy.stages?.planner?.model_chain
        : bound.policy.stages?.planner?.model_chain;
      const { generation, scope } = bound;
      const chains = new Map<string, TaskModelChain>();
      function chainFor(name: string | undefined) {
        if (!name) return undefined;
        const cached = chains.get(name);
        if (cached) return cached;
        const resolved = options.model(generation, name, scope);
        chains.set(name, resolved);
        return resolved;
      }
      const build = run.improvement ? await improvementBuild().catch(() => undefined) : undefined;
      const claim = await queue.claim(runKey(run), run.activeVersion, leaseMs, (node) => {
        const chain = chainFor(node ? plan?.routes[node.id] : planner);
        return chain && taskRequestCeiling(chain, node ? nodeRequests : planRequests);
      }, build);
      if (!claim) continue;
      const chain = chainFor(claim.attempt.nodeId === "@plan" ? planner : plan?.routes[claim.attempt.nodeId]);
      if (!chain) continue;
      const controller = new AbortController();
      const done = perform(claim.run, claim.attempt, bound, chain, controller).catch(options.onError).finally(() => {
        active.delete(claim.attempt.id);
        wake();
      });
      active.set(claim.attempt.id, { ...runKey(run), controller, done });
    }
    await scanMemory();
  }
  function wake() {
    if (!stopping.signal.aborted && !scanning) scanning = scan().catch(options.onError).finally(() => { scanning = undefined; });
    if (options.improvement && !stopping.signal.aborted && !diagnosing) {
      diagnosing = scanImprovement().catch(options.onError).finally(() => { diagnosing = undefined; });
    }
    const now = Date.now();
    if (options.improvement?.maintainExports && !stopping.signal.aborted && !cleaningImprovementExports && now >= nextImprovementCleanupAt) {
      nextImprovementCleanupAt = now + improvementCleanupIntervalMs;
      cleaningImprovementExports = cleanIdleImprovementExports().catch(options.onError).finally(() => { cleaningImprovementExports = undefined; });
    }
  }
  const timer = setInterval(wake, 500);
  timer.unref();
  wake();

  return {
    async submit(input: z.infer<typeof agentOrchestrationSubmission>, signal: AbortSignal) {
      const key = { taskId: input.operation_id, workspaceId: input.workspace_id };
      const digest = contentHashOf(input);
      const existing = await queue.read(key);
      if (existing) return existing.digest === digest ? view(existing) : "conflict" as const;
      if (stopping.signal.aborted) return "unavailable" as const;
      const generation = await config.admission();
      const source = await options.source(generation, { workspaceId: key.workspaceId, requestId: input.source_request_id,
        allowDryRun: true, signal });
      if (typeof source === "string") return "unavailable" as const;
      const sourceRunId = source.runId;
      if (!sourceRunId) return "unavailable" as const;
      const policy = options.policy(generation, source.event);
      if (policy?.enabled !== true) return "disabled" as const;
      const mode = policy.mode ?? "shadow";
      if (source.dryRun && mode !== "shadow") return "unavailable" as const;
      const limit = generation.config.llm.budget?.per_run_usd;
      const budgetMicros = Math.min(input.budget_micros, limit === undefined ? Infinity : Math.floor(limit * 1_000_000));
      if (budgetMicros < 1) return "budget" as const;
      const promptDigest = contentHashOf(await options.prompts());
      const improvement = improvementPolicy(generation);
      const improvementPrompt = improvement && await options.improvement!.prompt().catch(options.onError);
      await config.withAdmissionPin(generation.snapshotId, async () => {
        signal.throwIfAborted();
        if (stopping.signal.aborted || !await source.authorized()) return;
        await queue.submit({ ...key, runId: randomUUID(), digest, snapshot: snapshot(generation),
          source: { requestId: input.source_request_id, runId: sourceRunId, revision: source.revision },
          objective: input.objective, acceptance: input.acceptance, mode, budgetMicros, promptDigest,
          planningStrategy: policy.strategy_name ?? scoreBasedPlanningStrategyName,
          ...(mode === "execute" && options.memory && policy.memory?.enabled
            ? { memory: { scope: reviewMemoryScope(source.event), ttlDays: policy.memory.ttl_days ?? 30 } } : {}),
          ...(improvement && improvementPrompt ? { improvement: {
            library: contentHashOf([options.improvement!.namespace, improvement.root, reviewMemoryScope(source.event)]),
            promptDigest: contentHashOf(improvementPrompt),
          } } : {}),
          deadline: Date.now() + input.timeout_seconds * 1000, maxParallel: policy.max_parallel_nodes ?? 2 });
      });
      const saved = await queue.read(key);
      if (!saved || saved.digest !== digest) return "conflict" as const;
      wake();
      return view(saved);
    },
    async read(key: Parameters<Queue["read"]>[0]) {
      const run = await queue.read(key);
      if (!run) return undefined;
      const receipts = await ledger.readRun({ workspaceId: run.workspaceId, runId: run.runId });
      const execution = receipts.filter(receipt => receipt.phase !== "improvement_loop");
      const improvement = receipts.filter(receipt => receipt.phase === "improvement_loop");
      return { ...view(run), usage: summarizeLongTaskUsage(execution), model_requests: execution,
        ...(run.improvementJob ? { improvement_usage: summarizeLongTaskUsage(improvement), improvement_requests: improvement } : {}),
        ...(run.diagnosticBuild !== undefined ? { diagnostic_build: run.diagnosticBuild, diagnostic_snapshot: run.snapshot } : {}),
        ...(run.hostedEvidence ? { diagnostic_evidence: run.hostedEvidence, diagnostic_evidence_truncated: run.hostedEvidenceTruncated ?? false } : {}),
      };
    },
    async previewForLocalReview(key: Parameters<Queue["read"]>[0]) {
      const original = await queue.read(key);
      if (original?.hostedReview?.owner !== "review_run" || original.mode !== "shadow" || !original.improvement) return undefined;
      await queue.reconcileReviewRuns();
      wake();
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && !stopping.signal.aborted) {
        const run = await queue.read(key);
        if (!run) return undefined;
        if (run.improvementJob && !run.improvementJob.readyAt) return view(run).improvement_loop;
        await delay(100);
      }
      return { status: "pending" };
    },
    async cancel(key: Parameters<Queue["cancel"]>[0]) {
      if (!await queue.cancel(key)) return false;
      for (const job of active.values()) if (job.taskId === key.taskId && job.workspaceId === key.workspaceId) job.controller.abort();
      return true;
    },
    async revokeMemory(key: Parameters<Queue["read"]>[0], entryId: string) {
      const run = await queue.read(key);
      if (!run?.memory || !options.memory) return false;
      await options.memory.revoke(run.memory.scope, entryId);
      return true;
    },
    async updateIssue(key: Parameters<Queue["read"]>[0], issueId: string, edition: number, resolution?: ImprovementResolution) {
      const run = await queue.read(key);
      const service = options.improvement;
      if (!run?.improvement || !service || stopping.signal.aborted) return "not_found" as const;
      const bound = await bindImprovement(run, stopping.signal);
      const pinned = bound && improvementPolicy(bound.generation);
      const generation = await config.admission();
      const current = improvementPolicy(generation);
      if (!bound || !pinned || current?.root !== pinned.root || current.chain !== pinned.chain ||
        contentHashOf([service.namespace, current.root, bound.scope]) !== run.improvement.library || !await bound.allowed()) {
        return "not_found" as const;
      }
      const verified = resolution && await verifiedResolution(generation, resolution);
      const result = await queue.updateImprovementIssue(run, issueId, edition, verified, improvementCapacityMib(generation));
      wake();
      return result;
    },
    async maintainLibraryIssue(libraryId: string, issueId: string, edition: number, resolution: ImprovementResolution) {
      if (stopping.signal.aborted) return "unavailable" as const;
      const generation = await config.admission();
      const policy = improvementPolicy(generation);
      if (!policy) return "unavailable" as const;
      let published: boolean;
      try { published = await hasPublishedImprovementLibrary(policy.root, libraryId); }
      catch (error) {
        if (error instanceof InvalidImprovementLibrary) return error.reason;
        throw error;
      }
      if (!published) return "not_found" as const;
      const task = await queue.findExportedImprovementTask(libraryId);
      if (!task) return "no_exported_task" as const;
      const run = await queue.read(task);
      if (!run || run.improvement?.library !== libraryId) return "not_found" as const;
      const result = await queue.updateImprovementIssue(run, issueId, edition, await verifiedResolution(generation, resolution),
        improvementCapacityMib(generation), contentHashOf(policy.root));
      wake();
      return result;
    },
    async close() {
      stopping.abort();
      clearInterval(timer);
      await scanning;
      await diagnosing;
      await cleaningImprovementExports;
      await Promise.all([...active.values()].map(job => job.done));
    },
  };
}
