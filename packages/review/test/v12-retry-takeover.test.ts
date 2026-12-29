import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const worker = resolve("packages/review/test/fixtures/v12-takeover-worker.mjs");
let dir: string;
let base: string;
let head: string;
beforeEach(() => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  dir = mkdtempSync(join(root, "review-retry-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const commit = (value: string) => {
    writeFileSync(join(repo, "example.txt"), value);
    git("add", ".");
    git("commit", "-m", value);
    return git("rev-parse", "HEAD");
  };
  base = commit("before");
  head = commit("after");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(backend: string, scenario: string, exits: number[]) {
  for (const [phase, code] of exits.entries()) {
    const child = spawnSync(process.execPath, [worker, dir, backend, scenario, String(phase), base, head], {
      windowsHide: true, encoding: "utf8", timeout: 30_000,
    });
    const diagnostics = child.stderr.replace(/postgres(?:ql)?:\/\/[^\s]+/giu, "[redacted]");
    expect(child.status, diagnostics).toBe(code);
  }
  return readFileSync(join(dir, "events"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("B1/B2 durable formal node decisions", () => {
  for (const backend of ["sqlite", "postgres"]) {
    it.skipIf(backend === "postgres" && !process.env.AICR_PG_TEST_URL)(
      "restores before tool execution and during backoff, then upgrades the graph exactly once on " + backend, () => {
        const events = run(backend, "interrupted", [80, 81, 0]);
        const sent = events.filter((event) => event.role);
        expect(sent.map(({ role }) => role).slice(0, 5)).toEqual(["routing", "configuration", "primary", "primary", "primary"]);
        expect(sent[2]).toMatchObject({ upstream: true, previous: 0, model: "a", choices: expect.arrayContaining(["reliability", "compatibility"]) });
        expect(sent[3]).toMatchObject({ phase: "1", previous: 1 });
        expect(sent[4]).toMatchObject({ phase: "2", previous: 1 });
        const waiting = events.find(({ status }) => status === "waiting_retry");
        expect(sent[4].sentAt).toBeGreaterThanOrEqual(waiting.notBeforeMs);
        expect(events.find(({ logicalCallId, status }) => logicalCallId === waiting.logicalCallId && status === "settled"))
          .toMatchObject({ attempt: 2, deadlineMs: waiting.deadlineMs });
        expect(events.filter(({ tool }) => tool)).toEqual([{ phase: "1", tool: "aicr.publish_summary", failed: false }]);
        expect(sent.slice(5).map(({ role }) => role).sort()).toEqual(["compatibility", "reliability"]);
        expect(sent.slice(5).every(({ model }) => model === "e")).toBe(true);
        const last = events.at(-1);
        expect(last).toMatchObject({ result: { status: "completed", fence: 3 },
          routing: { complexity: "medium", highRisks: ["reliability"] },
          report: { totalInputTokens: 60, totalOutputTokens: 12, totalCostMicros: 18 } });
        expect(last.selection).toHaveLength(2);
        for (const text of ["Configuration examined.", "Main review.", "Compatibility examined.", "Recovery examined."]) {
          expect(last.report.summary.split(text)).toHaveLength(2);
        }
      }, 90_000);
  }

  it("resumes a required specialist on its final busy pool without spending an unsent attempt", () => {
    const events = run("sqlite", "pool_busy", [85, 0]);
    const wait = events.find(({ status }) => status === "waiting_retry");
    expect(wait).toMatchObject({ modelIndex: 3, attempt: 1, history: [
      { modelIndex: 0, reason: "rate_limit" }, { modelIndex: 1, reason: "pool_busy" },
      { modelIndex: 2, reason: "active_cooldown" },
    ] });
    expect(events.filter(({ role }) => role === "configuration").map(({ model, phase }) => [model, phase]))
      .toEqual([["a", "0"], ["d", "1"]]);
    expect(events.find(({ logicalCallId, status }) => logicalCallId === wait.logicalCallId && status === "settled"))
      .toMatchObject({ attempt: 2, modelIndex: 3, deadlineMs: wait.deadlineMs });
    expect(events.at(-1).result).toMatchObject({ status: "completed", fence: 2 });
  }, 60_000);

  it("checks a locally full pool without restoring the same session and writing repeated requests", () => {
    const events = run("sqlite", "pool_stays_busy", [0]);
    const wait = events.findIndex(({ status }) => status === "waiting_retry");
    const free = events.findIndex(({ capacityCheck }) => capacityCheck === 3);
    expect(wait).toBeGreaterThan(0);
    expect(free).toBeGreaterThan(wait);
    expect(events.slice(wait, free).filter((event) => event.request)).toHaveLength(0);
    expect(events.filter(({ role }) => role === "configuration").map(({ model }) => model)).toEqual(["a", "d"]);
    expect(events.at(-1).result.status).toBe("completed");
  }, 60_000);

  it("settles an authorized physical reply after cancellation without publishing a report", () => {
    const events = run("sqlite", "late_reply", [0]);
    expect(events.filter((e) => e.settled !== undefined).map(({ settled, calls, detached }) => [settled, calls, detached]))
      .toEqual([[3, 1, true], [6, 2, false], [9, 3, true]]);
    expect(events.at(-1).result.status).toBe("cancelled");
    expect(events.at(-1).report).toBeUndefined();
  }, 60_000);

  it("replays a routed decision and its usage after a crash before saving the tier", () => {
    const events = run("sqlite", "route", [84, 0]);
    expect(events.filter(({ role }) => role).map(({ role }) => role)).toEqual(["routing", "configuration", "primary"]);
    expect(events.at(-1)).toMatchObject({ result: { status: "completed", fence: 2 }, selection: [],
      routing: { complexity: "simple" }, report: { totalInputTokens: 30, totalOutputTokens: 6, totalCostMicros: 9 } });
  }, 60_000);

  it.each(["receipt_conflict", "after_receipt", "cancel_after_receipt"])(
    "commits the primary reply and its cost together for %s", (scenario) => {
      const events = run("sqlite", scenario, scenario === "receipt_conflict" ? [0] : [87, 0]);
      if (scenario === "receipt_conflict") expect(events.filter(({ injected }) => injected)).toHaveLength(1);
      expect(events.filter(({ role }) => role).map(({ role }) => role)).toEqual(["routing", "configuration", "primary"]);
      expect(events.filter(({ calls }) => calls).map(({ calls, settled }) => [calls, settled]))
        .toEqual([[1, 3], [2, 6], [3, 9]]);
      expect(events.find(({ calls }) => calls === 3)).toMatchObject({ phase: "0", withReply: true });
      if (scenario === "cancel_after_receipt") {
        expect(events.at(-1).result.status).toBe("cancelled");
        expect(events.at(-1).report).toBeUndefined();
      } else expect(events.at(-1)).toMatchObject({ result: { status: "completed" }, report: { totalCostMicros: 9 } });
    }, 60_000);

  it("gives a busy alternate pool one chance before returning to the timed out pool", () => {
    const events = run("sqlite", "timeout_busy", [85, 0]);
    expect(events.find(({ status }) => status === "waiting_retry")).toMatchObject({ modelIndex: 1, attempt: 1 });
    expect(events.filter(({ role }) => role === "configuration").map(({ model }) => model)).toEqual(["a", "b"]);
    expect(events.at(-1).result).toMatchObject({ status: "completed" });
  }, 60_000);

  it("switches binding after the first request timeout and preserves that decision across restart", () => {
    const events = run("sqlite", "timeout", [82, 0]);
    expect(events.filter(({ role }) => role === "primary").map(({ model, phase }) => [model, phase]))
      .toEqual([["a", "0"], ["b", "1"]]);
    expect(events.find(({ status }) => status === "ready").history[0])
      .toMatchObject({ reason: "timeout", attempt: 1 });
    expect(events.at(-1).result).toMatchObject({ status: "completed", fence: 2 });
  }, 60_000);

  it("counts an in-flight request with unknown cost after a process exits without returning a reply", () => {
    const events = run("sqlite", "in_flight", [83, 0]);
    expect(events.filter(({ role }) => role === "primary").map(({ model }) => model)).toEqual(["a", "a", "b", "c"]);
    expect(events.find(({ status }) => status === "failed").history[0])
      .toMatchObject({ status: "interrupted", reason: "lease_lost", attempt: 1 });
    expect(events.at(-1).result).toMatchObject({ status: "failed", fence: 2 });
  }, 60_000);

  it.each([
    ["comparison_in_flight", [88, 0], "primary"],
    ["comparison_timeout", [0], "primary"],
    ["comparison_unconfirmed", [0], "configuration"],
  ] as const)("does not repeat an uncertain comparison request after %s", (scenario, exits, affectedRole) => {
    const events = run("sqlite", scenario, [...exits]);
    // Only one formal and one comparison send, including across a real worker exit.
    expect(events.filter(({ role }) => role === affectedRole).map(({ phase, model }) => [phase, model]))
      .toEqual([["0", "a"], ["0", "a"]]);
    expect(events.at(-1).result.status).toBe("failed");
    expect(events.at(-1).error).toContain("errors.model_cost_unconfirmed");
    expect(events.filter(({ calls }) => calls).map(({ calls }) => calls)).toEqual([1, 2, 3]);
  }, 60_000);

  it.each([
    ["comparison_admission_crash", 90, "a"],
    ["comparison_admission_released", 91, "a"],
    ["comparison_admission_timeout", 82, "b"],
  ] as const)("resumes without a phantom charge after %s", (scenario, code, binding) => {
    const events = run("sqlite", scenario, [code, 0]);
    expect(events.filter(({ role }) => role === "primary").map(({ phase, model }) => [phase, model]))
      .toEqual([["0", "a"], ["1", binding]]);
    expect(events.at(-1).result).toMatchObject({ status: "completed", fence: 2 });
  }, 60_000);

  it("reuses a saved comparison reply after process loss without another primary call", () => {
    const events = run("sqlite", "comparison_replay", [89, 0]);
    expect(events.filter(({ role }) => role === "primary").map(({ phase }) => phase)).toEqual(["0", "0"]);
    expect(events.at(-1).result).toMatchObject({ status: "completed", fence: 2 });
  }, 60_000);

  it.each([
    ["default", 3, "failed"],
    ["fourth", 4, "completed"],
    ["all_failed", 4, "failed"],
    ["guard_limit", 2, "failed"],
    ["chain_limit", 2, "failed"],
  ] as const)("keeps the selected candidate and both attempt ceilings after process loss for %s", (scenario, count, status) => {
    const events = run("sqlite", scenario, [82, 0]);
    const expected = ["a", "b", "c", "d"].slice(0, count);
    const actual = events.filter(({ role }) => role === "primary");
    expect(actual.map(({ model }) => model)).toEqual(expected);
    expect(actual.map(({ effort }) => effort)).toEqual(expected.map((alias) => "effort-" + alias));
    expect(actual[1].phase).toBe("1");
    expect(events.filter(({ role }) => role === "configuration")).toHaveLength(1);
    expect(events.at(-1).result).toMatchObject({ status, fence: 2 });
    expect(events.filter(({ status }) => status).at(-1)).toMatchObject({
      attempt: count, modelIndex: count - 1, status: status === "failed" ? "failed" : "settled",
    });
  }, 60_000);
});
