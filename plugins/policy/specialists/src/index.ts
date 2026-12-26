import { existsSync, readFileSync } from "node:fs";

import {
  createSdkError,
  definePlugin,
  digestStructured,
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
  SpecialistRoleDescriptor,
} from "@aicr/plugin-sdk/contracts/routing";
import { compileRepositoryPathRule } from "@aicr/runtime";

export type TriBool = "yes" | "no" | "unknown";

export type MatchExpr =
  | { readonly all: readonly MatchExpr[] }
  | { readonly any: readonly MatchExpr[] }
  | { readonly not: MatchExpr }
  | { readonly field: string; readonly op: "anyGlob" | "contains" | "eq"; readonly value: string };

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
  return paths.some(compileRepositoryPathRule(expr.value)) ? "yes" : "no";
}

export interface BuiltinSpecialistRule extends SpecialistRoleDescriptor {
  readonly when: MatchExpr;
}

// Paths are positive hints for callers without semantic routing. A filename
// extension alone says little about whether the implementation is at risk.
function risk(roleId: string, ...paths: string[]): MatchExpr {
  const signal: MatchExpr = { field: "risks", op: "contains", value: roleId };
  if (!paths.length) return signal;
  return { any: [signal, ...paths.map((value): MatchExpr => ({ field: "paths", op: "anyGlob", value }))] };
}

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
    when: risk("access_control", "**/auth/**", "**/permission/**"),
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
    when: risk("deployment", "**/deploy/**", "**/Dockerfile*"),
  },
  {
    roleId: "concurrency",
    priority: 90,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "concurrency-review",
    promptRef: "aicr.policy.specialists/concurrency",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context", "aicr.search_code"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: risk("concurrency", "**/queue/**"),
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
    when: risk("compatibility", "**/contracts/**"),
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
    when: risk("configuration", "**/config*", "**/config/**", "**/*-config.*", "**/*.config.*", "**/*_config.*"),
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
    when: risk("performance", "**/benchmarks/**", "**/*benchmark*"),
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
    when: risk("migration", "**/migrations/**"),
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
    when: risk("recovery", "**/rollback*", "**/backup*"),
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
    when: risk("memory_safety"),
  },
  {
    roleId: "reliability",
    priority: 88,
    mode: "parallel",
    executor: "pi_subsession",
    chain: "reliability-review",
    promptRef: "aicr.policy.specialists/reliability",
    toolSet: ["aicr.get_review_context", "aicr.fetch_more_context", "aicr.search_code"],
    maxCalls: 640,
    timeoutMs: 21_600_000,
    conflicts: [],
    when: risk("reliability"),
  },
];

export function resolveBuiltinSpecialistRoles(
  enabledRoles: readonly string[],
  overrides: Readonly<Record<string, {
    readonly mode?: SpecialistMode | undefined;
    readonly chain?: string | undefined;
    readonly extra_paths?: readonly string[] | undefined;
  }>> = {},
): readonly BuiltinSpecialistRule[] {
  const byId = new Map(BUILTIN_SPECIALIST_ROLES.map((role) => [role.roleId, role]));
  for (const [roleId, config] of Object.entries(overrides)) {
    if (!byId.has(roleId) || (config.chain !== undefined && !config.chain.trim()) ||
        (config.mode !== undefined && !["required", "parallel", "shadow"].includes(config.mode))) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.specialist_override_invalid", { args: { roleId } });
    }
    // Reject invalid patterns at configuration time, even for temporarily disabled roles.
    for (const glob of config.extra_paths ?? []) compileRepositoryPathRule(glob);
  }
  return [...new Set(enabledRoles)].map((roleId) => {
    const role = byId.get(roleId);
    if (!role) throw createSdkError(ErrorCode.InvalidContract, "errors.specialist_role_not_configured", { args: { roleId } });
    const config = overrides[roleId];
    const mode = config?.mode ?? role.mode;
    return {
      ...role, mode, chain: config?.chain ?? role.chain,
      ...(config?.extra_paths ? { extraPaths: [...new Set(config.extra_paths)] } : {}),
      // The shadow worker has no Pi session or tool authority.
      ...(mode === "shadow" ? { executor: "single_model" as const, toolSet: [] } : {}),
    };
  });
}

export const TARGETED_SUBAGENT_ROLES = ["evidence", "contract", "state", "fix"] as const;

export function readBuiltinSpecialistPrompt(roleId: string, locale: "en" | "zh-CN" = "en"): string {
  if (roleId !== "verifier" && !TARGETED_SUBAGENT_ROLES.some((role) => role === roleId) && !BUILTIN_SPECIALIST_ROLES.some((role) => role.roleId === roleId)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.specialist_role_not_configured", { args: { roleId } });
  }
  const file = roleId === "access_control" ? "access" : roleId;
  const suffix = locale === "zh-CN" ? ".zh-CN.system.md" : ".system.md";
  const candidate = new URL(`../templates/${file}${suffix}`, import.meta.url);
  const url = locale === "zh-CN" && existsSync(candidate)
    ? candidate
    : new URL(`../templates/${file}.system.md`, import.meta.url);
  const text = readFileSync(url, "utf8").replaceAll("\r\n", "\n");
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  return (end < 0 ? text : text.slice(end + 5)).trim();
}

