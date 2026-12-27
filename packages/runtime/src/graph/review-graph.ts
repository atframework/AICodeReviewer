import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { PlanNode, ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";

const NODE_KINDS = new Set<PlanNode["kind"]>(["main", "specialist", "join", "verify", "compose"]);
const NODE_MODES = new Set<PlanNode["mode"]>(["required", "parallel", "shadow"]);

export interface ReviewGraphScope {
  readonly canRun: (node: PlanNode) => boolean;
  readonly requiredRoles?: ReadonlySet<string>;
}

/** Check the proposed graph before persisting it or calling any handler. */
export function validateReviewGraph(plan: ReviewPlan, scope: ReviewGraphScope): string {
  const reject = (key: string, nodeId?: string, dependencyId?: string): never => {
    throw createSdkError(ErrorCode.InvalidContract, key, {
      args: { planVersion: plan.planVersion, ...(nodeId ? { nodeId } : {}), ...(dependencyId ? { dependencyId } : {}) },
    });
  };
  if (!Number.isSafeInteger(plan.planVersion) || plan.planVersion < 1 || !Array.isArray(plan.nodes)) {
    reject("errors.graph_plan_version");
  }
  const nodes = new Map<string, PlanNode>();
  for (const node of plan.nodes) {
    if (!node.nodeId || !node.roleId || nodes.has(node.nodeId) || !NODE_KINDS.has(node.kind) || !NODE_MODES.has(node.mode) || !Array.isArray(node.dependsOn)) {
      reject("errors.graph_node_invalid", node.nodeId);
    }
    if (node.mode === "shadow" && node.kind !== "specialist") reject("errors.graph_shadow_role", node.nodeId);
    if (!scope.canRun(node)) {
      throw createSdkError(ErrorCode.Denied, "errors.graph_node_denied", { args: { nodeId: node.nodeId, roleId: node.roleId } });
    }
    nodes.set(node.nodeId, node);
  }
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes.values()) {
    const unique = new Set(node.dependsOn);
    if (unique.size !== node.dependsOn.length) reject("errors.graph_duplicate_dependency", node.nodeId);
    incoming.set(node.nodeId, unique.size);
    for (const dep of unique) {
      const upstream = nodes.get(dep);
      if (!upstream || dep === node.nodeId) reject("errors.graph_dependency_invalid", node.nodeId, dep);
      if (node.mode !== "shadow" && upstream?.mode === "shadow") reject("errors.graph_shadow_dependency", node.nodeId, dep);
      const successors = outgoing.get(dep) ?? [];
      successors.push(node.nodeId);
      outgoing.set(dep, successors);
    }
  }

  const queue = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  for (let index = 0; index < queue.length; index++) {
    for (const id of outgoing.get(queue[index]!) ?? []) {
      const next = incoming.get(id)! - 1;
      incoming.set(id, next);
      if (next === 0) queue.push(id);
    }
  }
  if (queue.length !== nodes.size) {
    const blocked = [...incoming].filter(([, count]) => count > 0).map(([id]) => id);
    throw createSdkError(ErrorCode.DependencyCycle, "errors.plan_dag_cycle_detected", { args: { nodes: blocked.join(",") } });
  }

  const formal = [...nodes.values()].filter((node) => node.mode !== "shadow");
  const main = formal.filter((node) => node.kind === "main");
  const final = formal.length === 1 ? main : formal.filter((node) => node.kind === "compose");
  if (main.length !== 1 || final.length !== 1 || main[0]?.mode !== "required" || final[0]?.mode !== "required") {
    reject("errors.graph_main_or_final_invalid");
  }
  const terminal = final[0]!.nodeId;
  const reached = new Set([terminal]);
  const ancestors = [terminal];
  for (let index = 0; index < ancestors.length; index++) {
    for (const dep of nodes.get(ancestors[index]!)!.dependsOn) {
      if (reached.has(dep)) continue;
      reached.add(dep);
      ancestors.push(dep);
    }
  }
  for (const node of formal) {
    if (!reached.has(node.nodeId)) reject("errors.graph_node_unreachable", node.nodeId, terminal);
  }
  for (const roleId of scope.requiredRoles ?? []) {
    if (!formal.some((node) => node.roleId === roleId && node.mode === "required")) reject("errors.graph_required_role_missing", roleId);
  }
  return terminal;
}

