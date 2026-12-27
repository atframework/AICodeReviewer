import { describe, expect, it } from "vitest";

import { ErrorCode } from "@aicr/plugin-sdk";
import type { PlanNode, ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";

import { runReviewGraph, validateReviewGraph, type ReviewNodeResult } from "../src/index.js";

const scope = { canRun: () => true };
const plan = (nodes: PlanNode[]): ReviewPlan => ({ planVersion: 1, nodes, skippedRoles: [] });
const node = (nodeId: string, kind: PlanNode["kind"], dependsOn: string[] = [], mode: PlanNode["mode"] = "required"): PlanNode => (
  { nodeId, roleId: nodeId, kind, dependsOn, mode }
);
const main = node("M", "main");
const outcome = (value: string) => ({ state: "succeeded", value } as const);

describe("P16 formal review graph", () => {
  it("accepts the single-main plan and rejects illegal dependencies and unauthorized roles before dispatch", () => {
    expect(validateReviewGraph(plan([main]), scope)).toBe("M");
    expect(() => validateReviewGraph(plan([main, main]), scope)).toThrow(ErrorCode.InvalidContract);
    expect(() => validateReviewGraph(plan([main, node("D", "compose", ["missing"])]), scope)).toThrow(ErrorCode.InvalidContract);
    expect(() => validateReviewGraph(plan([main, node("A", "specialist", ["D"]), node("D", "compose", ["A"])]), scope)).toThrow(ErrorCode.DependencyCycle);
    expect(() => validateReviewGraph(plan([main, node("S", "specialist", [], "shadow"), node("D", "compose", ["M", "S"])]), scope)).toThrow(ErrorCode.InvalidContract);
    expect(() => validateReviewGraph(plan([main, node("A", "specialist"), node("D", "compose", ["M"])]), scope)).toThrow(ErrorCode.InvalidContract);
    expect(() => validateReviewGraph(plan([main]), { canRun: () => false })).toThrow(ErrorCode.Denied);
    expect(() => validateReviewGraph(plan([main]), { ...scope, requiredRoles: new Set(["A"]) })).toThrow(ErrorCode.InvalidContract);
  });

  it("starts C as soon as A commits, keeps B in flight and skips the shadow branch", async () => {
    const b = Promise.withResolvers<ReviewNodeResult<string>>();
    const c = Promise.withResolvers<void>();
    const started: string[] = [];
    const persisted: string[] = [];
    const result = runReviewGraph({
      plan: plan([
        node("A", "specialist"), node("B", "specialist"), node("C", "specialist", ["A"]), main,
        node("S", "join", ["M", "A", "B", "C"]), node("D", "compose", ["S"]), node("X", "specialist", [], "shadow"),
      ]),
      scope, maxParallel: 2, signal: new AbortController().signal,
      execute: async ({ nodeId }, dependencies) => {
        started.push(nodeId);
        if (nodeId === "B") return b.promise;
        if (nodeId === "C") {
          expect(dependencies.get("A")).toEqual(outcome("A"));
          c.resolve();
        }
        return outcome(nodeId);
      },
      save: async (id) => { persisted.push(id); },
    });
    try {
      await c.promise;
      expect(started.slice(0, 3)).toEqual(["A", "B", "C"]);
      expect(persisted).toEqual(["A"]);
    } finally {
      b.resolve(outcome("B"));
    }
    expect((await result).terminal).toEqual(outcome("D"));
    expect(started).not.toContain("X");
  });

  it("schedules all known checks from restored results before paying for verification", async () => {
    const checks = ["A", "B", "C"];
    const executed: string[] = [];
    const saved: string[] = [];
    for (let count = 0; count <= checks.length; count++) {
      const planned = checks.slice(0, count);
      const result = await runReviewGraph({
        plan: { ...plan([main, ...planned.map((id) => node(id, "specialist")),
          node("J", "join", ["M", ...planned]), node("V", "verify", ["J"]), node("D", "compose", ["V"])]),
          planVersion: count + 1 },
        scope, maxParallel: 2, signal: new AbortController().signal,
        initial: new Map([["M", outcome(checks.join(","))]]),
        shouldReplan: (id, item) => id === "M" && item.state === "succeeded" &&
          item.value.split(",").some((check) => !planned.includes(check)),
        execute: async ({ nodeId }) => { executed.push(nodeId); return outcome(nodeId); },
        save: async (id) => { saved.push(id); },
      });
      if (count < checks.length) {
        expect(result.replanTriggered).toBe(true);
        expect(result.results.size).toBe(1);
        expect(executed).toEqual([]);
      } else expect(result.terminal).toEqual(outcome("D"));
    }
    expect(executed).toEqual(["A", "B", "C", "J", "V", "D"]);
    expect(saved).toEqual(executed);
  });

  it.each(["required", "parallel"] as const)("handles a failed %s dependency at the join", async (mode) => {
    const executed: string[] = [];
    const result = await runReviewGraph({
      plan: plan([main, node("A", "specialist", [], mode), node("C", "specialist", ["A"], "parallel"), node("S", "join", ["M", "C"]), node("D", "compose", ["S"])]),
      scope, maxParallel: 2, signal: new AbortController().signal,
      initial: new Map([["M", outcome("M")]]),
      execute: async ({ nodeId }, dependencies) => {
        executed.push(nodeId);
        if (nodeId === "A") return { state: "failed", reason: "timeout" };
        if (nodeId === "S") expect(dependencies.get("C")).toEqual({ state: "blocked", reason: "A" });
        return outcome(nodeId);
      },
      save: async () => {},
    });
    expect(executed).not.toContain("M");
    expect(executed).not.toContain("C");
    expect(result.terminal.state).toBe(mode === "required" ? "blocked" : "succeeded");
  });

  it("releases the graph slot during waiting_retry so C starts after A while B waits, and skips D1 when V triggers v2", async () => {
    let clock = 10_000;
    const events: string[] = [];
    let bAttempts = 0;
    const v1 = plan([
      node("M", "main"),
      node("A", "specialist"),
      node("B", "specialist"),
      node("C", "specialist", ["A"]),
      node("S", "join", ["M", "A", "B", "C"]),
      node("V", "verify", ["S"]),
      node("D", "compose", ["V"]),
    ]);
    const res = await runReviewGraph({
      plan: v1,
      scope,
      maxParallel: 2,
      signal: new AbortController().signal,
      now: () => clock,
      shouldReplan: (id) => id === "V",
      execute: async ({ nodeId }) => {
        events.push(`start:${nodeId}`);
        if (nodeId === "B" && bAttempts === 0) {
          bAttempts++;
          return { state: "waiting_retry", notBeforeMs: clock + 25, reason: "rate_limited" };
        }
        if (nodeId === "C") {
          // Advance clock so B's retry becomes due after C already ran!
          clock += 30;
        }
        return outcome(nodeId);
      },
      save: async (id) => { events.push(`save:${id}`); },
    });
    expect(res.replanTriggered).toBe(true);
    // B yielded its slot on retry; A completed and C ran before B's retry completed!
    expect(events.indexOf("start:C")).toBeGreaterThan(events.indexOf("save:A"));
    // D1 compose was skipped because V triggered v2 replan!
    expect(events).not.toContain("start:D");
    expect(res.results.has("D")).toBe(false);
    expect(res.results.get("V")).toEqual(outcome("V"));
  });
});
