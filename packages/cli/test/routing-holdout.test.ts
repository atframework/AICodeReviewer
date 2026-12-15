import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { routingHoldoutFingerprint, type EvalExample } from "@aicr/eval";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/app.js";

describe("offline routing holdout calibration", () => {
  it("compares captured decisions and findings without loading models and rejects mismatched inputs", async () => {
    const scratch = resolve("build/tmp/routing-holdout-test");
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(join(scratch, "case-"));
    try {
      const fixtures = join(directory, "cases");
      await mkdir(fixtures);
      const example: EvalExample = {
        id: "counter", description: "the retry consumes a recorded update twice", changedFiles: ["counter.ts"],
        diff: "diff --git a/counter.ts b/counter.ts\n--- a/counter.ts\n+++ b/counter.ts\n@@ -1 +1 @@\n-return count + 1;\n+return count + 2;\n",
        routing: { workspace: "billing", requiredTier: "complex", replayable: true },
        expectedProblems: [{ file: "counter.ts", line: 1, severity: "high", category: "correctness", messagePattern: "twice" }],
      };
      const file = join(fixtures, "counter.json");
      await writeFile(file, JSON.stringify(example));
      const captures = join(directory, "captures.json");
      const review = { status: "completed", modelIdentity: "test:small", problems: [] };
      await writeFile(captures, JSON.stringify({ rubricVersion: "v1", results: [{
        exampleId: example.id, sourceFingerprint: routingHoldoutFingerprint(example), assigned: "simple", assessed: "complex",
        reviews: { simple: review, routed: review, complex: { ...review, modelIdentity: "test:large", problems: [
          { file: "counter.ts", line: 1, severity: "high", category: "correctness", message: "The counter is incremented twice." },
        ] } },
      }] }));
      const call = async (...extra: string[]) => {
        let stdout = "";
        let stderr = "";
        const code = await runCli(["eval", "--eval-dir", fixtures, "--routing-captures", captures, ...extra], {
          cwd: directory, stdout: { write: line => { stdout += line; } }, stderr: { write: line => { stderr += line; } },
        });
        return { code, stdout, stderr };
      };
      const validated = await call("--validate-only");
      expect(validated.code).toBe(0);
      expect(JSON.parse(validated.stdout)).toEqual({ ok: true, fixtureCount: 1, rubricVersion: "v1" });
      const report = await call();
      expect(report.code).toBe(0);
      expect(JSON.parse(report.stdout)).toMatchObject({ global: { assignments: { fn: 1 }, assessments: { tp: 1 }, qualityRecovery: 0 },
        byWorkspace: { billing: { qualityCases: 1 } } });
      expect(report.stdout).not.toContain("incremented twice");
      await writeFile(file, JSON.stringify({ ...example, diff: example.diff.replace("count + 2", "count + 3") }));
      const changed = await call();
      expect(changed.code).toBe(1);
      expect(changed.stderr).toContain("Calibration source identity mismatch");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