export type ReviewNodeResult<T> =
  | { readonly state: "succeeded"; readonly value: T }
  | { readonly state: "failed" | "blocked"; readonly reason: string };

export type ReviewNodeOutcome<T> =
  | ReviewNodeResult<T>
  | { readonly state: "waiting_retry"; readonly notBeforeMs: number; readonly reason: string };

export function readyReviewNodes<T>(
  plan: ReviewPlan,
  results: ReadonlyMap<string, ReviewNodeResult<T>>,
  running: ReadonlySet<string>,
  waitingRetry?: ReadonlyMap<string, number>,
  nowMs?: number,
) {
  const byId = new Map(plan.nodes.map((node) => [node.nodeId, node]));
  const requiredFailure = plan.nodes.find((node) => {
    const result = results.get(node.nodeId);
    return node.mode === "required" && result && result.state !== "succeeded";
  });
  const ready: PlanNode[] = [];
  const blocked = new Map<string, string>();
  for (const node of plan.nodes) {
    if (node.mode === "shadow" || results.has(node.nodeId) || running.has(node.nodeId)) continue;
    const retryAt = waitingRetry?.get(node.nodeId);
    if (retryAt !== undefined && nowMs !== undefined && nowMs < retryAt) continue;
    if (requiredFailure && (node.kind === "join" || node.kind === "verify" || node.kind === "compose")) {
      blocked.set(node.nodeId, requiredFailure.nodeId);
      continue;
    }
    const unavailable = node.dependsOn.find((id) => {
      const result = results.get(id);
      return result && result.state !== "succeeded" && !(node.kind === "join" && byId.get(id)?.mode === "parallel");
    });
    if (unavailable !== undefined) blocked.set(node.nodeId, unavailable);
    else if (node.dependsOn.every((id) => results.has(id))) ready.push(node);
  }
  return {
    ready: [...ready.filter((node) => node.mode === "required"), ...ready.filter((node) => node.mode === "parallel")],
    blocked,
  };
}

/**
 * Execute the formal graph, advancing on each finished node.
 * - Releases the concurrency slot immediately when a node returns `waiting_retry` so independent
 *   ready nodes (e.g., C after A) execute without waiting for B's backoff window.
 * - Stops dispatching downstream nodes (such as v1 `compose` D1) as soon as `shouldReplan` triggers,
 *   draining only already-running siblings so their valid results can be reused by plan v2.
 */