export function listSpecialistTemplates(): readonly {
  readonly owner: string;
  readonly name: string;
  readonly locales: readonly string[];
  readonly parityOk: boolean;
  readonly previews: Readonly<Record<string, string>>;
}[] {
  const roleIds = [...BUILTIN_SPECIALIST_ROLES.map((role) => role.roleId), "verifier", ...TARGETED_SUBAGENT_ROLES];
  return roleIds.map((roleId) => {
    const file = roleId === "access_control" ? "access" : roleId;
    const locales: string[] = [];
    const previews: Record<string, string> = {};
    const zhUrl = new URL(`../templates/${file}.zh-CN.system.md`, import.meta.url);
    const enUrl = new URL(`../templates/${file}.system.md`, import.meta.url);
    if (existsSync(zhUrl)) {
      const text = readFileSync(zhUrl, "utf8").trim();
      if (text) {
        locales.push("zh-CN");
        previews["zh-CN"] = text;
      }
    }
    if (existsSync(enUrl)) {
      const text = readFileSync(enUrl, "utf8").trim();
      if (text) {
        locales.push("en");
        previews["en"] = text;
      }
    }
    return {
      owner: "@aicr/plugin-policy-specialists",
      name: roleId,
      locales,
      parityOk: locales.includes("zh-CN") && locales.includes("en"),
      previews,
    };
  });
}

const PRIMARY_NODE: PlanNode = { nodeId: "primary", kind: "main", roleId: "primary", mode: "required", dependsOn: [] };

function withFinalSteps(nodes: readonly PlanNode[]): PlanNode[] {
  const dependencies = nodes.filter(({ mode }) => mode !== "shadow").map(({ nodeId }) => nodeId);
  return dependencies.length === 1 ? [...nodes] : [
    ...nodes,
    { nodeId: "join", kind: "join", roleId: "joiner", mode: "required", dependsOn: dependencies },
    { nodeId: "verify", kind: "verify", roleId: "verifier", mode: "required", dependsOn: ["join"] },
    { nodeId: "compose", kind: "compose", roleId: "primary", mode: "required", dependsOn: ["verify"] },
  ];
}

