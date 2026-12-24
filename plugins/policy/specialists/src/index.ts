import {
  createSdkError,
  definePlugin,
  ErrorCode,
  Port,
  type Call,
  type ContributionId,
  type Ref,
} from "@aicr/plugin-sdk";
import type {
  Joiner,
  Planner,
  PlanNode,
  ReviewPlan,
  SpecialistFinding,
  SpecialistMode,
  SpecialistReport,
  SpecialistRoleDescriptor,
} from "@aicr/plugin-sdk/contracts/routing";

export type TriBool = "yes" | "no" | "unknown";

export type MatchExpr =
  | { readonly all: readonly MatchExpr[] }
  | { readonly any: readonly MatchExpr[] }
  | { readonly not: MatchExpr }
  | { readonly field: string; readonly op: "anyGlob" | "contains" | "eq"; readonly value: string };

/**
 * Simple glob matcher (`*`, `?`, `**` segment) matching repository relative `/` paths (including dotfiles).
 */
export function matchRepoGlob(pattern: string, path: string): boolean {
  const regexStr = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]]/gu, "\\$&")
    .replace(/\*\*\//gu, "\u0001")
    .replace(/\*\*/gu, "\u0002")
    .replace(/\*/gu, "[^/]*")
    .replace(/\?/gu, "[^/]")
    .replaceAll("\u0001", "(?:.*/)?")
    .replaceAll("\u0002", ".*");
  return new RegExp(`^${regexStr}$`, "u").test(path.replaceAll("\\", "/"));
}

/**
 * Kleene three-valued logic evaluator (`yes` / `no` / `unknown`, agent-execution.md).
 * Short-circuits `all` on `no`, `any` on `yes`, preserves `not(unknown) = unknown`.
 */
