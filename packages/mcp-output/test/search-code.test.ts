import { spawn, type SpawnOptions } from "node:child_process";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import {
  createAicrOutputToolRegistry,
  executeTgrepSearch,
  parseSearchCodeInput,
  searchCodeHandlerFromEnv,
  type SearchCodeOptions,
  type TgrepQueryObservation,
} from "../src/index.js";

describe("aicr.search_code input validation", () => {
  it("accepts a minimal pattern", () => {
    expect(parseSearchCodeInput({ pattern: "fn main" })).toEqual({
      pattern: "fn main",
    });
  });

  it("accepts all optional fields", () => {
    expect(
      parseSearchCodeInput({
        pattern: "TODO",
        path_glob: "*.rs",
        case_insensitive: true,
        literal: true,
        max_results: 10,
      }),
    ).toEqual({
      pattern: "TODO",
      path_glob: "*.rs",
      case_insensitive: true,
      literal: true,
      max_results: 10,
    });
  });

  it.each([{ intent: "shell" }, { offset: -1 }, { offset: 1.5 }, { offset: 1001 }, { compact: 1 }, { retry_case: true }])(
    "rejects invalid search controls %j", controls => {
      expect(() => parseSearchCodeInput({ pattern: "a", ...controls })).toThrow();
    });

  it("rejects missing or oversized patterns", () => {
    expect(() => parseSearchCodeInput({})).toThrow(/pattern/u);
    expect(() => parseSearchCodeInput({ pattern: " " })).toThrow(/pattern/u);
    expect(() => parseSearchCodeInput({ pattern: "x".repeat(501) })).toThrow(
      /500/u,
    );
  });

  it("rejects out-of-range max_results", () => {
    expect(() =>
      parseSearchCodeInput({ pattern: "x", max_results: 0 }),
    ).toThrow(/max_results/u);
    expect(() =>
      parseSearchCodeInput({ pattern: "x", max_results: 201 }),
    ).toThrow(/max_results/u);
    expect(() =>
      parseSearchCodeInput({ pattern: "x", max_results: 1.5 }),
    ).toThrow(/max_results/u);
  });
});

describe("aicr.search_code registry entry", () => {
  it("returns a degraded message when no handler is configured", async () => {
    const tools = createAicrOutputToolRegistry();
    const tool = tools.find((entry) => entry.name === "aicr.search_code")!;
    const result = (await tool.call({ pattern: "fn main" })) as {
      content: string;
    };
    expect(result.content).toContain("not configured");
  });

  it("delegates to the configured handler", async () => {
    const tools = createAicrOutputToolRegistry(
      undefined,
      undefined,
      undefined,
      undefined,
      async (input) => `matches for ${input.pattern}`,
    );
    const tool = tools.find((entry) => entry.name === "aicr.search_code")!;
    const result = (await tool.call({ pattern: "fn main" })) as {
      content: string;
    };
    expect(result.content).toBe("matches for fn main");
  });
});

describe("searchCodeHandlerFromEnv", () => {
  it("is undefined without both paths", () => {
    expect(searchCodeHandlerFromEnv({})).toBeUndefined();
    expect(
      searchCodeHandlerFromEnv({ AICR_TGREP_INDEX_DIR: "/idx" }),
    ).toBeUndefined();
  });
});

