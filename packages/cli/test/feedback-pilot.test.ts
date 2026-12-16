import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { runCli } from "../src/app.js";

it("compares rule and model feedback on identical hidden cases without returning text or trial identities", async () => {
  const holdout = resolve("eval/feedback/holdout.json");
  const samples = JSON.parse(readFileSync(holdout, "utf8")) as { text: string; items?: [string, string, string][] }[];
  mkdirSync("build/tmp", { recursive: true });
  const cwd = mkdtempSync("build/tmp/feedback-pilot-");
  const call = async (...args: string[]) => {
    let out = "", err = "";
    const code = await runCli(["eval", ...args], { cwd, stdout: { write: value => { out += value; } },
      stderr: { write: value => { err += value; } } });
    expect(out + err).not.toMatch(/private-|误报|duplicate|reproduce|targetRef|assistant|feedback-pilot-/u);
    return { code, result: out ? JSON.parse(out) : undefined };
  };
  const manifest = ["--feedback-holdout", holdout];
  const fingerprints = (await call(...manifest)).result;
  expect(fingerprints).toHaveLength(12);
  const make = (identity: string, seconds: number, rules = false) => ({
    identity, rows: samples.map(({ text, items }, index) => {
      const query = !rules && !!items;
      return { fingerprint: fingerprints[index].fingerprint, decision: items?.map(([label]) => label) ?? [],
        reviewSeconds: items ? seconds : 0, requests: Number(query), costMicros: query ? 5 : 0,
        binding: items ? "correct" : "unbound", status: !items ? "skipped" : rules ? "manual" : "completed",
        response: !query ? null : JSON.stringify({ items: items.map(([label, reasonCode, quote]) => {
          const start = Buffer.byteLength(text.slice(0, text.indexOf(quote)));
          return { label, reasonCode, start, end: start + Buffer.byteLength(quote), targetRef: "t1" };
        }) }) };
    }),
  });
  const input = { blinded: true, budgetMicrosPer100: 600,
    rules: make("private-rules", 90, true), light: make("private-light", 60), strong: make("private-strong", 45) };
  const pilot = ["--feedback-pilot", "capture.json"];
  const run = async (value: unknown = input) => {
    writeFileSync(join(cwd, "capture.json"), JSON.stringify(value));
    return call(...manifest, ...pilot);
  };
  const report = (await run()).result;
  expect(report).toMatchObject({ samples: 12, eligible: 8, automaticRelease: false,
    rules: { requests: 0 }, light: { requests: 8, evidence: 9, exact: 8, costMicrosPer100: 500,
      savedMinutesPer100: 50, blockers: [], labels: { confirmed: { precision: 1, recall: 1 } } } });
  input.strong.rows.reverse();
  expect((await run()).result).toEqual(report);
  input.rules.rows[1]!.decision = [];
  input.light.rows[0]!.decision = [];
  expect((await run()).result.light).toMatchObject({ exact: 7, lost: 1, gained: 1, blockers: ["binding_or_decision"] });
  Object.assign(input.light.rows[0]!, { response: "{}", binding: "wrong", reviewSeconds: null });
  Object.assign(input.light.rows[1]!, { status: "timeout", response: null, costMicros: null });
  input.blinded = false;
  expect((await run()).result.light).toMatchObject({ invalid: 1, wrong: 1, interrupted: 1, savedMinutesPer100: null,
    costMicrosPer100: null, blockers: ["blind_review", "binding_or_decision", "incomplete", "budget", "review_time"] });
  input.light.rows.at(-1)!.requests = 1;
  expect((await run()).code).toBe(1);
  input.light.rows.at(-1)!.requests = 0;
  input.rules.rows[0]!.fingerprint = input.rules.rows[1]!.fingerprint;
  expect((await run()).code).toBe(1);
  expect((await call(...pilot)).code).toBe(1);
  expect((await call(...manifest, "--verify-candidates", "1")).code).toBe(1);
  expect((await call(...manifest, "--quality-manifest")).code).toBe(1);
});
