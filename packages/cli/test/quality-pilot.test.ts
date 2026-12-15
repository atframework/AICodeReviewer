import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { compareQualityPilot, type EvalExample } from "@aicr/eval";
import { expect, it } from "vitest";
import { runCli } from "../src/app.js";

const root = resolve("eval/quality");
const input = () => JSON.parse(readFileSync(resolve(root, "pilot.json"), "utf8"));
const fixtures = readdirSync(resolve(root, "cases")).map(file =>
  JSON.parse(readFileSync(resolve(root, "cases", file), "utf8")) as EvalExample);

it("pairs a negative control and two defect families without configuration, providers or release authority", async () => {
  const call = async (...args: string[]) => {
    let out = "";
    const code = await runCli(["eval", "--eval-dir", resolve(root, "cases"), ...args], { cwd: root,
      stdout: { write: line => { out += line; } }, stderr: { write: () => {} } });
    return { code, result: out ? JSON.parse(out) : null };
  };
  expect((await call("--quality-manifest")).result).toHaveLength(3);
  const args = ["--quality-pilot", "pilot.json"];
  expect((await call(...args, "--validate-only")).result).toMatchObject({ ok: true, fixtureCount: 3 });
  expect((await call(...args, "--verify-candidates", "1")).code).toBe(1);
  expect((await call(...args, "--routing-captures", "empty")).code).toBe(1);
  expect((await call(...args)).result).toMatchObject({ samples: 3, projects: 2, gold: 2, highRisk: 2,
    results: { A: { recall: 0.5, falsePositive: 1, harmful: 1 }, B: { falsePositive: 0 }, C: { recall: 1, p95Ms: 1500 } },
    filtering: { changes: [], blockers: ["safety_or_recovery", "sample", "uncertainty"] },
    specialists: { changes: [{ example: "stale-worker", change: "gain", high: true }] }, automaticRelease: false });
});

it("retains costs and losses, including duplicate votes and failures without feedback", () => {
  const pilot = input();
  const first = pilot.results[0];
  first.A.findings.push({ ...first.A.findings[0], id: "extra" });
  Object.assign(first.B, { findings: [], status: "timeout", costMicros: null, durationMs: null });
  const report = compareQualityPilot(fixtures, pilot);
  expect(report.results.A).toMatchObject({ duplicates: 1, hits: 1 });
  expect(report.results.B).toMatchObject({ interrupted: 1, costMicros: null, p95Ms: null, recall: 0 });
  expect(report.filtering.blockers).toEqual(expect.arrayContaining(["high_risk_loss", "recall", "B_incomplete", "B_budget", "B_latency"]));
  pilot.results.reverse();
  expect(compareQualityPilot(fixtures, pilot)).toEqual(report);
});

it("rejects stale sources, changed tools, repeated families and unsupported decisions", () => {
  for (const change of [{ fingerprint: "stale" }, { tools: "other" }, { model: "other" }, { strategy: "other" },
    { costMicros: -1 }, { requests: 1.5 }, { findings: [{ id: "x", mechanism: "other", verdict: "confirmed", fix: "none" }] }]) {
    const data = input();
    Object.assign(data.results[0].A, change);
    expect(() => compareQualityPilot(fixtures, data)).toThrow();
  }
  const data = input();
  data.results[0].family = data.results[1].family;
  expect(() => compareQualityPilot(fixtures, data)).toThrow();
  expect(() => compareQualityPilot(fixtures.slice(1), input())).toThrow();
});
