import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  BUILTIN_SPECIALIST_ROLES, createDagPlanner, listSpecialistTemplates,
  readBuiltinSpecialistPrompt, resolveBuiltinSpecialistRoles,
} from "@aicr/plugin-policy-specialists";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { admitRetry, decodeReply, encodeReply, nodeWindow, runReviewGraph, validateReviewGraph } from "@aicr/runtime";

import { applySpecialistSelection, classifyReviewRouting, scanRoutingEvidence } from "../src/pipeline/review-routing.js";

const roleIds = BUILTIN_SPECIALIST_ROLES.map(({ roleId }) => roleId);
const simple = async () => JSON.stringify({ complexity: "simple", risks: [], reason: "local change" });
const planner = createDagPlanner();
const scope = { canRun: () => true };
const formalIds = (plan: ReviewPlan) => plan.nodes.filter(({ kind, mode }) =>
  kind === "specialist" && mode !== "shadow").map(({ roleId }) => roleId);

describe("durable graph decisions", () => {
  it("shares 48 extra sends across nodes, fences and plans, preserving the initial node deadline", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const original = createTestCall({ fence: 1 });
      const takeover = createTestCall({ fence: 2 });
      const params = "run:window:primary";
      const pinned = await nodeWindow(db.stateStore, original, params, 1, 10_000);
      expect(await nodeWindow(db.stateStore, takeover, params, 2, 20_000)).toEqual(pinned);
      for (let i = 0; i < 47; i++) expect(await admitRetry(db.stateStore, original, "run", "node-" + i, 2)).toBe(true);
      const final = await Promise.all(["a", "b"].map((node) => admitRetry(db.stateStore, takeover, "run", node, 2)));
      expect(final.sort()).toEqual([false, true]);
      expect(await admitRetry(db.stateStore, takeover, "run", "node-0", 2)).toBe(true);
      expect(await admitRetry(db.stateStore, takeover, "run", "next", 1)).toBe(true);
      expect(await admitRetry(db.stateStore, takeover, "run", "node-0", 3)).toBe(false);
      expect(await admitRetry(db.stateStore, takeover, "another", "node-0", 2)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("restores opaque tool continuation data without serializing it into visible replay events", () => {
    const body = encodeReply({ requestId: "sample", content: "visible", reasoning: "internal",
      finishReason: "tool_calls", toolCalls: [{ id: "original", name: "reader", args: {} }],
      toolContinuation: () => ({ reasoningContent: "private-continuation" }) });
    const restored = decodeReply(body);
    expect(body).not.toContain("internal");
    expect(restored.toolContinuation?.()).toEqual({ reasoningContent: "private-continuation" });
    expect(JSON.stringify(restored)).not.toContain("private-continuation");
    expect(restored.toolCalls[0]?.id).toBe("original");
  });
});

describe("v1.2 pinned routing", () => {
  it("recognizes configuration filename segments without routing every YAML file", async () => {
    const roles = resolveBuiltinSpecialistRoles(["configuration"]);
    for (const path of ["review-config.yaml", "server.config.json", "fixtures/document.yaml"]) {
      const paths = [path];
      const expected = path === "fixtures/document.yaml" ? [] : ["configuration"];
      expect((await classifyReviewRouting({ paths, hunks: ["x"] })).risks).toEqual(expected);
      expect(formalIds(await planner.propose({ roles, facts: { paths, risks: [] } }, createTestCall()))).toEqual(expected);
    }
  });

  it("unions old paths, code without extensions, workspace globs and model evidence, with secrets removed", async () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz";
    const roles = resolveBuiltinSpecialistRoles(roleIds, { recovery: { extra_paths: ["legacy/**"] } });
    let prompt = "";
    const decision = await classifyReviewRouting({
      paths: ["legacy/shard", "renamed", "src/auth/check"],
      hunks: ["-memcpy(target, src, length)\n+mutex.lock()\n" + secret, "x".repeat(50_000)],
      roles, locale: "zh-CN", classify: async (value) => {
        prompt = value;
        return JSON.stringify({ complexity: "simple", risks: ["migration", "concurrency"], reason: "evidence " + secret });
      },
    });
    expect(prompt).toContain("复杂度");
    expect(prompt).not.toContain(secret);
    expect(prompt.length).toBeLessThan(18_000);
    expect(decision.complexity).toBe("medium");
    expect(decision.reason).not.toContain(secret);
    expect(decision.highRisks).toEqual(["access_control", "concurrency", "memory_safety", "migration", "recovery"]);
    expect(decision.sources).toEqual({
      access_control: ["path"], memory_safety: ["content"], concurrency: ["content", "model"],
      migration: ["model"], recovery: ["extra_paths"],
    });
  });

  it.each([
    ["catch (err) {}", "simple"],
    ["while (true) { try { send() } catch { continue } }", "medium"],
    ["retry non-idempotent insert()", "medium"],
    ["重复执行非幂等写入", "medium"],
  ])("distinguishes routine handling from evidenced high risk in %s", async (hunk, expected) => {
    const decision = await classifyReviewRouting({ paths: ["code"], hunks: [hunk], classify: simple });
    expect(decision.complexity).toBe(expected);
    expect(decision.risks).toContain("reliability");
    expect(decision.highRisks).toEqual(expected === "medium" ? ["reliability"] : []);
  });

  it.each(["broken", "{}", "x".repeat(9000), '{"complexity":"simple","reason":"ok","risks":["unknown"]}'])(
    "discards malformed model output without exposing raw text", async (raw) => {
      const input = { paths: ["notes"], hunks: ["change"], classify: async () => raw };
      expect(await classifyReviewRouting(input)).toMatchObject({ complexity: "medium", fallbackReason: "invalid_response" });
      expect(await classifyReviewRouting({ ...input, fallbackTier: "high" })).toMatchObject({ complexity: "high" });
    },
  );

  it("times out a gateway that ignores cancellation but propagates lost leases and review cancellation", async () => {
    let cancelled = false;
    const input = { paths: ["code"], hunks: ["ok"] };
    const timeout = await classifyReviewRouting({
      ...input, timeoutMs: 10,
      classify: async (_, signal) => new Promise<string>(() => {
        signal.addEventListener("abort", () => { cancelled = true; });
      }),
    });
    expect(cancelled).toBe(true);
    expect(timeout).toMatchObject({ complexity: "medium", fallbackReason: "timeout", incomplete: false });
    const lost = createSdkError(ErrorCode.LostLease, "errors.lost_lease");
    await expect(classifyReviewRouting({ ...input, classify: async () => { throw lost; } })).rejects.toBe(lost);
    const controller = new AbortController();
    await expect(classifyReviewRouting({ ...input, signal: controller.signal, classify: async () => {
      controller.abort(lost);
      return simple();
    } })).rejects.toBe(lost);
  });

  it("keeps deterministic risk hints beyond the classifier sample, including split tokens", async () => {
    async function* stream() {
      yield Buffer.alloc(2 * 1024 * 1024, 32);
      yield Buffer.from("unsafe; checkPermis");
      yield Buffer.from("sion; while(true){ ");
      yield Buffer.from("retry(); }");
    }
    const scanned = await scanRoutingEvidence(stream());
    const result = await classifyReviewRouting({ paths: ["data"], classify: simple, scanned });
    expect(result.highRisks).toEqual(expect.arrayContaining(["access_control", "reliability", "memory_safety"]));
    expect(result.incomplete).toBe(false);
    expect(result.fallbackReason).toBe("incomplete");
    expect(result.complexity).not.toBe("simple");
  });

  it("blocks an uncertain required check, retains a positive match and never lowers a high tier", async () => {
    const paths = ["data"];
    const roles = resolveBuiltinSpecialistRoles(["migration"]);
    const decision = await classifyReviewRouting({ paths, classify: simple });
    expect(decision).toMatchObject({ incomplete: true, complexity: "medium", fallbackReason: "incomplete" });
    await expect(planner.propose({ roles, facts: { paths, ...decision } }, createTestCall())).rejects
      .toMatchObject({ messageKey: "errors.required_specialist_match_unknown" });
    const certain = await classifyReviewRouting({
      paths, incomplete: true, hunks: ["DROP TABLE account"],
      classify: async () => JSON.stringify({ complexity: "high", risks: [], reason: "large change" }),
    });
    expect(certain.complexity).toBe("high");
    expect(formalIds(await planner.propose({ roles, facts: { paths, ...certain } }, createTestCall()))).toEqual(["migration"]);
  });
});

describe("v1.2 specialist policies", () => {
  it("validates overrides and applies optional roles without mutating workspace defaults", async () => {
    const roles = resolveBuiltinSpecialistRoles(["performance", "performance", "concurrency", "reliability"], {
      performance: { chain: "audit", mode: "parallel", extra_paths: ["old/**"] }, concurrency: { mode: "shadow" },
    });
    expect(roles).toHaveLength(3);
    expect(roles[0]).toMatchObject({ mode: "parallel", chain: "audit", extraPaths: ["old/**"] });
    expect(roles[1]).toMatchObject({ chain: "concurrency-review", executor: "single_model", toolSet: [] });
    expect(roles[2]).toMatchObject({ mode: "parallel", chain: "reliability-review" });
    expect(BUILTIN_SPECIALIST_ROLES.find(({ roleId }) => roleId === "performance")?.mode).toBe("shadow");
    const facts = { paths: ["old/service", "new/service"], risks: [] };
    expect(formalIds(await planner.propose({ roles, facts }, createTestCall()))).toEqual(["performance"]);
    expect(() => resolveBuiltinSpecialistRoles(["invalid"])).toThrow();
    expect(() => resolveBuiltinSpecialistRoles([], { invalid: {} })).toThrow();
    expect(() => resolveBuiltinSpecialistRoles([], { reliability: { extra_paths: ["../*"] } })).toThrow();
  });

  it.each([false, true])("lets the main reviewer request none or several roles after required=%s", async (required) => {
    const roles = resolveBuiltinSpecialistRoles(["configuration", "compatibility", "performance", "reliability"], {
      configuration: { mode: required ? "required" : "parallel" },
    });
    const paths = ["config", "contracts/update"];
    const decision = await classifyReviewRouting({ paths, hunks: ["config"], classify: simple });
    const call = createTestCall();
    const current = await planner.propose({ roles, facts: { paths, ...decision } }, call);
    expect(formalIds(current)).toEqual(required ? ["configuration"] : []);
    expect(current.nodes[0]?.dependsOn).toEqual(required ? ["spec:configuration"] : []);
    expect(await planner.propose({ roles, current, facts: { paths, ...decision, selectedRoles: [] } }, call)).toBe(current);
    const selections = ["performance", "disabled", "compatibility", "reliability", "reliability"].map((roleId) => ({
      roleId, reason: "check retries", evidence: "unbounded retry for writes",
    }));
    const revised = applySpecialistSelection(decision, selections, roles);
    expect(revised.complexity).toBe("medium");
    expect(revised.highRisks).toEqual(["reliability"]);
    expect(revised.risks).toEqual(["compatibility", "configuration", "reliability"]);
    const facts = { paths, ...revised, selectedRoles: selections.map(({ roleId }) => roleId) };
    const next = await planner.propose({ roles, current, facts }, call);
    expect(next.planVersion).toBe(2);
    expect(formalIds(next)).toEqual([...(required ? ["configuration"] : []), "reliability", "compatibility"]);
    expect(validateReviewGraph(next, scope)).toBe("compose");
    expect(await planner.propose({ roles, current: next, facts }, call)).toBe(next);
  });

  it("fills six ordinary seats by priority and ID, then adds a seventh high-risk role without restarting checks", async () => {
    const roles = roleIds.slice(0, 8).map((roleId) => ({
      ...BUILTIN_SPECIALIST_ROLES[0]!, roleId, mode: "parallel" as const, priority: roleId === "performance" ? 100 : 50,
    }));
    const call = createTestCall();
    const facts = { paths: [], risks: roles.slice(0, 7).map(({ roleId }) => roleId) };
    const current = await planner.propose({ roles, facts }, call);
    expect(formalIds(current)).toEqual(["performance", "access_control", "compatibility", "concurrency", "configuration", "deployment"]);
    expect(current.skippedRoles).toContainEqual({ roleId: "migration", reasonCode: "max_per_review" });
    const next = await planner.propose({ roles, current, facts: { ...facts, highRisks: ["recovery"] } }, call);
    expect(formalIds(next)).toEqual([...formalIds(current), "recovery"]);
    expect(next.limitExceptions).toEqual([{ roleId: "recovery", reasonCode: "high_risk" }]);
    const executed: string[] = [];
    const result = await runReviewGraph({
      plan: next, scope, maxParallel: 8, signal: call.signal, save: async () => {},
      initial: new Map(current.nodes.filter(({ kind }) => kind === "main" || kind === "specialist").map(({ nodeId }) =>
        [nodeId, { state: "succeeded" as const, value: nodeId }])),
      execute: async ({ nodeId }) => { executed.push(nodeId); return { state: "succeeded", value: nodeId }; },
    });
    expect(result.terminal.state).toBe("succeeded");
    expect(executed).toEqual(["spec:recovery", "join", "verify", "compose"]);
  });

  it("keeps all required and high-risk checks, charges no shadow seat and enforces eight concurrent nodes", async () => {
    const roles = resolveBuiltinSpecialistRoles(roleIds, {
      configuration: { mode: "required" }, compatibility: { mode: "required" }, deployment: { mode: "required" },
    });
    const highRisks = ["access_control", "reliability", "memory_safety", "concurrency", "recovery"];
    const facts = { paths: [], risks: roleIds, highRisks };
    const plan = await planner.propose({ roles, facts }, createTestCall());
    expect(formalIds(plan)).toHaveLength(9);
    expect(plan.limitExceptions).toHaveLength(3);
    expect(plan.nodes.filter(({ mode }) => mode === "shadow")).toHaveLength(1);
    expect(plan.nodes.find(({ kind }) => kind === "join")?.dependsOn).toHaveLength(10);
    let active = 0;
    let peak = 0;
    await runReviewGraph({
      plan, scope, maxParallel: 8, signal: new AbortController().signal, save: async () => {},
      execute: async ({ roleId }) => {
        expect(roleId).not.toBe("performance");
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return { state: "succeeded", value: roleId };
      },
    });
    expect(peak).toBe(8);
    const reduced = await planner.propose({ roles, facts: { ...facts, maxPerReview: 1 } }, createTestCall());
    expect(reduced.limitExceptions?.filter(({ reasonCode }) => reasonCode === "required")).toHaveLength(3);
  });

  it("rejects missing required dependencies and cycles, and reports optional gaps", async () => {
    const facts = { paths: [], risks: ["reliability", "compatibility"] };
    const [first, second] = resolveBuiltinSpecialistRoles(facts.risks);
    const dependent = { ...first!, dependsOnRoles: ["compatibility"] };
    const call = createTestCall();
    const plan = await planner.propose({ roles: [dependent], facts }, call);
    expect(plan.skippedRoles).toContainEqual({ roleId: "reliability", reasonCode: "dependency_unavailable" });
    await expect(planner.propose({ roles: [{ ...dependent, mode: "required" }], facts }, call)).rejects.toThrow();
    await expect(planner.propose({ roles: [dependent, { ...second!, dependsOnRoles: ["reliability"] }], facts }, call)).rejects
      .toMatchObject({ code: ErrorCode.DependencyCycle });
  });

  it("ships both languages for all 15 templates including all three expanded review scopes", () => {
    const { prompts } = JSON.parse(readFileSync("plugins/policy/specialists/aicr.plugin.json", "utf8"));
    const templates = listSpecialistTemplates();
    expect(templates).toHaveLength(15);
    for (const { name, parityOk } of templates) {
      expect(parityOk).toBe(true);
      const file = name === "access_control" ? "access" : name;
      expect(prompts).toContain("./templates/" + file + ".system.md");
      expect(prompts).toContain("./templates/" + file + ".zh-CN.system.md");
    }
    for (const locale of ["en", "zh-CN"] as const) {
      const prompt = readBuiltinSpecialistPrompt("verifier", locale);
      for (const field of ["cause.file", "cause.line", "cause.mechanism"]) expect(prompt).toContain(field);
    }
    for (const [roleId, english, chinese] of [
      ["reliability", "file descriptor", "非幂等"],
      ["access_control", "deserialization", "帧边界"],
      ["compatibility", "field numbers", "线协议"],
    ] as const) {
      expect(readBuiltinSpecialistPrompt(roleId, "en")).toContain(english);
      expect(readBuiltinSpecialistPrompt(roleId, "zh-CN")).toContain(chinese);
    }
  });
});
