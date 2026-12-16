import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { runCli } from "../src/app.js";

it("binds all pilot arms to actual Git trees, ignoring uncommitted work and rejecting stale archives", async () => {
  const tmp = resolve("build/tmp");
  mkdirSync(tmp, { recursive: true });
  const cwd = mkdtempSync(join(tmp, "quality-git-"));
  const repo = join(cwd, "private-repo");
  mkdirSync(repo);
  mkdirSync(join(cwd, "cases"));
  function git(...args: string[]) {
    return execFileSync("git", ["-C", repo, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", windowsHide: true });
  }
  git("init", "-q");
  const revision = (line: string) => {
    writeFileSync(join(repo, "app.txt"), line + "\n");
    git("add", "app.txt");
    git("commit", "-qm", line);
    return git("rev-parse", "HEAD").trim();
  };
  const base = revision("previous-state");
  const head = revision("current-state");
  const diff = git("diff", "--abbrev=7", base, head);
  writeFileSync(join(repo, "app.txt"), "uncommitted");
  const example = { id: "first", description: "git sample", changedFiles: ["app.txt"], diff, expectedProblems: [] };
  const sample = { exampleId: "first", project: "private", base, head };
  const source = { ...sample, repository: "private-repo" };
  const write = (path: string, data: unknown) => writeFileSync(join(cwd, path), JSON.stringify(data));
  write("cases/first.json", example);
  write("sources.json", [source]);
  async function call(...args: string[]) {
    let out = "";
    const exit = await runCli(["eval", "--eval-dir", "cases", ...args], { cwd,
      stdout: { write: value => { out += value; } }, stderr: { write: () => {} } });
    expect(out).not.toMatch(/previous-state|current-state|private-repo|reader-1/u);
    return { exit, result: out ? JSON.parse(out) : null };
  }
  const verify = ["--quality-sources", "sources.json"];
  const manifest = ["--quality-manifest", ...verify];
  const { fingerprint, patch, source: digest } = (await call(...manifest)).result[0];
  expect(digest).toMatch(/^[a-f0-9]{64}$/u);
  expect((await call("--quality-manifest")).result[0].fingerprint).not.toBe(fingerprint);
  const arm = (strategy: string) => ({ strategy, fingerprint, model: "mock", tools: "patch", status: "completed",
    findings: [], costMicros: 0, durationMs: 1, requests: 0, reviewSeconds: 5 });
  const held = { ...sample, patch, family: "demo", reviewers: ["reader-1"] };
  const pilot = { version: "example", model: "mock", tools: "patch", minimumChanges: 1, minimumHighRisk: 1,
    safety: "unknown", recovery: "unknown", budgetMicros: 1, maxP95Ms: 10, toleranceBps: 1,
    results: [{ exampleId: "first", project: "private", family: "demo", mechanisms: [], A: arm("A"), B: arm("B"), C: arm("C") }],
    holdout: { calibration: [], samples: [held] } };
  write("pilot.json", pilot);
  const args = ["--quality-pilot", "pilot.json"];
  expect((await call(...args, ...verify)).result).toMatchObject({ verifiedSources: 1, automaticRelease: false });
  expect((await call(...args)).exit).toBe(1);
  held.head = "a".repeat(40);
  write("pilot.json", pilot);
  expect((await call(...args, ...verify)).exit).toBe(1);
  expect((await call(...verify)).exit).toBe(1);
  for (const invalid of [{ head: "HEAD" }, { head: base }, { base: "a".repeat(40) }, { repository: "." }]) {
    write("sources.json", [{ ...source, ...invalid }]);
    expect((await call(...manifest)).exit).toBe(1);
  }
  write("sources.json", [source]);
  write("cases/first.json", { ...example, diff: diff.trimEnd() + " \n" });
  expect((await call(...manifest)).exit).toBe(1);
  const second = { ...example, id: "second" };
  write("cases/second.json", second);
  write("sources.json", [source, { ...source, exampleId: second.id, project: "other" }]);
  write("cases/first.json", example);
  expect((await call(...manifest)).exit).toBe(1);
  write("sources.json", [source, { ...source, exampleId: second.id }]);
  expect((await call(...manifest)).exit).toBe(0);
  write("cases/first.json", { ...example, diff: diff.replace("current-state", "other-state") });
  expect((await call(...manifest)).exit).toBe(1);
});
