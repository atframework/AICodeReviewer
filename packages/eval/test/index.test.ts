import { describe, expect, it } from "vitest";

import { compareRoutingHoldout, evalPackageName, problemMatchesExpected, routingHoldoutFingerprint, runEval,
  validateEvalExample, type EvalExample, type EvalReviewOutput } from "../src/index.js";

describe("@aicr/eval", () => {
  it("exports the package name", () => {
    expect(evalPackageName).toBe("@aicr/eval");
  });

  it("validates eval fixture contracts", () => {
    const result = validateEvalExample({
      id: "fixture-1",
      description: "Detect a sample issue",
      changedFiles: ["src/app.ts"],
      diff: "diff --git a/src/app.ts b/src/app.ts",
      expectedProblems: [
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
          messagePattern: "sample",
        },
      ],
      tags: ["baseline"],
    });

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("reports eval fixture contract issues with source paths", () => {
    const result = validateEvalExample(
      {
        id: "fixture-2",
        changedFiles: [],
        diff: "",
        expectedProblems: [{ file: "", line: 0, severity: "urgent", category: "" }],
      },
      { sourceName: "bad.json" },
    );

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        { path: "bad.json:$.description", message: "must be a non-empty string" },
        { path: "bad.json:$.changedFiles", message: "must include at least one entry" },
        { path: "bad.json:$.diff", message: "must be a non-empty string" },
        { path: "bad.json:$.expectedProblems[0].line", message: "must be a positive integer" },
        {
          path: "bad.json:$.expectedProblems[0].severity",
          message: "must be one of info, low, medium, high, critical",
        },
      ]),
    );
  });

  it("runs an eval with all expected problems found", async () => {
    const example: EvalExample = {
      id: "test-1",
      description: "Sample review",
      changedFiles: ["src/app.ts"],
      diff: "diff content",
      expectedProblems: [
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
        },
      ],
    };

    const reviewFn = async (): Promise<EvalReviewOutput> => ({
      problems: [
        { file: "src/app.ts", line: 2, severity: "high", category: "correctness", message: "Issue" },
      ],
    });

    const result = await runEval({ examples: [example], reviewFn });
    expect(result.total).toBe(1);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.results[0]!.passed).toBe(true);
    expect(result.results[0]!.foundProblems).toBe(1);
  });

  it("flags missing and unexpected problems", async () => {
    const example: EvalExample = {
      id: "test-2",
      description: "Missing and extra",
      changedFiles: ["src/app.ts"],
      diff: "diff content",
      expectedProblems: [
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
        },
      ],
    };

    const reviewFn = async (): Promise<EvalReviewOutput> => ({
      problems: [
        { file: "src/app.ts", line: 3, severity: "low", category: "style", message: "Unexpected" },
      ],
    });

    const result = await runEval({ examples: [example], reviewFn });
    expect(result.passed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.results[0]!.missingProblems.length).toBe(1);
    expect(result.results[0]!.unexpectedProblems.length).toBe(1);
  });

  it("handles empty expected problems", async () => {
    const example: EvalExample = {
      id: "test-3",
      description: "No problems expected",
      changedFiles: ["src/app.ts"],
      diff: "diff content",
    };

    const reviewFn = async (): Promise<EvalReviewOutput> => ({
      problems: [],
    });

    const result = await runEval({ examples: [example], reviewFn });
    expect(result.passed).toBe(1);
    expect(result.results[0]!.foundProblems).toBe(0);
  });

  it("matches problems by message pattern when provided", async () => {
    const example: EvalExample = {
      id: "test-4",
      description: "Pattern matching",
      changedFiles: ["src/app.ts"],
      diff: "diff content",
      expectedProblems: [
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
          messagePattern: /await/,
        },
      ],
    };

    const reviewFn = async (): Promise<EvalReviewOutput> => ({
      problems: [
        { file: "src/app.ts", line: 2, severity: "high", category: "correctness", message: "Missing await" },
      ],
    });

    const result = await runEval({ examples: [example], reviewFn });
    expect(result.passed).toBe(1);
  });

  it("fails when message pattern does not match", async () => {
    const example: EvalExample = {
      id: "test-5",
      description: "Pattern mismatch",
      changedFiles: ["src/app.ts"],
      diff: "diff content",
      expectedProblems: [
        {
          file: "src/app.ts",
          line: 2,
          severity: "high",
          category: "correctness",
          messagePattern: "await",
        },
      ],
    };

    const reviewFn = async (): Promise<EvalReviewOutput> => ({
      problems: [
        { file: "src/app.ts", line: 2, severity: "high", category: "correctness", message: "Wrong message" },
      ],
    });

    const result = await runEval({ examples: [example], reviewFn });
    expect(result.passed).toBe(0);
    expect(result.results[0]!.missingProblems.length).toBe(1);
  });

  it("matches reported lines within the recorded range and uses each finding once", () => {
    const first = { file: "src/app.ts", line: 2, lineEnd: 4, severity: "high", category: "correctness" } as const;
    const second = { ...first, line: 3, lineEnd: 3, messagePattern: "missing" };
    const minor = { ...first, line: 10, lineEnd: 10, severity: "low" } as const;
    const example: EvalExample = { id: "ranges", description: "Overlapping reference ranges", changedFiles: [first.file],
      diff: "diff", expectedProblems: [minor, first, second] };
    expect(validateEvalExample(example).valid).toBe(true);
    expect(validateEvalExample({ ...example, expectedProblems: [{ ...first, lineEnd: 1 }] }).valid).toBe(false);
    const report = { ...first, line: 3, message: "missing check" };
    expect(problemMatchesExpected({ ...report, line: 5 }, first)).toBe(false);
    const sourceFingerprint = routingHoldoutFingerprint(example);
    const compare = (problems: EvalReviewOutput["problems"]) => compareRoutingHoldout({ rubricVersion: "ranges",
      fixtures: [{ example, sourceFingerprint, workspace: "example", requiredTier: "complex", replayable: true }],
      results: [{ exampleId: example.id, sourceFingerprint, reviews: { routed: { modelIdentity: "model",
        status: "completed", problems } } }], matchesProblem: problemMatchesExpected }).cases[0]?.reviews[2];
    expect(compare([report])).toMatchObject({ matchedCritical: 1, unexpected: 0 });
    const other = { ...report, line: 4, message: "different issue" };
    expect(compare([report, other])).toMatchObject({ matchedCritical: 2, unexpected: 0 });
    const minorReport = { ...minor, message: "minor issue" };
    expect(compare([report, other, report, minorReport, minorReport])).toMatchObject({ matchedCritical: 2, unexpected: 2 });
  });

  it("counts each report once in ordinary evaluation and distinguishes skip from empty", async () => {
    const first = { file: "x", line: 1, lineEnd: 3, severity: "high", category: "correctness" } as const;
    const report = { ...first, line: 2, message: "missing guard" };
    const base = { description: "check", changedFiles: ["x"], diff: "diff" };
    const summary = await runEval({ examples: [
      { ...base, id: "overlap", expectedProblems: [first, { ...first, line: 2, messagePattern: "guard" }] },
      { ...base, id: "duplicate", expectedProblems: [first] },
      { ...base, id: "empty", expectedSkip: true },
      { ...base, id: "skip", expectedSkip: false },
      { ...base, id: "expected", expectedSkip: true },
    ], reviewFn: async ({ id }) => {
      if (id === "overlap") return { problems: [report] };
      if (id === "duplicate") return { problems: [report, { ...report, message: "same guard" }] };
      return id === "empty" ? { problems: [] } : { problems: [], skipReason: "lgtm" };
    } });
    expect(summary.passed).toBe(1);
    expect(summary.results[0]!.missingProblems).toHaveLength(1);
    expect(summary.results[1]!.unexpectedProblems).toHaveLength(1);
    expect(summary.results.slice(2).map(entry => entry.passed)).toEqual([false, false, true]);
    expect(summary.quality).toEqual({ matched: 2, expected: 3, recall: 2 / 3, highOrCriticalMatched: 2,
      highOrCriticalExpected: 3, highOrCriticalRecall: 2 / 3, unexpected: 1, skipMismatches: 2 });
    const clean = await runEval({ examples: [{ ...base, id: "clean" }], reviewFn: async () => ({ problems: [] }) });
    expect(clean.quality).toMatchObject({ recall: null, highOrCriticalRecall: null });
  });
});