export function createDagPlanner(rules: readonly BuiltinSpecialistRule[] = BUILTIN_SPECIALIST_ROLES): Planner {
  const ruleMap = new Map(rules.map((r) => [r.roleId, r]));

  return {
    async propose({ facts, roles, current }): Promise<ReviewPlan> {
      const requestedLimit = facts.maxPerReview ?? 6;
      if (typeof requestedLimit !== "number" || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.specialist_limit_invalid");
      }
      const limit = requestedLimit;
      const selected = new Set(Array.isArray(facts.selectedRoles) ? facts.selectedRoles : []);
      const high = new Set(Array.isArray(facts.highRisks) ? facts.highRisks : []);
      const simple = facts.complexity === "simple";
      const enabled = new Map(roles.map((role) => [role.roleId, role]));
      const checks = current?.nodes.filter((node) => node.kind === "main" || node.kind === "specialist") ?? [];
      const admitted = new Map<string, SpecialistRoleDescriptor>();
      for (const node of checks) {
        if (node.kind !== "specialist" || node.evidenceRef) continue;
        const role = enabled.get(node.roleId);
        if (!role || role.mode !== node.mode) throw createSdkError(ErrorCode.Denied, "errors.graph_node_denied");
        admitted.set(role.roleId, role);
      }
      const skipped = new Map<string, string>();
      const matched = new Map<string, SpecialistRoleDescriptor>();
      for (const role of enabled.values()) {
        const id = role.roleId;
        if (admitted.has(id)) continue;
        const rule = ruleMap.get(id);
        const extra = (role.extraPaths ?? []).map((value): MatchExpr => ({ field: "paths", op: "anyGlob", value }));
        const tri = rule ? evaluateMatchExpr({ any: [rule.when, ...extra] }, facts) : "yes";
        const requested = role.mode !== "shadow" && selected.has(id);
        if (tri !== "yes" && !requested && !high.has(id)) {
          const unknown = tri === "unknown" || facts.incomplete === true;
          if (unknown && role.mode === "required") {
            throw createSdkError(ErrorCode.Conflict, "errors.required_specialist_match_unknown", { args: { roleId: id } });
          }
          skipped.set(id, unknown ? "when_unknown_optional" : "when_not_matched");
        } else if ((simple || facts.selectedRoles !== undefined) && role.mode === "parallel" && !requested && !high.has(id)) {
          skipped.set(id, facts.selectedRoles === undefined ? "awaiting_main_selection" : "not_selected");
        } else {
          matched.set(id, role);
        }
      }

      // Scheduled checks retain their original node identities and count towards
      // the same soft limit across replans. Shadow work has a separate budget.
      const priority = (role: SpecialistRoleDescriptor) =>
        role.mode === "required" ? 3 : role.mode === "shadow" ? 0 : high.has(role.roleId) ? 2 : 1;
      const ordered = [...matched.values()].sort((a, b) =>
        priority(b) - priority(a) || b.priority - a.priority || a.roleId.localeCompare(b.roleId));
      let formalCount = [...admitted.values()].filter(({ mode }) => mode !== "shadow").length;
      const exceptions = [...(current?.limitExceptions ?? [])];
      const added: PlanNode[] = [];
      const pending = new Set<string>();
      function admit(role: SpecialistRoleDescriptor): boolean {
        const id = role.roleId;
        if (admitted.has(id)) return true;
        if (skipped.has(id)) return false;
        if (pending.has(id)) throw createSdkError(ErrorCode.DependencyCycle, "errors.plan_dag_cycle_detected");
        pending.add(id);
        const dependencies = [...new Set(role.dependsOnRoles)];
        for (const dep of dependencies) {
          const dependency = admitted.get(dep) ?? matched.get(dep);
          if (!dependency || (role.mode !== "shadow" && dependency.mode === "shadow") || !admit(dependency)) {
            if (priority(role) >= 2) throw createSdkError(ErrorCode.Conflict, "errors.graph_dependency_invalid");
            skipped.set(id, "dependency_unavailable");
            return false;
          }
        }
        pending.delete(id);
        const conflict = [...admitted.values()].find((other) => other.conflicts.includes(id) || role.conflicts.includes(other.roleId));
        if (conflict) {
          if (priority(role) >= 2) {
            throw createSdkError(ErrorCode.Conflict, "errors.mutually_exclusive_required_specialists", {
              args: { a: conflict.roleId, b: id },
            });
          }
          skipped.set(id, `conflict_with_${conflict.roleId}`);
          return false;
        }
        if (role.mode !== "shadow") {
          if (formalCount >= limit) {
            if (priority(role) < 2) {
              skipped.set(id, "max_per_review");
              return false;
            }
            exceptions.push({ roleId: id, reasonCode: role.mode === "required" ? "required" : "high_risk" });
          }
          formalCount++;
        }
        admitted.set(id, role);
        added.push({
          nodeId: `spec:${id}`, kind: "specialist", roleId: id, mode: role.mode,
          dependsOn: dependencies.map((dep) => `spec:${dep}`),
        });
        return true;
      }
      for (const role of ordered) admit(role);
      if (current && !added.length) return current;

      if (!current) {
        const required = added.filter((node) => node.mode === "required").map((node) => node.nodeId);
        checks.push(simple && required.length ? { ...PRIMARY_NODE, dependsOn: required } : PRIMARY_NODE);
      }
      return {
        ...current,
        planVersion: (current?.planVersion ?? 0) + 1,
        nodes: withFinalSteps([...checks, ...added]),
        skippedRoles: [...skipped].map(([roleId, reasonCode]) => ({ roleId, reasonCode })),
        ...(exceptions.length ? { limitExceptions: exceptions } : {}),
      };
    },

    async revise({ current, newEvidenceRef }): Promise<ReviewPlan> {
      const requestedRole = newEvidenceRef.roleId ?? "evidence";
      const evidenceDigest = digestStructured([
        newEvidenceRef.scope, newEvidenceRef.revision ?? null, newEvidenceRef.id, newEvidenceRef.digest, requestedRole,
      ]);
      const extraId = requestedRole === "evidence" ? `recheck:${evidenceDigest}` : `recheck:${requestedRole}:${evidenceDigest.slice(0, 12)}`;
      if (current.nodes.some((n) => n.nodeId === extraId || n.evidenceRef?.id === newEvidenceRef.id)) return current;
      const checks = current.nodes.filter((node) => node.kind === "main" || node.kind === "specialist");
      const main = checks.find(({ kind }) => kind === "main");
      if (!main) throw createSdkError(ErrorCode.InvalidContract, "errors.graph_main_or_final_invalid");
      const validIds = new Set(checks.filter(({ mode }) => mode !== "shadow").map(({ nodeId }) => nodeId));
      const explicitDeps = (newEvidenceRef.dependsOn ?? []).filter((id) => validIds.has(id));
      const dependsOn = explicitDeps.length ? [...new Set(explicitDeps)] : [main.nodeId];
      // Rebuild aggregates so the new check is always reachable from the final result.
      const nextNodes = withFinalSteps([...checks, {
        nodeId: extraId, kind: "specialist", roleId: requestedRole, mode: "required", dependsOn, evidenceRef: newEvidenceRef,
      }]);
      return {
        ...current,
        planVersion: current.planVersion + 1,
        nodes: nextNodes,
        revisionBasisRef: newEvidenceRef,
      };
    },
  };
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
      return { verdict: "insufficient", reasonCode: "verifier_not_configured", evidenceRefs: [] };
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
