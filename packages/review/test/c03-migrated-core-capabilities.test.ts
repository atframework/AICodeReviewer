import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadBundledModelCatalog, resolveCatalogEntry } from "@aicr/plugin-model-providers";
import type { AttemptId, Call, GenerationId, InstanceId, PermissionHandle, WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import { compileP4StreamView, intersectP4Pattern, p4ChangeViewRow, p4SpecLines } from "@aicr/plugin-vcs-p4";
import { scrubDiff, scrubPromptMessages, scrubText } from "@aicr/runtime";

import {
  AUTO_COMMIT_BATCH_LIMITS,
  compileExclusionRules,
  compileWeeklySchedule,
  compressDiff,
  computeMemberId,
  computeSourceKey,
  computeStreamId,
  cutAutoCommitBatches,
  decideExclusion,
  estimatePromptTokenCount,
  filterFilesByPatterns,
  filterFilesByWatchPath,
  isAllowedInstant,
  localMinuteToUtcCandidates,
  materializeContextRepositories,
  MAX_DIFF_SUMMARY_REQUESTS,
  nextAllowedInstant,
  normalizeChangedPath,
  reconcileManagedFindings,
  resolvePullRequestSchedule,
  resolvePullRequestTargetBranches,
  scoreAndSelectHunks,
  validatePublicationTargetScope,
} from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/c03-migrated-core");

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: "call-c03",
    logicalCallId: "log-c03",
    operationId: "op-c03",
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-c03" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-c03" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("C03 — Migrated Core Capabilities & Regression Assertions", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("scrubs all secret classes (AWS, GitHub, GitLab, Slack, Telegram, DB URI, JWT, Bearer, high-entropy, KV) without corrupting safe prose", () => {
    const sample = [
      "aws = AKIAIOSFODNN7EXAMPLE",
      "gh = ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
      "gl = glpat-abcdefghijklmnopqrstuvwxyz123456",
      "db = postgres://admin:s3cr3t@db.internal:5432/aicr",
      "tg = https://api.telegram.org/bot123456:ABCDEF-token/sendMessage",
      "auth = Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
      'const password = "super_long_secret_password_value_99";',
      "safe = hello world normal identifier count = 42",
    ].join("\n");

    const res = scrubText(sample);
    expect(res.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(res.text).not.toContain("ghp_1234567890");
    expect(res.text).not.toContain("glpat-abcdef");
    expect(res.text).not.toContain("s3cr3t@db.internal");
    expect(res.text).not.toContain("bot123456:ABCDEF");
    expect(res.text).not.toContain("super_long_secret_password_value_99");
    expect(res.text).toContain("safe = hello world normal identifier count = 42");
    expect(res.matches.length).toBeGreaterThanOrEqual(6);

    const diffRes = scrubDiff("+ const apiKey = 'very_secret_key_value_for_testing_1234';");
    expect(diffRes.text).toContain("<REDACTED:");

    const msgRes = scrubPromptMessages([{ role: "user", content: "token: xapp-1-A123-456-xyz" }]);
    expect(msgRes.messages[0]?.content).toContain("<REDACTED:SLACK_TOKEN>");
  });

  it("evaluates IANA weekly schedules across DST spring-forward gap, fall-back repeated hour, and overnight spill", () => {
    // Overnight window: Fri 23:00 -> Sat 07:00 America/New_York
    const overnight = compileWeeklySchedule({
      timezone: "America/New_York",
      rules: [{ days: ["fri"], windows: [{ start: "23:00", end: "07:00" }] }],
    });
    // Saturday 2026-01-10 03:00 EST = 08:00 UTC -> covered by Fri overnight spill
    expect(isAllowedInstant(overnight, Date.UTC(2026, 0, 10, 8, 0))).toBe(true);
    // Saturday 2026-01-10 07:00 EST = 12:00 UTC -> half-open exclusive end!
    expect(isAllowedInstant(overnight, Date.UTC(2026, 0, 10, 12, 0))).toBe(false);

    // DST spring-forward gap in America/New_York: 2026-03-08 02:00 jumps to 03:00
    const gapOnly = compileWeeklySchedule({
      timezone: "America/New_York",
      rules: [{ days: ["sun"], windows: [{ start: "02:15", end: "02:45" }] }],
    });
    // On 2026-03-08, 02:15–02:45 does not exist -> must advance to next Sunday 2026-03-15 02:15 EDT (06:15 UTC)
    const nextAfterGap = nextAllowedInstant(gapOnly, Date.UTC(2026, 2, 8, 6, 0));
    expect(nextAfterGap).toBe(Date.UTC(2026, 2, 15, 6, 15));

    // Fall-back repeated hour: 2026-11-01 01:30 America/New_York occurs TWICE (EDT UTC-4 and EST UTC-5)
    const fallBack = localMinuteToUtcCandidates("America/New_York", {
      year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0,
    });
    expect(fallBack).toHaveLength(2);
    expect(fallBack[1]! - fallBack[0]!).toBe(3_600_000);

    // Unrestricted empty rules
    const unrestricted = compileWeeklySchedule({ timezone: "UTC", rules: [] });
    expect(unrestricted.unrestricted).toBe(true);
    expect(isAllowedInstant(unrestricted, Date.UTC(2026, 5, 1, 12, 0))).toBe(true);
  });

  it("enforces RE2 three-state auto-commit exclusion, 4096 batch cap, merge/rewrite/config boundaries & PR layered overrides", () => {
    // Reject catastrophic/unsupported lookaround in RE2
    expect(() =>
      compileExclusionRules([{ id: "bad", vcs: "git", match: { author_email: { regex: "(?=bot)@ci" } } }]),
    ).toThrow();

    const policy = compileExclusionRules([
      { id: "ci-bot", vcs: "git", match: { author_email: { glob: "*[bot]@users.noreply.github.com", ignore_case: true } } },
    ]);
    expect(
      decideExclusion(policy, "git", { author_email: { status: "known", value: "dependabot[bot]@users.noreply.github.com" } }),
    ).toEqual({ kind: "excluded", ruleId: "ci-bot" });
    expect(
      decideExclusion(policy, "git", { author_email: { status: "unavailable" } }),
    ).toEqual({ kind: "unknown" });
    expect(
      decideExclusion(policy, "git", { author_email: { status: "known", value: "alice@company.com" } }),
    ).toEqual({ kind: "allowed" });

    // Structured identity keys never collide on separators
    const s1 = computeStreamId({ workspaceId: "a:b", triggerName: "c", vcs: "git", sourceNamespace: "ns", scopeRef: "refs/heads/main", historyGeneration: 1 });
    const s2 = computeStreamId({ workspaceId: "a", triggerName: "b:c", vcs: "git", sourceNamespace: "ns", scopeRef: "refs/heads/main", historyGeneration: 1 });
    expect(s1).not.toBe(s2);
    expect(computeMemberId(s1, "abc")).not.toBe(computeMemberId(s2, "abc"));
    const srcA = computeSourceKey("ns", { vcs: "git", authorName: "Alice", authorEmail: "a@x.com" });
    const srcB = computeSourceKey("ns", { vcs: "git", authorName: "Bob", authorEmail: "b@x.com" });
    expect(AUTO_COMMIT_BATCH_LIMITS.maxMembersPerBatch).toBe(4096);

    // Cut batches: merge commit isolated, config snapshot boundary splits run, unknown status blocks, future tail waits without sliding debounce
    const cut = cutAutoCommitBatches(
      [
        { memberId: "m1", revision: "r1", orderKey: "0001", parents: ["r0"], sourceKey: srcA, sourceStatus: "known", eligibleAt: 1000, configSnapshotId: "snap-1" },
        { memberId: "m2", revision: "r2", orderKey: "0002", parents: ["r1"], sourceKey: srcA, sourceStatus: "known", eligibleAt: 1000, configSnapshotId: "snap-1" },
        { memberId: "m3", revision: "r3", orderKey: "0003", parents: ["r2", "r_branch"], sourceKey: srcA, sourceStatus: "known", eligibleAt: 1000, configSnapshotId: "snap-1" },
        { memberId: "m4", revision: "r4", orderKey: "0004", parents: ["r3"], sourceKey: srcA, sourceStatus: "known", eligibleAt: 1000, configSnapshotId: "snap-2" },
        { memberId: "m5", revision: "r5", orderKey: "0005", parents: ["r4"], sourceKey: srcB, sourceStatus: "unavailable", eligibleAt: 1000, configSnapshotId: "snap-2" },
        { memberId: "m6", revision: "r6", orderKey: "0006", parents: ["r5"], sourceKey: srcA, sourceStatus: "known", eligibleAt: 5000, configSnapshotId: "snap-2" },
      ],
      2000,
    );
    expect(cut.ready.map((r) => ({ ids: r.memberIds, reason: r.reason }))).toEqual([
      { ids: ["m1", "m2"], reason: "same_source_run" },
      { ids: ["m3"], reason: "merge_commit" },
      { ids: ["m4"], reason: "same_source_run" },
    ]);
    expect(cut.blocked).toEqual(["m5"]);
    expect(cut.waiting).toEqual([{ memberIds: ["m6"], eligibleAt: 5000 }]);

    // PR layered target branch policy: empty [] clears inherited allowlist!
    expect(
      resolvePullRequestTargetBranches(
        { include_target_branches: ["main", "release/*"] },
        undefined,
        undefined,
      ),
    ).toEqual(["main", "release/*"]);
    expect(
      resolvePullRequestTargetBranches(
        { include_target_branches: ["main"] },
        { include_target_branches: [] },
        undefined,
      ),
    ).toBeUndefined();
    const prSched = resolvePullRequestSchedule(
      { schedule: { timezone: "UTC", rules: [{ days: ["mon"], windows: [{ start: "09:00", end: "18:00" }] }] } },
      undefined,
      undefined,
    );
    expect(prSched?.timezone).toBe("UTC");
  });

  it("prioritizes security hunks in diff compression, enforces MAX_DIFF_SUMMARY_REQUESTS=16, filters paths safely, and materializes multi-source context repos", async () => {
    expect(estimatePromptTokenCount("中文代码审查")).toBeGreaterThan(estimatePromptTokenCount("abcd"));

    const diff = {
      files: [
        {
          newPath: "README.md",
          status: "modified" as const,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: "add" as const, content: "// harmless comment" }] }],
        },
        {
          newPath: "migrations/001.sql",
          status: "modified" as const,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [{ kind: "add" as const, content: "GRANT ALL ON auth_secret_token TO public;" }] }],
        },
      ],
    };
    const top = scoreAndSelectHunks(diff, 1);
    expect(top[0]?.fileIndex).toBe(1);

    // Trigger compression and verify bounded summary calls (<= 16 even with 20 files)
    let summaryCalls = 0;
    const provider: ModelProvider = {
      async capabilities() { return { streaming: false, tools: false, structuredOutput: true, vision: false, cache: { supportsPromptCache: false, supportsCacheWrite: false } }; },
      async validate() { return []; },
      async complete() {
        summaryCalls += 1;
        return { requestId: `r-${summaryCalls}`, content: '{"impact":"high","desc":"SQL change","dangers":["privilege escalation"],"highRisk":true}', toolCalls: [], finishReason: "stop" };
      },
      async *stream() {},
      async classifyError() { return { code: "internal_error", messageKey: "e", retryClass: "permanent" }; },
      async normalizeUsage() { return {}; },
    };
    const manyFiles = Array.from({ length: 20 }, (_, i) => ({
      newPath: `src/file-${i}.ts`,
      status: "modified" as const,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [{ kind: "add" as const, content: `const token_${i} = validate(input);` }] }],
    }));
    const comp = await compressDiff({
      diff: { files: manyFiles },
      promptText: "x".repeat(40_000),
      model: { providerKind: "openai_compatible", modelId: "gpt-4o-mini", contextWindow: 4000 },
      config: { triggerTokens: 1000, keepHunksTopK: 5, contextLines: 2 },
      summarizeModelRef: "gpt-4o-mini",
      summarizeProvider: provider,
      call: makeCall(),
    });
    expect(comp.compressed).toBe(true);
    expect(summaryCalls).toBe(MAX_DIFF_SUMMARY_REQUESTS);
    expect(comp.compressedTokenEstimate).toBeLessThanOrEqual(1000);

    // Path filters & traversal rejection
    expect(filterFilesByWatchPath(["src/a.ts", "docs/b.md", "src2/c.ts"], ["src"])).toEqual(["src/a.ts"]);
    expect(filterFilesByPatterns(["src/a.ts", "src/a.test.ts", "lib/b.js"], ["**/*.ts"], ["*.test.ts"])).toEqual(["src/a.ts"]);
    expect(() => normalizeChangedPath(tmpDir, "../outside.ts")).toThrow(RangeError);

    // Multi-source context repositories: stale alias sweep, P4 traversal guard, secret-scrubbed failure
    const ctxRoot = join(tmpDir, "ctx");
    mkdirSync(join(ctxRoot, "stale-old"), { recursive: true });
    const matRes = await materializeContextRepositories({
      contextReposRoot: ctxRoot,
      repos: [
        { alias: "git-ref", kind: "git", url: "https://github.com/org/ref.git", token: "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD" },
        { alias: "p4-ref", kind: "p4", depot_path: "//depot/shared/...", revision: 42 },
      ],
      run: async (cmd, args) => {
        if (cmd === "git" && args[0] === "clone") {
          const dest = args[args.length - 1]!;
          writeFileSync(join(dest, "spec.md"), "# shared spec", "utf8");
          return { stdout: "", stderr: "" };
        }
        if (cmd === "git" && args.includes("rev-parse")) return { stdout: "deadbeef1234\n", stderr: "" };
        if (cmd === "p4" && args.includes("files")) {
          return {
            stdout: "//depot/shared/ok.h#1 - add change 42\n//depot/shared/../escape.h#1 - add change 42\n",
            stderr: "",
          };
        }
        if (cmd === "p4" && args.includes("print")) return { stdout: Buffer.from("#pragma once\n"), stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(matRes[0]?.status).toBe("ok");
    expect(matRes[0]?.resolvedRevision).toBe("deadbeef1234");
    expect(matRes[1]?.status).toBe("ok");
    expect(matRes[1]?.fileCount).toBe(1); // traversal path skipped!
  });

  it("tracks managed problem-issue fingerprint lifecycle across commits, compiles P4 stream views, and loads bundled models-dev.json catalog", () => {
    const r1 = reconcileManagedFindings({
      previous: [],
      current: [
        { fingerprint: "fp-sql", file: "src/db.ts", line: 10, severity: "high", title: "SQL injection" },
        { fingerprint: "fp-xss", file: "src/ui.ts", line: 20, severity: "medium", title: "XSS" },
      ],
      revision: "rev-1",
      scopeKey: "org/app#pr1",
    });
    expect(r1.opened).toEqual(["fp-sql", "fp-xss"]);
    expect(r1.allResolved).toBe(false);

    const r2 = reconcileManagedFindings({
      previous: r1.entries,
      current: [{ fingerprint: "fp-sql", file: "src/db.ts", line: 12, severity: "high", title: "SQL injection" }],
      revision: "rev-2",
      scopeKey: "org/app#pr1",
    });
    expect(r2.resolved).toEqual(["fp-xss"]);
    expect(r2.persistentOpen).toEqual(["fp-sql"]);

    const r3 = reconcileManagedFindings({
      previous: r2.entries,
      current: [{ fingerprint: "fp-xss", file: "src/ui.ts", line: 22, severity: "medium", title: "XSS" }],
      revision: "rev-3",
      scopeKey: "org/app#pr1",
    });
    expect(r3.reopened).toEqual(["fp-xss"]);
    expect(r3.resolved).toEqual(["fp-sql"]);
    expect(r3.entries.find((e) => e.fingerprint === "fp-xss")?.reopenedCount).toBe(1);

    expect(validatePublicationTargetScope("https://api.github.com/repos/a/b/issues/1", "https://api.github.com/repos/a/b")).toBe(true);
    expect(validatePublicationTargetScope("https://evil.example/repos/a/b/issues/1", "https://api.github.com/repos/a/b")).toBe(false);
    expect(validatePublicationTargetScope("https://user:pass@api.github.com/repos/a/b/issues/1", "https://api.github.com/repos/a/b")).toBe(false);

    // P4 stream view compiler
    const view = compileP4StreamView({
      name: "//depot/main",
      client: "aicr-fixed-abc123",
      insensitive: false,
      mappings: [
        "//depot/main/... //aicr-fixed-abc123/...",
        "-//depot/main/vendor/... //aicr-fixed-abc123/vendor/...",
      ],
      limits: [{ pattern: "//depot/main/...", change: "500" }],
    });
    expect(view.candidates("src/app.cpp")).toEqual(["//depot/main/src/app.cpp"]);
    expect(view.candidates("vendor/lib.cpp")).toEqual([]);
    expect(view.changeLimit("//depot/main/src/app.cpp", 600)).toBe(500);
    expect(intersectP4Pattern("//depot/main/...", "//depot/main/src")).toBe("//depot/main/src/...");
    expect(p4ChangeViewRow("//depot/shared/...@123")).toEqual({ pattern: "//depot/shared/...", limit: "123" });
    expect(p4SpecLines({ View0: "a", View1: "b" }, "View")).toEqual(["a", "b"]);

    // Real bundled models-dev.json catalog snapshot
    const catalog = loadBundledModelCatalog();
    expect(catalog.size).toBeGreaterThan(50);
    const resolved = resolveCatalogEntry(catalog, "openai", "gpt-4o-mini");
    expect(resolved?.entry.contextWindow).toBeGreaterThan(0);
  });
});