describe("executeTgrepSearch", () => {
  it.each([
    ["regex parse error", "regex", "Item", 2],
    ["regex parse error", "regex", "Item(", 1],
    ["error parsing glob", "glob", "Item", 1],
    ["permission denied", "io", "Item", 1],
    ["unexpected", "process", "Item", 1],
  ] as const)("classifies %s without retaining the pattern or stderr (%s, %s)", async (message, reason, pattern, calls) => {
    const observe = vi.fn();
    const attempts: string[][] = [];
    const result = await executeTgrepSearch({ pattern, intent: "definition", path_glob: "*.ts" }, {
      indexDir: "fixture-index", sourceDir: process.cwd(), observe,
      spawnProcess: ((_: string, args: string[], options: SpawnOptions) => {
        attempts.push(args);
        return spawn(process.execPath, ["-e", args.includes("--fixed-strings") ? 'console.log("app.ts:1:Item")' :
          'process.stderr.write("' + message + ' private-source");process.exitCode=2'], options);
      }) as typeof spawn,
    });
    expect(attempts).toHaveLength(calls);
    expect(attempts.every(args => args.includes("*.ts"))).toBe(true);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ outcome: calls === 2 ? "matched" : "error",
      diagnostic: { intent: "definition", first: "error", reason, exit: 2, ...(calls === 2 ? { fallbackExit: 0 } : {}) } }));
    expect(JSON.stringify(observe.mock.calls)).not.toContain("Item");
    expect(result + JSON.stringify(observe.mock.calls)).not.toContain("private-source");
  });
  function runSearch(script: string, maxResults = 50, timeoutMs?: number,
    observation: Pick<SearchCodeOptions, "observe" | "signal" | "samplePlan"> = {}) {
    return executeTgrepSearch(
      {
        pattern: "--flag.*",
        literal: true,
        path_glob: "*.ts",
        max_results: maxResults,
      },
      {
        indexDir: "fixture-index",
        sourceDir: process.cwd(),
        ...observation,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        spawnProcess: ((
          _command: string,
          args: string[],
          options: SpawnOptions,
        ) => {
          expect(args.slice(-3)).toEqual(["--", "--flag.*", "."]);
          expect(args).toContain("--fixed-strings");
          expect(args).toContain("--line-number");
          expect(args).toContain("*.ts");
          expect(args.includes("--stats")).toBe(observation.samplePlan === true);
          return spawn(process.execPath, ["-e", script], options);
        }) as typeof spawn,
      },
    );
  }

  it.skipIf(!process.env.AICR_TGREP_TEST_EXECUTABLE)("keeps real pages, fallbacks and evidence inside the indexed scope", async () => {
    const exe = process.env.AICR_TGREP_TEST_EXECUTABLE!;
    const root = resolve("build/tmp/search-evidence");
    await mkdir(root, { recursive: true });
    const temp = await mkdtemp(join(root, "fixture-"));
    const sourceDir = join(temp, "src");
    const indexDir = join(temp, "index");
    const receipts: TgrepQueryObservation[] = [];
    const search = (query: unknown) => executeTgrepSearch(parseSearchCodeInput(query), {
      sourceDir, indexDir, changedPaths: new Set(["b.go"]), observe: event => receipts.push(event),
      spawnProcess: ((_: string, args: string[], options: SpawnOptions) => spawn(exe, args, options)) as typeof spawn,
    });
    try {
      await mkdir(sourceDir);
      for (const [file, content] of Object.entries({
        "a.ts": "function LoadData() {\n  LoadData();\n  LoadData();\n}\n// UniqueHint\n",
        "b.go": "func (db *Db) LoadData() {}\n",
        "c.cpp": "int Db::LoadData() {\n return 0;\n}\n",
        "d.rs": "fn load_data() {}\n",
        "e.py": "def LoadData():\n    pass\n",
        "settings.yaml": "load-data: yes\nuniquehint: no\n",
      })) await writeFile(join(sourceDir, file), content);
      await promisify(execFile)(exe, ["index", "--no-ignore", "--hidden", "--index-path", indexDir, sourceDir]);
      const definitions = await search({ pattern: "LoadData", intent: "definition" });
      expect(definitions.split("\n")[0]).toContain("b.go:1:");
      for (const file of ["a.ts", "c.cpp", "e.py"]) expect(definitions).toContain(file + ":1:");
      expect(definitions).not.toContain("a.ts:2:");
      const page = { pattern: "LoadData", intent: "call", compact: true, path_glob: "*.ts", max_results: 2 };
      expect(await search(page)).toMatch(/a\.ts:2:.*\n:1:.*\n.*offset=2/u);
      expect(await search({ ...page, offset: 2 })).toMatch(/a\.ts:3:/u);
      expect(await search({ ...page, offset: 3 })).toBe("(no more matches)");
      expect(await search({ pattern: "LoadData", intent: "similar" })).toContain("d.rs:1:");
      expect(await search({ pattern: "uniquehint", intent: "config" })).toContain("settings.yaml:2:");
      const relaxed = await search({ pattern: "uniquehint", path_glob: "*.ts", retry_case: true, literal: true });
      expect(relaxed).toContain("case-insensitive literal retry");
      expect(relaxed).toContain("a.ts:5:");
      expect(relaxed).not.toContain(".yaml");
      expect(receipts.at(-1)).toMatchObject({ outcome: "matched", delivery: { retry: "case", bytes: Buffer.byteLength(relaxed) } });
      expect(await search({ pattern: "UniqueHint", intent: "definition" })).toContain("literal fallback");
      expect(receipts.at(-1)?.delivery?.retry).toBe("literal");
      expect(JSON.stringify(receipts)).not.toMatch(/UniqueHint|a\.ts|[\\/]src/iu);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("limits matches across files and returns partial results with a marker", async () => {
    const result = await runSearch(
      'process.stdout.write("./a.ts:1:first\\n./b.ts:1:second\\n./c.ts:1:third\\n")',
      2,
    );
    expect(result).toContain("./a.ts:1:first\n./b.ts:1:second");
    expect(result).not.toContain("third");
    expect(result).toContain("truncated");
  });

  it("preserves exactly the requested number of matches without a truncation marker", async () => {
    const result = await runSearch(
      'process.stdout.write("./a.ts:1:first\\n")',
      1,
    );
    expect(result).toBe("./a.ts:1:first");
  });

  it("caps bytes while preserving valid UTF-8", async () => {
    const result = await runSearch(
      'process.stdout.write("./a.ts:1:" + "查".repeat(70_000))',
    );
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(64 * 1024);
    expect(result).toContain("truncated");
    expect(result).not.toContain("�");
  });

  it("distinguishes an empty result, a child error, and a deadline", async () => {
    expect(await runSearch("process.exit(1)")).toBe("(no matches)");
    expect(await runSearch("process.exit(2)")).toContain("failed (exit 2)");
    expect(await runSearch("setInterval(() => {}, 1000)", 50, 10)).toContain(
      "timed out",
    );
  });

  it("records one sampled indexed query even with zero matches", async () => {
    const observe = vi.fn<(event: TgrepQueryObservation) => void>();
    const script = 'process.stderr.write("Query plan: AND(2 trigrams) (candidates: 0/3; raw candidates: 0/3)\\n");process.exitCode = 1';
    const sampled = await runSearch(script, 50, undefined, { samplePlan: true, observe });
    expect(sampled).toBe(await runSearch(script));
    expect(observe).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith({ diagnostic: { intent: "literal", first: "empty", exit: 1 }, outcome: "empty", truncated: false, delivery: { bytes: 12, tokens: 3 }, queryId: expect.any(String), durationMs: expect.any(Number),
      plan: { kind: "indexed", candidates: 0, rawCandidates: 0, total: 3, noNarrowing: false }, indexCheck: "valid" });
  });

  it.each([
    ["Query plan: MatchAll (full scan) (candidates: 4/4; raw candidates: 4/4)",
      { kind: "scan", candidates: 4, rawCandidates: 4, total: 4, noNarrowing: false }],
    ["Query plan: OR(MatchAll, token) (candidates: 2/5; raw candidates: 2/5)",
      { kind: "mixed", candidates: 2, rawCandidates: 2, total: 5, noNarrowing: false }],
    ["Query plan: AND(2 trigrams) (candidates: 3/3; raw candidates: 3/3) (no index narrowing)",
      { kind: "indexed", candidates: 3, rawCandidates: 3, total: 3, noNarrowing: true }],
    ["Query plan: AND(2 trigrams) (candidates: 2/3; raw candidates: 1/3)", { kind: "unknown" }],
    ["Query plan: AND(2 trigrams) (candidates: 1/3; raw candidates: 1/4)", { kind: "unknown" }],
  ])("validates sampled query diagnostics: %s", async (diagnostic, plan) => {
    const observe = vi.fn<(event: TgrepQueryObservation) => void>();
    const script = `process.stderr.write(${JSON.stringify(`${diagnostic}\n`)});process.stdout.write("a:1:x\\n")`;
    await runSearch(script, 50, undefined, { samplePlan: true, observe });
    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "matched", truncated: false, plan }));
  });

  it("marks query plans unknown when bounded stderr overflows", async () => {
    const observe = vi.fn<(event: TgrepQueryObservation) => void>();
    const diagnostic = "Query plan: AND(2 trigrams) (candidates: 1/3; raw candidates: 1/3)\n";
    const script = `process.stderr.write(${JSON.stringify(diagnostic)} + "x".repeat(9000));process.stdout.write("a:1:x\\n")`;
    await runSearch(script, 50, undefined, { samplePlan: true, observe });
    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: "error", plan: { kind: "unknown" }, indexCheck: "incomplete",
    }));
  });

  it("withholds structural fallback results with plan sampling disabled", async () => {
    const observe = vi.fn<(event: TgrepQueryObservation) => void>();
    const result = await runSearch(String.raw`process.stderr.write("warning: no index at /private - scanning every file (slow on large trees)\n");process.stdout.write("a:1:untrusted\n")`,
      50, undefined, { observe });
    expect(result).toContain("could not be verified");
    expect(result).not.toContain("untrusted");
    expect(result).not.toContain("/private");
    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "error", indexCheck: "invalid" }));
  });

  it("keeps truncated diagnostics unknown and emits cancellation and timeout once", async () => {
    const observe = vi.fn<(event: TgrepQueryObservation) => void>();
    const opts = { samplePlan: true, observe };
    const script = 'process.stderr.write("Query plan: MatchAll (full scan) (candidates: 2/2; raw candidates: 2/2)\\n");process.stdout.write("a:1:x\\nb:1:x\\n")';
    expect(await runSearch(script, 1, undefined, opts)).toContain("truncated");
    expect(await runSearch("", 1, undefined, { ...opts, signal: AbortSignal.abort() })).toContain("cancelled");
    expect(await runSearch("setTimeout(() => {}, 5000)", 1, 10, opts)).toContain("timed out");
    const observations = observe.mock.calls.map(([event]) => event);
    expect(observations.map(({ outcome, truncated, plan }) => ({ outcome, truncated, plan }))).toEqual([
      { outcome: "matched", truncated: true, plan: { kind: "unknown" } },
      { outcome: "cancelled", truncated: false, plan: { kind: "unknown" } },
      { outcome: "timeout", truncated: false, plan: { kind: "unknown" } },
    ]);
    expect(new Set(observations.map(event => event.queryId)).size).toBe(3);
  });

  it("degrades gracefully when the binary is missing", async () => {
    const result = await executeTgrepSearch(
      { pattern: "x" },
      {
        indexDir: "/nonexistent",
        sourceDir: "/nonexistent",
        spawnProcess: (() => {
          throw new Error("ENOENT");
        }) as never,
      },
    );
    expect(result).toContain("unavailable");
  });
});