export async function runReviewGraph<T>(input: {
  readonly plan: ReviewPlan;
  readonly scope: ReviewGraphScope;
  readonly maxParallel: number;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly initial?: ReadonlyMap<string, ReviewNodeResult<T>>;
  readonly shouldReplan?: (nodeId: string, result: ReviewNodeResult<T>, results: ReadonlyMap<string, ReviewNodeResult<T>>) => boolean;
  readonly execute: (node: PlanNode, dependencies: ReadonlyMap<string, ReviewNodeResult<T>>) => Promise<ReviewNodeOutcome<T>>;
  readonly save: (nodeId: string, result: ReviewNodeResult<T>) => Promise<void>;
}): Promise<{
  readonly terminal: ReviewNodeResult<T>;
  readonly results: ReadonlyMap<string, ReviewNodeResult<T>>;
  readonly replanTriggered?: boolean;
}> {
  const terminal = validateReviewGraph(input.plan, input.scope);
  if (!Number.isSafeInteger(input.maxParallel) || input.maxParallel < 1) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.graph_parallel_limit");
  }
  const now = input.now ?? Date.now;
  const formal = input.plan.nodes.filter((node) => node.mode !== "shadow");
  const results = new Map(formal.flatMap((node) => {
    const result = input.initial?.get(node.nodeId);
    return result ? [[node.nodeId, result] as const] : [];
  }));
  const active = new Map<string, Promise<
    { readonly id: string; readonly outcome: ReviewNodeOutcome<T> } | { readonly error: unknown }
  >>();
  const running = new Set<string>();
  const waitingRetry = new Map<string, number>();
  // A restored result can request several checks, while each plan revision
  // adds only one. Drain known requests before dispatching another verifier.
  let replanTriggered = [...results].some(([id, outcome]) => input.shouldReplan?.(id, outcome, results));

  while (results.size < formal.length) {
    input.signal.throwIfAborted();
    const currentMs = now();
    for (const [id, notBeforeMs] of waitingRetry) {
      if (currentMs >= notBeforeMs) waitingRetry.delete(id);
    }

    let madeProgress = false;
    if (!replanTriggered) {
      const { ready, blocked } = readyReviewNodes(input.plan, results, running, waitingRetry, currentMs);
      for (const [id, dependency] of blocked) {
        waitingRetry.delete(id);
        const result = { state: "blocked", reason: dependency } as const;
        await input.save(id, result);
        results.set(id, result);
        madeProgress = true;
      }
      for (const node of ready.slice(0, Math.max(0, input.maxParallel - active.size))) {
        input.signal.throwIfAborted();
        running.add(node.nodeId);
        waitingRetry.delete(node.nodeId);
        const dependencies = new Map(node.dependsOn.map((id) => [id, results.get(id)!]));
        const attempt = Promise.resolve().then(() => input.execute(node, dependencies)).then(
          (outcome) => ({ id: node.nodeId, outcome }),
          (error: unknown) => ({ error }),
        );
        active.set(node.nodeId, attempt);
      }
    }

    if (!active.size) {
      if (replanTriggered) {
        // Replan triggered before terminal (e.g. D1 compose skipped); caller transitions immediately to v2!
        const placeholder = results.get(terminal) ?? { state: "blocked" as const, reason: "replan_triggered" };
        return { terminal: placeholder, results, replanTriggered: true };
      }
      if (madeProgress) continue;
      if (waitingRetry.size) {
        const earliest = Math.min(...waitingRetry.values());
        const waitMs = Math.max(1, earliest - now());
        await new Promise<void>((resolveWait, rejectWait) => {
          const onAbort = () => {
            clearTimeout(timer);
            rejectWait(input.signal.reason);
          };
          const timer = setTimeout(() => {
            input.signal.removeEventListener("abort", onAbort);
            resolveWait();
          }, waitMs);
          if (input.signal.aborted) {
            onAbort();
          } else {
            input.signal.addEventListener("abort", onAbort, { once: true });
          }
        });
        continue;
      }
      throw createSdkError(ErrorCode.Conflict, "errors.graph_progress_stalled");
    }

    // Race active node completions against the earliest waiting_retry wakeup if slots are available.
    const nextRetryAt = !replanTriggered && waitingRetry.size && active.size < input.maxParallel
      ? Math.min(...waitingRetry.values())
      : undefined;
    let wakeupTimer: ReturnType<typeof setTimeout> | undefined;
    const racers: Promise<
      { readonly id: string; readonly outcome: ReviewNodeOutcome<T> } | { readonly error: unknown } | { readonly wakeup: true }
    >[] = [...active.values()];
    if (nextRetryAt !== undefined) {
      racers.push(new Promise<{ readonly wakeup: true }>((resolveWake) => {
        wakeupTimer = setTimeout(() => resolveWake({ wakeup: true }), Math.max(1, nextRetryAt - now()));
      }));
    }
    const completed = await Promise.race(racers);
    clearTimeout(wakeupTimer);
    input.signal.throwIfAborted();
    if ("wakeup" in completed) continue;
    if ("error" in completed) throw completed.error;
    const { id, outcome } = completed;
    active.delete(id);
    running.delete(id);
    if (outcome.state === "waiting_retry") {
      waitingRetry.set(id, outcome.notBeforeMs);
      continue;
    }
    await input.save(id, outcome);
    results.set(id, outcome);
    if (!replanTriggered && input.shouldReplan?.(id, outcome, results)) {
      replanTriggered = true;
      waitingRetry.clear();
    }
  }
  return { terminal: results.get(terminal)!, results, ...(replanTriggered ? { replanTriggered: true } : {}) };
}