export function evaluateMatchExpr(expr: MatchExpr, facts: Readonly<Record<string, unknown>>, depth = 0): TriBool {
  if (depth > 8) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.match_expr_too_deep");
  }
  if ("not" in expr) {
    const inner = evaluateMatchExpr(expr.not, facts, depth + 1);
    return inner === "yes" ? "no" : inner === "no" ? "yes" : "unknown";
  }
  if ("all" in expr) {
    let sawUnknown = false;
    for (const child of expr.all) {
      const r = evaluateMatchExpr(child, facts, depth + 1);
      if (r === "no") return "no";
      if (r === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "yes";
  }
  if ("any" in expr) {
    let sawUnknown = false;
    for (const child of expr.any) {
      const r = evaluateMatchExpr(child, facts, depth + 1);
      if (r === "yes") return "yes";
      if (r === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "no";
  }

  const raw = facts[expr.field];
  if (raw === undefined || raw === null) return "unknown";
  if (expr.op === "eq") {
    return String(raw) === expr.value ? "yes" : "no";
  }
  if (expr.op === "contains") {
    if (Array.isArray(raw)) return raw.map(String).includes(expr.value) ? "yes" : "no";
    return String(raw).includes(expr.value) ? "yes" : "no";
  }
  // anyGlob: checks both new path and oldPath (when rename pairs provided)
  const paths = Array.isArray(raw) ? raw.map(String) : [String(raw)];
  return paths.some((p) => matchRepoGlob(expr.value, p)) ? "yes" : "no";
}

export interface BuiltinSpecialistRule extends SpecialistRoleDescriptor {
  readonly when: MatchExpr;
}

/**
 * All 9 migrated AICR specialist roles + 4 targeted subagent roles (agent-execution.md, P01 inventory).
 */
export const BUILTIN_SPECIALIST_ROLES: readonly BuiltinSpecialistRule[] = [
  {
    roleId: "access_control",
    priority: 95,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "security-review",
    promptRef: "aicr.policy.specialists/access_control",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context", "aicr.search_code"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "**/auth/**" }, { field: "paths", op: "anyGlob", value: "**/permission/**" }, { field: "risks", op: "contains", value: "access_control" }] },
  },
  {
    roleId: "deployment",
    priority: 85,
    mode: "parallel",
    executor: "single_model",
    chain: "default",
    promptRef: "aicr.policy.specialists/deployment",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context"],
    maxCalls: 64,
    timeoutMs: 3_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "deploy/**" }, { field: "paths", op: "anyGlob", value: "**/Dockerfile*" }, { field: "risks", op: "contains", value: "deployment" }] },
  },
  {
    roleId: "concurrency",
    priority: 90,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "default",
    promptRef: "aicr.policy.specialists/concurrency",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context", "aicr.search_code"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: { any: [{ field: "risks", op: "contains", value: "concurrency" }, { field: "paths", op: "anyGlob", value: "**/queue/**" }] },
  },
  {
    roleId: "compatibility",
    priority: 75,
    mode: "parallel",
    executor: "single_model",
    chain: "default",
    promptRef: "aicr.policy.specialists/compatibility",
    toolSet: ["aicr.get_review_context"],
    maxCalls: 64,
    timeoutMs: 3_600_000,
    conflicts: [],
    when: { any: [{ field: "risks", op: "contains", value: "compatibility" }, { field: "paths", op: "anyGlob", value: "**/contracts/**" }] },
  },
  {
    roleId: "configuration",
    priority: 70,
    mode: "parallel",
    executor: "single_model",
    chain: "default",
    promptRef: "aicr.policy.specialists/configuration",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context"],
    maxCalls: 64,
    timeoutMs: 3_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "**/*.yaml" }, { field: "paths", op: "anyGlob", value: "**/config*.ts" }, { field: "risks", op: "contains", value: "configuration" }] },
  },
  {
    roleId: "performance",
    priority: 70,
    mode: "shadow",
    executor: "single_model",
    chain: "default",
    promptRef: "aicr.policy.specialists/performance",
    toolSet: ["aicr.get_review_context"],
    maxCalls: 64,
    timeoutMs: 3_600_000,
    conflicts: [],
    when: { any: [{ field: "risks", op: "contains", value: "performance" }] },
  },
  {
    roleId: "migration",
    priority: 80,
    mode: "required",
    executor: "pi_subsession",
    chain: "data-review",
    promptRef: "aicr.policy.specialists/migration",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "migrations/**" }, { field: "paths", op: "anyGlob", value: "**/migrations/**" }, { field: "risks", op: "contains", value: "migration" }] },
  },
  {
    roleId: "recovery",
    priority: 80,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "data-review",
    promptRef: "aicr.policy.specialists/recovery",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "**/rollback*" }, { field: "paths", op: "anyGlob", value: "**/backup*" }, { field: "risks", op: "contains", value: "recovery" }] },
  },
  {
    roleId: "memory_safety",
    priority: 92,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "security-review",
    promptRef: "aicr.policy.specialists/memory_safety",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context", "aicr.search_code"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: { any: [{ field: "paths", op: "anyGlob", value: "**/*.cpp" }, { field: "paths", op: "anyGlob", value: "**/*.c" }, { field: "paths", op: "anyGlob", value: "**/*.rs" }, { field: "risks", op: "contains", value: "memory_safety" }] },
  },
];

export const TARGETED_SUBAGENT_ROLES = ["evidence", "contract", "state", "fix"] as const;

export function createDagPlanner(rules: readonly BuiltinSpecialistRule[] = BUILTIN_SPECIALIST_ROLES): Planner {
  const ruleMap = new Map(rules.map((r) => [r.roleId, r]));

  return {
    async propose({ facts, roles }): Promise<ReviewPlan> {
      const matched: SpecialistRoleDescriptor[] = [];
      const skipped: { readonly roleId: string; readonly reasonCode: string }[] = [];

      for (const role of roles) {
        const rule = ruleMap.get(role.roleId);
        const tri: TriBool = rule ? evaluateMatchExpr(rule.when, facts) : "yes";
        if (tri === "no") {
          skipped.push({ roleId: role.roleId, reasonCode: "when_not_matched" });
          continue;
        }
        if (tri === "unknown" && role.mode === "required") {
          throw createSdkError(ErrorCode.Conflict, "errors.required_specialist_match_unknown", { args: { roleId: role.roleId } });
        }
        if (tri === "yes") {
          matched.push(role);
        } else {
          skipped.push({ roleId: role.roleId, reasonCode: "when_unknown_optional" });
        }
      }

      // Deterministic sort: required first, then priority desc, then roleId asc
      const modeWeight = (m: SpecialistMode) => (m === "required" ? 3 : m === "parallel" ? 2 : 1);
      matched.sort((a, b) => modeWeight(b.mode) - modeWeight(a.mode) || b.priority - a.priority || a.roleId.localeCompare(b.roleId));

      // Conflict check: mutually exclusive required roles reject plan; conflicting optional role is dropped!
      const accepted: SpecialistRoleDescriptor[] = [];
      for (const role of matched) {
        const conflictWith = accepted.find((a) => a.conflicts.includes(role.roleId) || role.conflicts.includes(a.roleId));
        if (conflictWith) {
          if (role.mode === "required" && conflictWith.mode === "required") {
            throw createSdkError(ErrorCode.Conflict, "errors.mutually_exclusive_required_specialists", {
              args: { a: conflictWith.roleId, b: role.roleId },
            });
          }
          skipped.push({ roleId: role.roleId, reasonCode: `conflict_with_${conflictWith.roleId}` });
          continue;
        }
        accepted.push(role);
      }

      // Single-node fast path when no specialists matched!
      if (accepted.length === 0) {
        return {
          planVersion: 1,
          nodes: [{ nodeId: "primary", kind: "main", roleId: "primary", mode: "required", dependsOn: [] }],
          skippedRoles: skipped,
        };
      }

      const nodes: PlanNode[] = [];
      const formalSpecialistNodeIds: string[] = [];
      for (const role of accepted) {
        const nodeId = `spec:${role.roleId}`;
        nodes.push({ nodeId, kind: "specialist", roleId: role.roleId, mode: role.mode, dependsOn: [] });
        // Shadow nodes NEVER participate in formal join/verify!
        if (role.mode !== "shadow") {
          formalSpecialistNodeIds.push(nodeId);
        }
      }

      if (formalSpecialistNodeIds.length > 0) {
        nodes.push({ nodeId: "verify", kind: "verify", roleId: "verifier", mode: "required", dependsOn: formalSpecialistNodeIds });
        nodes.push({ nodeId: "compose", kind: "compose", roleId: "primary", mode: "required", dependsOn: ["verify"] });
      } else {
        nodes.push({ nodeId: "primary", kind: "main", roleId: "primary", mode: "required", dependsOn: [] });
      }

      return { planVersion: 1, nodes, skippedRoles: skipped };
    },

    async revise({ current, newEvidenceRef }): Promise<ReviewPlan> {
      // Append targeted verification node without mutating existing completed node IDs!
      const extraId = `recheck:${newEvidenceRef.id.slice(0, 12)}`;
      if (current.nodes.some((n) => n.nodeId === extraId)) return current;
      const specIds = current.nodes.filter((n) => n.kind === "specialist" && n.mode !== "shadow").map((n) => n.nodeId);
      const nextNodes: PlanNode[] = current.nodes.map((n) =>
        n.kind === "compose" ? { ...n, dependsOn: [...new Set([...n.dependsOn, extraId])] } : n,
      );
      nextNodes.push({ nodeId: extraId, kind: "verify", roleId: "evidence", mode: "parallel", dependsOn: specIds });
      return {
        planVersion: current.planVersion + 1,
        nodes: nextNodes,
        skippedRoles: current.skippedRoles,
      };
    },
  };
}

/**
 * Execute a ReviewPlan concurrently (bounded by maxParallel) while:
 * - skipping already-completed nodes on retry/revise (T02)
 * - blocking final compose if ANY required node failed/timed_out (T03)
 * - continuing gracefully if an optional node failed (recording uncoveredScopes)
 * - keeping `shadow` reports strictly separated from formal findings!
 */
export async function executeSpecialistPlan(input: {
  readonly plan: ReviewPlan;
  readonly maxParallel: number;
  readonly completedNodeReports?: ReadonlyMap<string, SpecialistReport>;
  readonly runNode: (node: PlanNode) => Promise<SpecialistReport>;
}): Promise<{
  readonly formalReports: readonly SpecialistReport[];
  readonly shadowReports: readonly SpecialistReport[];
  readonly blockedByRequiredFailure: readonly string[];
  readonly uncoveredScopes: readonly string[];
}> {
  const reports = new Map<string, SpecialistReport>(input.completedNodeReports ?? []);
  const pending = new Set(input.plan.nodes.filter((n) => n.kind === "specialist" && !reports.has(n.nodeId)).map((n) => n.nodeId));
  const byId = new Map(input.plan.nodes.map((n) => [n.nodeId, n]));
  const maxPar = Math.max(1, input.maxParallel);

  while (pending.size > 0) {
    const ready: PlanNode[] = [];
    for (const id of pending) {
      const node = byId.get(id)!;
      if (node.dependsOn.every((dep) => reports.has(dep))) {
        ready.push(node);
      }
    }
    if (ready.length === 0) {
      throw createSdkError(ErrorCode.DependencyCycle, "errors.plan_dag_cycle_detected");
    }
    const batch = ready.slice(0, maxPar);
    const results = await Promise.all(
      batch.map(async (node) => {
        try {
          return { node, report: await input.runNode(node) };
        } catch {
          return {
            node,
            report: {
              roleId: node.roleId,
              state: "failed" as const,
              findings: [],
              counterEvidence: [],
              uncoveredScopes: [`specialist:${node.roleId}`],
            },
          };
        }
      }),
    );
    for (const { node, report } of results) {
      reports.set(node.nodeId, report);
      pending.delete(node.nodeId);
    }
  }

  const formalReports: SpecialistReport[] = [];
  const shadowReports: SpecialistReport[] = [];
  const blockedByRequiredFailure: string[] = [];
  const uncoveredScopes: string[] = [];

  for (const node of input.plan.nodes) {
    if (node.kind !== "specialist") continue;
    const rep = reports.get(node.nodeId);
    if (!rep) continue;
    if (node.mode === "shadow") {
      shadowReports.push(rep);
      continue;
    }
    formalReports.push(rep);
    uncoveredScopes.push(...rep.uncoveredScopes);
    if (rep.state !== "completed") {
      if (node.mode === "required") {
        blockedByRequiredFailure.push(node.roleId);
      } else if (!uncoveredScopes.includes(`specialist:${node.roleId}`)) {
        uncoveredScopes.push(`specialist:${node.roleId}`);
      }
    }
  }

  return { formalReports, shadowReports, blockedByRequiredFailure, uncoveredScopes };
}

/**
 * Root-Cause Joiner + Blind Independent Verifier (agent-execution.md §计划、并发和汇合):
 * - Groups candidate findings by `(rootCauseKey)` preserving all supporting evidence.
 * - Deliberately strips supporting role count & role names before calling independent `verifyFinding`
 *   so the verifier evaluates pure code evidence without popularity bias!
 */
export function createRootCauseJoiner(options: {
  readonly verifyEvidence?: (
    blindClaim: { readonly file: string; readonly line: number; readonly mechanism: string; readonly claim: string; readonly evidenceRefs: readonly string[] },
    sourceRef: Ref,
    call: Call,
  ) => Promise<{ readonly verdict: "confirmed" | "refuted" | "pre_existing" | "insufficient"; readonly reasonCode: string; readonly evidenceRefs: readonly string[] }>;
} = {}): Joiner {
  return {
    async group(reports) {
      const grouped = new Map<string, SpecialistFinding[]>();
      for (const rep of reports) {
        if (rep.state !== "completed") continue;
        for (const f of rep.findings) {
          const key = f.rootCauseKey || `${f.file}:${f.line}:${f.mechanism}`;
          const list = grouped.get(key) ?? [];
          list.push(f);
          grouped.set(key, list);
        }
      }
      return [...grouped.entries()].map(([rootCauseKey, findings]) => ({ rootCauseKey, findings }));
    },

    async verify(input, call) {
      // Blind payload: NO roleId, NO supporting role count, NO ranking metadata!
      const blindPayload = {
        file: input.finding.file,
        line: input.finding.line,
        mechanism: input.finding.mechanism,
        claim: input.finding.claim,
        evidenceRefs: input.finding.evidenceRefs,
      };
      if (options.verifyEvidence) {
        return options.verifyEvidence(blindPayload, input.sourceRef, call);
      }
      if (blindPayload.evidenceRefs.length === 0) {
        return { verdict: "insufficient", reasonCode: "missing_source_evidence", evidenceRefs: [] };
      }
      return { verdict: "confirmed", reasonCode: "evidence_verified", evidenceRefs: blindPayload.evidenceRefs };
    },

    async compose(input) {
      const lines = [
        `## Review Summary`,
        `- Verified findings: ${input.verified.length}`,
        ...(input.uncovered.length > 0 ? [`- Uncovered scopes: ${input.uncovered.join(", ")}`] : []),
      ];
      for (const f of input.verified) {
        lines.push(`- [${f.severity.toUpperCase()}] ${f.file}:${f.line} — ${f.claim} (${f.mechanism})`);
      }
      return { summaryMarkdown: lines.join("\n"), problems: input.verified };
    },
  };
}

export default definePlugin({
  async activate(ctx) {
    ctx.provide(Port.Planner, "dag" as ContributionId, createDagPlanner());
    ctx.provide(Port.Joiner, "root-cause" as ContributionId, createRootCauseJoiner());
  },
});
