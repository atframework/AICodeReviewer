import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { compareQualityPilot, qualityFingerprint, qualityPatchId, type EvalExample } from "@aicr/eval";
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
  const manifest = (await call("--quality-manifest")).result;
  expect(manifest).toHaveLength(3);
  expect(manifest).toContainEqual(expect.objectContaining({ exampleId: fixtures[0]!.id, patch: qualityPatchId(fixtures[0]!) }));
  const args = ["--quality-pilot", "pilot.json"];
  expect((await call(...args, "--validate-only")).result).toMatchObject({ ok: true, fixtureCount: 3 });
  expect((await call(...args, "--verify-candidates", "1")).code).toBe(1);
  expect((await call(...args, "--routing-captures", "empty")).code).toBe(1);
  expect((await call(...args)).result).toMatchObject({ samples: 3, projects: 2, gold: 2, highRisk: 2,
    results: { A: { recall: 0.5, falsePositive: 1, harmful: 1 }, B: { falsePositive: 0 }, C: { recall: 1, p95Ms: 1500 } },
    filtering: { changes: [], blockers: ["safety_or_recovery", "holdout", "sample", "uncertainty"] },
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
  expect(report.filtering.losses).toEqual({ total: 1, baselineHits: 1, interrupted: 1, completed: 0, highRisk: 1, rate: 1 });
  expect(report.filtering.blockers).toEqual(expect.arrayContaining(["high_risk_loss", "recall", "B_incomplete", "B_budget", "B_latency"]));
  pilot.results.reverse();
  expect(compareQualityPilot(fixtures, pilot)).toEqual(report);
});

it("checks held-out revisions and independent high-risk annotations without exposing reviewer IDs", () => {
  const pilot = input();
  const samples = fixtures.map((fixture, index) => {
    const { project, family } = pilot.results.find((row: { exampleId: string }) => row.exampleId === fixture.id);
    return { project, family, exampleId: fixture.id, patch: qualityPatchId(fixture),
      base: "a".repeat(40), head: String(index).repeat(40), reviewers: ["reader-1", "reader-2"] };
  });
  const control = { project: "third", family: "archive", patch: "f".repeat(64) };
  pilot.holdout = { calibration: [control], samples };
  const verified = compareQualityPilot(fixtures, pilot);
  expect(verified.holdout).toEqual({ registered: true, doubleReviewed: 2 });
  expect(verified.filtering.blockers).not.toContain("holdout");
  expect(JSON.stringify(verified)).not.toContain("reader-1");
  const first = samples[0]!;
  for (const row of [{ project: first.project.toUpperCase() }, { family: first.family }, { patch: first.patch }]) {
    pilot.holdout.calibration = [{ ...control, ...row }];
    expect(() => compareQualityPilot(fixtures, pilot)).toThrow();
  }
  pilot.holdout.calibration = [control];
  samples.forEach(sample => sample.reviewers.pop());
  expect(compareQualityPilot(fixtures, pilot).filtering.blockers).toContain("holdout");
  first.reviewers.push("READER-1");
  expect(() => compareQualityPilot(fixtures, pilot)).toThrow();
  first.reviewers.pop();
  first.head = samples[1]!.head;
  expect(() => compareQualityPilot(fixtures, pilot)).toThrow();
});

it("rejects a repeated patch even after renaming the sample, family and project", () => {
  const pilot = input();
  const original = fixtures.find(row => row.id === pilot.results[0].exampleId)!;
  const copy = { ...original, id: "copy", diff: original.diff.replace(/\r?\n/gu, "\r\n") };
  const result = structuredClone(pilot.results[0]);
  Object.assign(result, { exampleId: copy.id, project: "renamed", family: "new-id" });
  for (const arm of ["A", "B", "C"]) result[arm].fingerprint = qualityFingerprint(copy);
  pilot.results.push(result);
  expect(() => compareQualityPilot([...fixtures, copy], pilot)).toThrow();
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
