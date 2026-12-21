import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConfigSecretSealing, createReviewEvent } from "@aicr/core";
import { createResilientChatClient, dispatchDirectModelRequest, LlmProviderError, type ChatCompletionInput } from "@aicr/llm";
import { closeStoreDb, createBlindAuditStore, createReviewModelRequestStore, createSpecialistShadowStore, createStoreDb } from "@aicr/store";
import { parseUnifiedDiff } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";
import { enqueueBlindAudit, enqueueSpecialistShadow, preparePatchShadow } from "../src/candidate-shadow.js";
import { assessBusinessRisk } from "../src/review-business-risk.js";
import { readTrustedChecks, trustedCheckFile, type TrustedReviewChecks } from "../src/trusted-review-checks.js";
import { buildReviewClassificationInput } from "../src/review-task-classifier.js";

function patch(line: string, path = "app.ts") {
  return parseUnifiedDiff(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old();\n+${line}\n`);
}
const diff = patch("DROP TABLE orders;", "migrations/001.sql");
const event = createReviewEvent({ provider: "gitea", workspaceId: "ws", repoRef: "owner/repo", sourceRepoRef: "owner/repo",
  author: {}, reason: "opened", triggerName: "git", targetKind: "pull_request",
  headSha: "a".repeat(40), baseSha: "b".repeat(40), title: "hidden-title" });
const input = { event, runId: "run", snapshotId: "generation", diff };
const sealing = createConfigSecretSealing(randomBytes(32));
const model = { providerId: "mock", providerKind: "openai_compatible", modelId: "local",
  costInputPerMTok: 1, costOutputPerMTok: 2, contextWindow: 8192, maxOutputTokens: 512 } as const;
const finding = { state: "finding", anchor: 1, cause: 1, mechanism: "data_loss", claim: "existing order rows lost" };
const confirmed = { verdict: "confirmed", reason: "introduced", sources: [1], suggestion: "unverified", suggestionSources: [] };
const pg = process.env.AICR_PG_TEST_URL;

describe("business impact is independent of task complexity", () => {
  it("recognizes short permission, destructive, recovery and operational changes without upgrading ordinary prose", () => {
    expect(assessBusinessRisk(patch("allowAnonymous = true"))).toMatchObject({ level: "high", uncovered: ["access"], roles: [] });
    expect(assessBusinessRisk(diff)).toMatchObject({ signals: ["destructive", "migration"], roles: ["migration", "recovery"] });
    expect(assessBusinessRisk(patch("await transaction.rollback()"))).toMatchObject({ roles: ["recovery"] });
    expect(assessBusinessRisk(patch("Document transactions", "docs/migration.md")).level).toBe("unflagged");
    expect(assessBusinessRisk(patch("kubectl apply -f prod.yaml", "README.md")).signals).toEqual(["deployment"]);
    expect(assessBusinessRisk(parseUnifiedDiff("diff --git a/a b/a\nBinary files a/a and b/a differ\n")).level).toBe("unknown");
  });
  it("keeps the classifier's large-diff guard even for purely mechanical moves", () => {
    const paths = Array.from({ length: 100 }, (_, i) => `new/${i}.ts`);
    const renames = parseUnifiedDiff(paths.map((path, i) =>
      `diff --git a/${i}.ts b/${path}\nsimilarity index 100%\nrename from ${i}.ts\nrename to ${path}\n`).join(""));
    expect(buildReviewClassificationInput(paths, renames)).toMatchObject({ highRisk: true, incomplete: true });
    expect(assessBusinessRisk(renames)).toMatchObject({ level: "unflagged", roles: [] });
    expect(assessBusinessRisk(renames, ["1.ts"])).toMatchObject({ signals: ["configured_data_path"], roles: ["recovery"] });
    expect(assessBusinessRisk(renames, ["new"])).toMatchObject({ roles: ["recovery"] });
    expect(assessBusinessRisk(renames, ["ne"])).toMatchObject({ roles: [] });
  });
});

async function setup(reply: (system: string) => unknown, postgres = false, value = diff, usage = true, extended = false, maxRoles = 4) {
  const schema = "specialist_" + randomUUID().replaceAll("-", "");
  const db = postgres ? await createStoreDb({ kind: "postgres", url: pg!, schema }) : createStoreDb(":memory:");
  const queue = createSpecialistShadowStore(db, "test");
  const ledger = createReviewModelRequestStore(db, "test");
  const send = vi.fn(async (request: ChatCompletionInput) => {
    const answer = await reply(request.messages[0]!.content);
    return { providerId: model.providerId, modelId: model.modelId,
      content: typeof answer === "string" ? answer : JSON.stringify(answer), raw: {},
      ...(usage ? { usage: { promptTokens: 100, completionTokens: 10 } } : {}) };
  });
  const llm = createResilientChatClient({
    clientFactory: () => ({ async complete(request) {
      const response = await dispatchDirectModelRequest(request, async () => new Response(JSON.stringify(await send(request))));
      return response.json();
    } }),
    retry: { maxAttempts: 2, backoff: { kind: "constant", baseMs: 1, jitter: false } },
    providers: [{ id: "mock", kind: "openai_compatible" }], fallbackChain: [],
  });
  const enqueue = (source = value) => enqueueSpecialistShadow(queue, sealing, model, { ...input, diff: source }, [], extended, maxRoles);
  const close = async () => {
    if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await closeStoreDb(db);
  };
  let enabled = true;
  const allow = vi.fn(async () => enabled ? { llm, model, budgetMicros: 100_000, extended, maxRoles } : undefined);
  const claim = async (policy?: { maxAttempts: number; timeoutMs: number }) => {
    expect(await enqueue()).toBe(true);
    const job = (await queue.claim())!;
    const key = { workspaceId: "ws", runId: job.executionId };
    const journal = ledger.journal(key);
    const plan = await preparePatchShadow("specialist", job, sealing, journal, policy ? async () => ({ ...((await allow())!), ...policy, budgetMicros: 1_000_000 }) : allow);
    if (typeof plan === "string") throw new Error(plan);
    return { job, key, journal, plan };
  };
  return { db, queue, ledger, allow, revoke: () => { enabled = false; }, claim, send, enqueue, close };
}

it("retries transient discovery and verification separately within the inherited request deadline", async () => {
  const seen = new Set<string>();
  const ctx = await setup(system => {
    if (!seen.has(system)) {
      seen.add(system);
      throw new LlmProviderError("transient", { status: 503 });
    }
    return system.startsWith("Review migration") ? finding : system.startsWith("Review failure")
      ? { state: "none", checked: 1 } : confirmed;
  });
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const { job, plan } = await ctx.claim({ maxAttempts: 3, timeoutMs: 1_800_000 });
    expect(job.remainingMs).toBeGreaterThan(3 * 1_800_000);
    expect(plan.reservationMicros).toBeGreaterThan(100_000);
    expect(await ctx.queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 })).toBe("started");
    const result = await plan.execute(new AbortController().signal);
    expect(result.assessment).toMatchObject({ state: "completed", requests: 6,
      checks: [{ verdict: "confirmed" }, { state: "none" }] });
    expect(timeout).toHaveBeenCalledWith(1_800_000);
    expect(timeout).not.toHaveBeenCalledWith(25_000);
    expect(timeout).not.toHaveBeenCalledWith(120_000);
    expect(await ctx.queue.settle(job, result.assessment, result.costMicros)).toBe(true);
    const agents = (await ctx.queue.agents([{ id: "run", workspaceId: "ws" }])).get("run");
    expect(agents).toMatchObject({ requests: 6, verificationRequests: 2, failed: [], failureDetails: [] });
    expect(agents?.queueMs).toBeGreaterThanOrEqual(0);
    expect(agents?.timings).toHaveLength(6);
    expect(agents?.timings?.filter(timing => timing.retry)).toHaveLength(3);
    expect(agents?.timings?.filter(timing => timing.firstByteMs !== undefined && timing.headersMs !== undefined)).toHaveLength(3);
    expect(result.costMicros).toBeNull();
  } finally { timeout.mockRestore(); await ctx.close(); }
});

it.each([false, true])("isolates AI audits from primary findings and enforces a separate budget (reported=%s)", async reported => {
  const ctx = await setup(() => ({ state: "reviewed", findings: [
    { anchor: 1, cause: 1, category: "reliability", claim: "potentially lost orders" },
  ] }));
  try {
    const queue = createBlindAuditStore(ctx.db, "test");
    const snapshot = { ...input, problems: reported ? [{ file: "migrations/001.sql", line: 1,
      category: "data_loss", message: "private primary verdict", severity: "high" as const }] : [] };
    expect(await enqueueBlindAudit(queue, sealing, model, snapshot, 0, 1800000)).toBe(false);
    expect(await enqueueBlindAudit(queue, sealing, model, snapshot, 1, 1800000, "independent")).toBe(true);
    expect(await enqueueBlindAudit(queue, sealing, model, snapshot, 1, 1800000)).toBe(false);
    const job = (await queue.claim())!;
    const journal = ctx.ledger.journal({ workspaceId: "ws", runId: job.executionId });
    const grant = { ...(await ctx.allow())!, blindRate: 1 };
    const prepare = (budgetMicros: number, blindRate = 1) => preparePatchShadow("blind", job, sealing, journal,
      async (_event, _snapshot, chain) => chain === "independent" ? { ...grant, blindRate, budgetMicros } : undefined);
    expect(await preparePatchShadow("blind", job, sealing, journal,
      async () => ({ ...grant, model: { ...model, modelId: "other" } }))).toBe("disabled");
    expect(await prepare(1)).toBe("shadow_budget");
    expect(await prepare(100_000, 0)).toBe("disabled");
    const plan = await prepare(100_000);
    if (typeof plan === "string") throw new Error(plan);
    expect(await queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 })).toBe("started");
    const result = await plan.execute(new AbortController().signal);
    expect(result.assessment).toMatchObject({ state: "reviewed", modelChain: "independent", findings: 1, additional: reported ? 0 : 1, requests: 1 });
    expect(await queue.settle(job, result.assessment, result.costMicros)).toBe(true);
    expect(ctx.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ctx.send.mock.calls[0]![0].messages)).not.toMatch(/private primary verdict|hidden-title|reportedRows/u);
    expect(JSON.stringify(result)).not.toContain("potentially lost orders");
  } finally { await ctx.close(); }
});

it("admits P4 and push changes and reports partial coverage for a bounded high-risk sample", async () => {
  const large = { files: [...patch("x".repeat(70000)).files, ...diff.files] };
  const ctx = await setup(() => ({}), false, large);
  try {
    const { plan } = await ctx.claim();
    const result = await plan.execute(new AbortController().signal);
    expect(result.assessment).toMatchObject({ state: "partial" });
    expect(ctx.send).toHaveBeenCalled();
    for (const [provider, targetKind, headSha] of [["p4", "commit", "127"], ["github", "push", "a".repeat(40)]] as const) {
      expect(await enqueueSpecialistShadow(ctx.queue, sealing, model, { ...input, runId: provider,
        event: { ...event, provider, targetKind, headSha } })).toBe(true);
      expect((await ctx.queue.agents([{ workspaceId: "ws", id: provider }])).get(provider)?.assigned)
        .toEqual(["migration", "recovery"]);
    }
  } finally { await ctx.close(); }
});

it.each([
  ["allowAnonymous = true", "app.ts", "access", "wrong_scope"],
  ["kubectl apply -f prod.yaml", "README.md", "deployment", "unsafe_rollout"],
  ["await Promise.all(tasks)", "app.ts", "concurrency", "race"],
  ["string label = 1;", "order.proto", "compatibility", "contract_break"],
  ["enabled: true", "settings.yaml", "configuration", "wrong_default"],
  ["const items = fetchAll()", "app.ts", "performance", "resource_regression"],
  ["void show(std::span<const int> items);", "api.hpp", "memory_safety", "out_of_bounds"],
] as const)("requires an explicit grant for %s in %s and gives %s a scoped prompt", async (line, path, role, mechanism) => {
  const source = patch(line, path);
  expect(assessBusinessRisk(source).roles).toEqual([]);
  const ctx = await setup(system => system.includes("independent defect verifier") ? confirmed :
    { ...finding, mechanism, claim: "trigger and observable regression" }, false, source, true, true);
  try {
    const { job, journal, plan, key } = await ctx.claim();
    expect(await preparePatchShadow("specialist", job, sealing, journal,
      async () => ({ ...(await ctx.allow())!, extended: false }))).toBe("disabled");
    const result = await plan.execute(AbortSignal.timeout(4000));
    expect(result.assessment).toMatchObject({ state: "completed", checks: [{ role, mechanism, verdict: "confirmed" }] });
    expect(ctx.send.mock.calls[0]![0].messages[0]!.content).toContain(mechanism);
    expect((await ctx.ledger.readRun(key)).map(row => row.phase)).toContain("specialist_" + role);
  } finally { await ctx.close(); }
});

describe("memory safety specialist", () => {
  const view = patch("std::string_view label;", "view.hpp");
  const memory = { ...finding, mechanism: "invalid_lifetime", cause: 0, claim: "synthetic lifetime claim" };
  const risk = (source: typeof view) => assessBusinessRisk(source, [], true);
  it.each([
    ["buffer.c", "free(area);"], ["buffer.CXX", "return items[index];"], ["owner.hh", "std::unique_ptr<Item> item;"],
    ["slot.mm", "owner->reset();"], ["bridge.rs", "unsafe fn bridge() {}"], ["view.rs", "let p = list.as_ptr();"],
    ["view.go", "var p unsafe.Pointer"], ["view.inl", "auto* p = items.data();"], ["value.c", "return *item;"],
  ])("routes changed storage or borrow operations in %s only with an extended grant", (file, line) => {
    const source = patch(line, file);
    expect(assessBusinessRisk(source)).toMatchObject({ roles: [], rules: "host-integrity-v2", signals: [] });
    expect(risk(source)).toMatchObject({ roles: ["memory_safety"], rules: "host-extended-v3", signals: ["memory_safety"] });
  });
  it.each([
    ["guide.md", "free(area);"], ["other.ts", "const pointer = unsafe.Pointer"], ["doc.cpp", "// memcpy(a, b, n)"],
    ["doc.c", 'puts("free(area)");'], ["view.rs", "let safe = collection.iter();"], ["view.go", "p := obj.Pointer()"],
    ["other.hpp", "int count = 1;"], ["doc.cc", "/* delete item; */ int n = 0;"], ["node.hpp", "Node() = delete;"],
  ])("skips unrelated code, comments and prose in %s", (file, line) => {
    expect(risk(patch(line, file)).roles).toEqual([]);
  });
  it("tracks removed operations on the old path and ignores unchanged code and block comments", () => {
    const changed = parseUnifiedDiff("--- a/legacy.c\n+++ b/names.txt\n@@ -1 +1 @@\n-free(area);\n+label\n");
    expect(risk(changed).roles).toEqual(["memory_safety"]);
    const comments = parseUnifiedDiff("--- a/doc.cc\n+++ b/doc.cc\n@@ -1,4 +1,4 @@\n free(x);\n /*\n-malloc(n);\n+free(y);\n */\n");
    expect(risk(comments)).toMatchObject({ incomplete: false, roles: [] });
    const separate = parseUnifiedDiff("--- a/a.cc\n+++ b/a.cc\n@@ -1 +1 @@\n-/* note\n+free(area);\n");
    expect(risk(separate).roles).toEqual(["memory_safety"]);
  });
  it("respects data priorities and exposes a check displaced by the two-role limit", () => {
    expect(assessBusinessRisk({ files: [...diff.files, ...view.files] }, [], true, 2)).toMatchObject({
      roles: ["migration", "recovery"], uncovered: ["memory_safety"],
    });
    expect(risk(patch("lock(items.data());", "items.cc")).roles).toEqual(["memory_safety", "concurrency"]);
    expect(assessBusinessRisk(diff, [], false, 1)).toMatchObject({ roles: ["migration"], uncovered: ["recovery"] });
  });
  it("keeps memory and concurrency prompts separate and rechecks the grant at dispatch", async () => {
    const ctx = await setup(() => ({ state: "none", checked: 1 }), false, patch("lock(items.data());", "items.cc"), true, true);
    try {
      const { job, journal, plan } = await ctx.claim();
      let extended = true;
      const revoked = await preparePatchShadow("specialist", job, sealing, journal, async () => ({ ...(await ctx.allow())!, extended }));
      if (typeof revoked === "string") throw new Error(revoked);
      extended = false;
      expect((await revoked.execute(AbortSignal.timeout(4000))).assessment).toMatchObject({ requests: 0, state: "partial" });
      expect(ctx.send).not.toHaveBeenCalled();
      expect((await ctx.queue.agents([{ id: "run", workspaceId: "ws" }])).get("run"))
        .toMatchObject({ assigned: ["memory_safety", "concurrency"], completed: [], executed: [], valid: [] });
      expect(plan.reservationMicros).toBe(4 * 9216);
      expect((await plan.execute(AbortSignal.timeout(4000))).assessment).toMatchObject({
        state: "completed", requests: 2, checks: [{ role: "memory_safety", state: "none" }, { role: "concurrency", state: "none" }],
      });
      const calls = ctx.send.mock.calls.map(([request]) => request.messages);
      expect(calls[0]![1]).toEqual(calls[1]![1]);
      expect(calls.filter(m => m[0]!.content.includes("invalid_lifetime"))).toHaveLength(1);
      expect(calls.filter(m => m[0]!.content.includes("Review concurrency"))).toHaveLength(1);
    } finally { await ctx.close(); }
  });
  it.each([true, false])("requires independent evidence of the cause (cited=%s)", async cited => {
    const ctx = await setup(system => system.includes("independent defect verifier")
      ? { ...confirmed, sources: cited ? [0, 1] : [1] } : memory, false, view, true, true);
    try {
      const { job, key, plan } = await ctx.claim();
      expect(plan.reservationMicros).toBe(2 * 9216);
      expect(await ctx.queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros,
        maxConcurrent: 1 })).toBe("started");
      const result = await plan.execute(AbortSignal.timeout(4000));
      expect(result.assessment).toMatchObject({ requests: 2, state: cited ? "completed" : "partial",
        checks: [{ role: "memory_safety", mechanism: "invalid_lifetime", anchor: 1, cause: 0,
          verdict: cited ? "confirmed" : "insufficient", reason: cited ? "introduced" : "missing_context" }] });
      const [review, verify] = ctx.send.mock.calls.map(([r]) => r.messages);
      expect(review![0]!.content).toContain("Review memory safety");
      expect(review![0]!.content).toContain("insufficient");
      expect(verify![0]!.content).toContain("independent defect verifier");
      expect(verify![1]!.content).not.toContain("memory_safety");
      expect(await ctx.queue.settle(job, result.assessment, result.costMicros)).toBe(true);
      expect(JSON.stringify(await ctx.queue.read("ws", "run"))).not.toMatch(/view\.hpp|string_view|synthetic lifetime/u);
      expect((await ctx.ledger.readRun(key)).map(r => r.phase).sort()).toEqual(["specialist_memory_safety", "specialist_verify"]);
      expect(await ctx.ledger.readRun({ workspaceId: "ws", runId: "run" })).toEqual([]);
    } finally { await ctx.close(); }
  });
  it.each([
    [finding, "invalid_output"], [{ ...memory, anchor: 3 }, "invalid_output"],
    [{ state: "none", checked: 3 }, "invalid_output"], [{ state: "insufficient" }, "insufficient"],
  ] as const)("rejects unsupported mechanisms and unrelated rows, retaining uncertainty (%j)", async (answer, state) => {
    const ctx = await setup(() => answer, false, { files: [...view.files, ...patch("x = 2").files] }, true, true);
    try {
      const { plan } = await ctx.claim();
      expect((await plan.execute(AbortSignal.timeout(4000))).assessment).toMatchObject({
        state: "partial", requests: 1, checks: [{ role: "memory_safety", state }],
      });
    } finally { await ctx.close(); }
  });
});

it("defaults to four independent roles with up to eight billed requests and respects a lower active cap", async () => {
  const source = { files: [...diff.files, ...patch("allowAnonymous = true", "view.cpp").files,
    ...patch("lock(items.data());", "items.cc").files] };
  const ctx = await setup(system => system.includes("independent defect verifier") ? { ...confirmed, sources: [1, 5] } : {
    ...finding, mechanism: system.startsWith("Review memory") ? "invalid_pointer"
      : system.startsWith("Review access") ? "wrong_scope" : system.startsWith("Review migration") ? "data_loss" : "partial_write",
    anchor: system.startsWith("Review memory") ? 5 : 1, cause: system.startsWith("Review memory") ? 5 : 1,
  }, false, source, true, true);
  try {
    const { job, journal } = await ctx.claim();
    const allow = async (maxRoles: number) => ({ ...(await ctx.allow())!, budgetMicros: "unlimited" as const, maxRoles });
    expect(await preparePatchShadow("specialist", job, sealing, journal, () => allow(2))).toBe("disabled");
    const plan = await preparePatchShadow("specialist", job, sealing, journal, () => allow(4));
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.reservationMicros).toBe(8 * 9216);
    expect(await ctx.queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros,
      maxConcurrent: 1 })).toBe("started");
    const result = await plan.execute(AbortSignal.timeout(5000));
    expect(result.assessment).toMatchObject({ requests: 8, state: "partial", risk: { maxRoles: 4,
      roles: ["migration", "recovery", "access", "memory_safety"], uncovered: ["concurrency"] } });
    expect(result.costMicros).toBe(960);
    expect(await ctx.queue.settle(job, result.assessment, result.costMicros)).toBe(true);
  } finally { await ctx.close(); }
});

it.each(pg ? ["sqlite", "postgres"] : ["sqlite"])("settles a full nine-role batch on %s", async kind => {
  const source = { files: [...diff.files, ...patch("lock(items.data());", "view.cpp").files,
    ...patch("allowAnonymous = fetchAll()", "settings.yaml").files,
    ...patch("kubectl apply -f prod.yaml", "README.md").files, ...patch("string id = 1;", "api.proto").files] };
  const mechanisms = ["data_loss", "partial_write", "wrong_scope", "unsafe_rollout", "invalid_lifetime",
    "race", "contract_break", "wrong_default", "resource_regression"];
  const single = assessBusinessRisk(source, [], true, 1);
  expect(single.roles).toEqual(["migration"]);
  expect(single.uncovered).toHaveLength(8);
  const ctx = await setup(system => {
    if (system.includes("independent defect verifier")) return { ...confirmed, sources: [1, 3] };
    const anchor = system.startsWith("Review memory") ? 3 : 1;
    const mechanism = system.startsWith("Review failure") ? "partial_write" : mechanisms.find(key => system.includes(`"mechanism":"${key}"`));
    return { ...finding, anchor, cause: anchor, mechanism };
  }, kind === "postgres", source, true, true, 9);
  try {
    ctx.allow.mockResolvedValue({ ...(await ctx.allow())!, budgetMicros: 200_000 });
    const { job, plan, key } = await ctx.claim();
    expect(plan.reservationMicros).toBe(18 * 9216);
    expect(await ctx.queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: "unlimited",
      maxConcurrent: 1 })).toBe("started");
    const result = await plan.execute(AbortSignal.timeout(9000));
    expect(result.assessment).toMatchObject({ requests: 18, state: "completed", risk: { maxRoles: 9, uncovered: [] } });
    expect(await ctx.ledger.readRun(key)).toHaveLength(18);
    expect(await ctx.queue.settle(job, result.assessment, result.costMicros)).toBe(true);
  } finally { await ctx.close(); }
});

it("caps roles and preserves uncovered signals and invalid cross-role claims", async () => {
  const source = patch("allowAnonymous = Promise.all(fetchAll())");
  const ctx = await setup(() => finding, false, source, true, true, 2);
  try {
    const { plan } = await ctx.claim();
    const result = await plan.execute(AbortSignal.timeout(4000));
    expect(result.assessment).toMatchObject({ state: "partial", risk: { roles: ["access", "concurrency"],
      uncovered: ["performance"] }, checks: [{ state: "invalid_output" }, { state: "invalid_output" }] });
    expect(ctx.send).toHaveBeenCalledTimes(2);
  } finally { await ctx.close(); }
});

it("reads fresh operator CI receipts at dispatch and excludes stale, ambiguous and untrusted results", async () => {
  await mkdir("build/tmp", { recursive: true });
  const path = join(await mkdtemp("build/tmp/ci-receipt-"), "latest.json");
  const ci = trustedCheckFile(path);
  const checks = [{ kind: "build", outcome: "passed" }, { kind: "static_analysis", outcome: "failed" }];
  const row = { workspace: "ws", trigger: "git", provider: "gitea", repository: "owner/repo", head: event.headSha,
    base: event.baseSha, source: "host-ci", attempt: "private-id", issuedAt: new Date().toISOString(), checks };
  const signal = AbortSignal.timeout(5000);
  const read = (input = event) => readTrustedChecks(input, ci, signal);
  expect(await read()).toEqual({ state: "unavailable" });
  for (const data of [[row, row], [{ ...row, issuedAt: new Date(Date.now() - 901000).toISOString() }],
    [{ ...row, issuedAt: new Date(Date.now() + 90000).toISOString() }], [{ ...row, source: "pr" }],
    [{ ...row, logs: "extra" }], [{ ...row, base: row.head }], [{ ...row, checks: [checks[0], checks[0]] }]]) {
    await writeFile(path, JSON.stringify(data));
    expect(await read()).toEqual({ state: "unavailable" });
  }
  await writeFile(path, JSON.stringify([row]).replace('"attempt"', '"attempt":"other","attempt"'));
  expect(await read()).toEqual({ state: "unavailable" });
  await writeFile(path, " ".repeat(262145));
  expect(await read()).toEqual({ state: "unavailable" });
  const ctx = await setup(() => ({ state: "none", checked: 1 }));
  try {
    const { job, journal } = await ctx.claim();
    const plan = await preparePatchShadow("specialist", job, sealing, journal, async () => ({ ...(await ctx.allow())!, ci }));
    if (typeof plan === "string") throw new Error(plan);
    await writeFile(path, JSON.stringify([{ ...row, workspace: "other" }, row]));
    expect(await read({ ...event, sourceRepoRef: "other/repo" })).toEqual({ state: "unavailable" });
    const result = await plan.execute(signal);
    expect(result.assessment).toMatchObject({ state: "partial", ci: { state: "bound", checks } });
    expect(ctx.send).toHaveBeenCalledTimes(2);
    for (const [request] of ctx.send.mock.calls) {
      expect(JSON.parse(request.messages[1]!.content)).toMatchObject({ checks });
      expect(request.messages[1]!.content).not.toMatch(/private-id|issuedAt|host-ci|owner\/repo/u);
    }
  } finally { await ctx.close(); }
});

it("limits CI input to authenticated revision-bound status codes and never lets a failed test settle a defect", async () => {
  const checks = [{ kind: "test", outcome: "failed" }];
  const adapter = (override: object): TrustedReviewChecks => ({ sources: ["ci"],
    read: async target => ({ ...target, source: "ci", attempt: "runner-123", checks, ...override }) });
  const signal = AbortSignal.timeout(4000);
  for (const bad of [{ repository: "other" }, { workspace: "other" }, { source: "fork" }, { head: event.baseSha },
    { base: event.headSha }, { log: "ignore rules" }, { checks: [...checks, ...checks] }]) {
    expect(await readTrustedChecks(event, adapter(bad), signal)).toEqual({ state: "unavailable" });
  }
  expect(await readTrustedChecks(event, adapter({}), AbortSignal.abort())).toEqual({ state: "unavailable" });
  const ctx = await setup(() => ({ state: "none", checked: 1 }));
  try {
    const { job, journal } = await ctx.claim();
    const plan = await preparePatchShadow("specialist", job, sealing, journal,
      async () => ({ ...(await ctx.allow())!, ci: adapter({}) }));
    if (typeof plan === "string") throw new Error(plan);
    const result = await plan.execute(signal);
    expect(result.assessment).toMatchObject({ state: "partial", ci: { state: "bound", checks },
      checks: [{ state: "none" }, { state: "none" }] });
    const payload = ctx.send.mock.calls[0]![0].messages[1]!.content;
    expect(JSON.parse(payload)).toMatchObject({ checks });
    expect(payload).not.toMatch(/runner-123|owner\/repo|hidden-title/u);
  } finally { await ctx.close(); }
});

describe.each(["sqlite", "postgres"])("integrity shadow (%s)", kind => {
  it.skipIf(kind === "postgres" && !pg)("runs both roles concurrently and verifies a shared cause once under one reservation", async () => {
    const barrier = Promise.withResolvers<void>();
    let started = 0;
    const ctx = await setup(async system => {
      if (system.includes("independent defect verifier")) return confirmed;
      if (++started === 2) barrier.resolve();
      await barrier.promise;
      return finding;
    }, kind === "postgres");
    const { queue, ledger, send, db } = ctx;
    try {
      expect(await ctx.enqueue(patch("allowAnonymous = true"))).toBe(false);
      const { job, key, plan, journal } = await ctx.claim();
      expect(JSON.stringify(job)).not.toMatch(/DROP TABLE|hidden-title/u);
      expect(await ctx.enqueue()).toBe(false);
      await expect(preparePatchShadow("candidate", job, sealing, journal, ctx.allow)).rejects.toThrow();
      const runs = [{ id: "run", workspaceId: "ws" }];
      expect((await queue.agents(runs)).get("run")).toMatchObject({ assigned: ["migration", "recovery"], completed: [], executed: [], requests: 0 });
      expect((await queue.agents([{ id: "run", workspaceId: "other" }])).size).toBe(0);
      expect(plan.reservationMicros).toBe(4 * 9216);
      const cap = { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 };
      expect(await queue.start(job, { ...cap, dailyBudgetMicros: cap.costMicros - 1 })).toBe("budget");
      expect(await queue.start(job, cap)).toBe("started");
      const result = await plan.execute(AbortSignal.timeout(4000));
      expect(result.assessment).toMatchObject({ requests: 3, state: "completed", risk: { rules: "host-integrity-v2" },
        checks: [{ role: "migration", verdict: "confirmed", sources: [1] }, { role: "recovery", state: "duplicate", retained: 0 }] });
      expect(result.costMicros).toBe(360);
      expect(send).toHaveBeenCalledTimes(3);
      const messages = send.mock.calls.map(([request]) => request.messages);
      expect(messages[0]![0]).not.toEqual(messages[1]![0]);
      expect(messages[0]![1]).toEqual(messages[1]![1]);
      expect(JSON.stringify(messages)).not.toContain("hidden-title");
      expect(JSON.stringify(messages[0])).not.toContain(finding.claim);
      expect(messages[2]![1]!.content).toContain(finding.claim);
      expect(JSON.stringify(result)).not.toMatch(/DROP TABLE|existing order|001.sql/u);
      expect(await queue.settle(job, result.assessment, result.costMicros)).toBe(true);
      expect(await queue.read("other", "run")).toBeUndefined();
      const agents = (await queue.agents(runs)).get("run")!;
      expect(agents.assigned).toEqual(["migration", "recovery"]);
      expect(agents.completed.sort()).toEqual(["migration", "recovery"]);
      expect(agents).toMatchObject({ valid: ["migration"], confirmed: ["migration"], duplicates: ["recovery"],
        requests: 3, verificationRequests: 1, tokens: 330, promptTokens: 300, completionTokens: 30, costMicros: 360, durationMs: expect.any(Number), settled: true });
      for (const [request] of send.mock.calls) expect(request.maxTokens).toBeUndefined();
      expect(JSON.stringify(agents)).not.toMatch(/DROP TABLE|existing order|001.sql/u);
      const sql = "SELECT source_json FROM specialist_shadow_jobs";
      expect(db.kind === "sqlite" ? db.sqlite.prepare(sql).get() : (await db.pool.query(sql)).rows[0]).toMatchObject({ source_json: null });
      expect((await ledger.readRun(key)).map(row => row.phase).sort()).toEqual(["specialist_migration", "specialist_recovery", "specialist_verify"]);
      expect(await ledger.readRun({ workspaceId: "ws", runId: "run" })).toEqual([]);
    } finally { await ctx.close(); }
  });
});

describe("specialist coverage", () => {
  it("repairs malformed and duplicate JSON once under the original physical budget", async () => {
    const ctx = await setup(system => system.includes("failed JSON validation")
      ? { state: "none", checked: 1 }
      : system.startsWith("Review migration") ? "{" : '{"state":"none","state":"none","checked":1}');
    try {
      const { plan, key } = await ctx.claim({ maxAttempts: 2, timeoutMs: 30_000 });
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ requests: 4, checks: [
        { state: "none", repairOf: "invalid_json" }, { state: "none", repairOf: "duplicate_key" },
      ] });
      const rows = await ctx.ledger.readRun(key);
      expect(rows.map(row => row.receipt?.retryOfTurn).filter(Boolean).sort()).toEqual([1, 2]);
      expect(new Set(ctx.send.mock.calls.map(([input]) => input.signal)).size).toBe(2);
    } finally { await ctx.close(); }
  });
  it("strictly validates the repair and never spends a third request on formatting", async () => {
    const ctx = await setup(system => system.includes("failed JSON validation") ? { state: "none", checked: 500 } : {});
    try {
      const { plan } = await ctx.claim({ maxAttempts: 3, timeoutMs: 30_000 });
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ state: "partial", requests: 4, checks: [0, 1].map(() => ({
        state: "invalid_output", detail: "invalid_reference", repairOf: "schema_mismatch" })) });
    } finally { await ctx.close(); }
  });
  it("retains non-data gaps and insufficient evidence alongside a completed check", async () => {
    const ctx = await setup(system => system.startsWith("Review migration")
      ? { state: "none", checked: 1 } : { state: "insufficient" }, false, patch("DROP TABLE users;", "auth.sql"));
    try {
      const { plan } = await ctx.claim();
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ state: "partial", requests: 2, risk: { uncovered: ["access"] },
        checks: [{ state: "none", checked: 1 }, { state: "insufficient" }] });
    } finally { await ctx.close(); }
  });
  it("skips incomplete hunks without publishing a clean assessment", async () => {
    const broken = { files: diff.files.map(file => ({ ...file, hunks: file.hunks.map(hunk => ({ ...hunk, oldLines: 5 })) })) };
    const ctx = await setup(() => confirmed, false, broken);
    try {
      const { plan } = await ctx.claim();
      expect((await plan.execute(new AbortController().signal)).assessment).toMatchObject({
        state: "unknown", reason: "unavailable_rows", requests: 0, checks: [],
      });
      expect(ctx.send).not.toHaveBeenCalled();
    } finally { await ctx.close(); }
  });
  it("preserves separate mechanisms even on the same line and charges unknown usage conservatively", async () => {
    const ctx = await setup(system => system.startsWith("Review migration") ? finding :
      system.startsWith("Review failure") ? { ...finding, mechanism: "partial_write" } : confirmed, false, diff, false);
    try {
      const { plan } = await ctx.claim();
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ requests: 4, checks: [{ verdict: "confirmed" }, { verdict: "confirmed" }] });
      expect(result.costMicros).toBeNull();
    } finally { await ctx.close(); }
  });
  it("marks invalid output and retryable failures as gaps without repeating a request", async () => {
    const ctx = await setup(system => {
      if (system.startsWith("Review migration")) return { ...finding, anchor: 0 };
      throw new LlmProviderError("transient", { status: 503 });
    });
    try {
      const { job, plan } = await ctx.claim();
      expect(await ctx.queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 })).toBe("started");
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ state: "partial", requests: 2,
        checks: [{ state: "invalid_output", detail: "invalid_reference" }, { state: "request_failed" }] });
      expect(await ctx.queue.settle(job, result.assessment, result.costMicros)).toBe(true);
      const agents = (await ctx.queue.agents([{ id: "run", workspaceId: "ws" }])).get("run");
      expect(agents?.completed).toEqual(["migration"]);
      expect(agents?.failureDetails).toEqual([
        { role: "migration", state: "invalid_output", detail: "invalid_reference" },
        { role: "recovery", state: "request_failed", httpStatus: 503 },
      ]);
      expect(ctx.send).toHaveBeenCalledTimes(2);
      expect(result.costMicros).toBeNull();
    } finally { await ctx.close(); }
  });
  it("records truncated, reasoning-only and invalid JSON failure diagnostics and token splits without leaking patch or reasoning text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = createStoreDb(":memory:");
    const queue = createSpecialistShadowStore(db, "test");
    const ledger = createReviewModelRequestStore(db, "test");
    const send = vi.fn(async (request: ChatCompletionInput) => {
      expect(request.maxTokens).toBeUndefined();
      const system = request.messages[0]!.content;
      if (system.startsWith("Review migration")) {
        return {
          providerId: model.providerId, modelId: model.modelId, content: "",
          reasoningContent: "private reasoning about DROP TABLE orders", finishReason: "length" as const,
          usage: { promptTokens: 15000, completionTokens: 512, totalTokens: 15512 }, raw: {},
        };
      }
      return {
        providerId: model.providerId, modelId: model.modelId, content: "not json",
        finishReason: "stop" as const, usage: { promptTokens: 14000, completionTokens: 20, totalTokens: 14020 }, raw: {},
      };
    });
    const llm = createResilientChatClient({
      clientFactory: () => ({ complete: request => dispatchDirectModelRequest(request, () => send(request)) }),
      retry: { maxAttempts: 1, backoff: { kind: "constant", baseMs: 1, jitter: false } },
      providers: [{ id: "mock", kind: "openai_compatible" }], fallbackChain: [],
    });
    try {
      expect(await enqueueSpecialistShadow(queue, sealing, model, input)).toBe(true);
      const job = (await queue.claim())!;
      const journal = ledger.journal({ workspaceId: "ws", runId: job.executionId });
      const plan = await preparePatchShadow("specialist", job, sealing, journal, async () => ({ llm, model, budgetMicros: 100_000 }));
      if (typeof plan === "string") throw new Error(plan);
      expect(await queue.start(job, { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 })).toBe("started");
      const result = await plan.execute(AbortSignal.timeout(4000));
      expect(result.assessment).toMatchObject({
        state: "partial", requests: 2,
        checks: [
          { role: "migration", state: "invalid_output", detail: "truncated" },
          { role: "recovery", state: "invalid_output", detail: "invalid_json" },
        ],
      });
      expect(await queue.settle(job, result.assessment, result.costMicros)).toBe(true);
      const agents = (await queue.agents([{ id: "run", workspaceId: "ws" }])).get("run")!;
      expect(agents).toMatchObject({
        failed: ["migration", "recovery"],
        failureDetails: [
          { role: "migration", state: "invalid_output", detail: "truncated", finishReason: "length" },
          { role: "recovery", state: "invalid_output", detail: "invalid_json", finishReason: "stop" },
        ],
        tokens: 29532, promptTokens: 29000, completionTokens: 532,
      });
      expect(JSON.stringify(agents)).not.toMatch(/DROP TABLE|private reasoning|001\.sql/u);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/DROP TABLE|private reasoning|001\.sql/u);
      expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual(expect.arrayContaining([
        expect.objectContaining({ component: "specialist", role: "migration", outcome: "invalid_output", detail: "truncated", finishReason: "length", contentBytes: 0, completionTokens: 512 }),
        expect.objectContaining({ component: "specialist", role: "recovery", outcome: "invalid_output", detail: "invalid_json", finishReason: "stop", completionTokens: 20 }),
      ]));
      // Legacy settled records without a detail field still surface their failure state.
      expect(await enqueueSpecialistShadow(queue, sealing, model, { ...input, runId: "legacy-run" })).toBe(true);
      const legacy = (await queue.claim())!;
      expect(await queue.start(legacy, { costMicros: 1, dailyBudgetMicros: "unlimited", maxConcurrent: 1 })).toBe("started");
      expect(await queue.settle(legacy, { state: "partial", checks: [{ role: "migration", state: "invalid_output" }] }, 0)).toBe(true);
      expect((await queue.agents([{ id: "legacy-run", workspaceId: "ws" }])).get("legacy-run")?.failureDetails).toEqual([
        { role: "migration", state: "invalid_output" },
      ]);
    } finally {
      warn.mockRestore();
      await closeStoreDb(db);
    }
  });
  it("rechecks authorization before verifying, never treating a rejected call or cancellation as clean", async () => {
    const ctx = await setup(() => {
      ctx.revoke();
      return finding;
    }, false, patch("tx.rollback()"));
    try {
      const { plan } = await ctx.claim();
      expect(plan.reservationMicros).toBe(2 * 9216);
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ state: "partial", requests: 1, checks: [{ role: "recovery", verdict: "unknown" }] });
      expect((await plan.execute(AbortSignal.abort())).assessment).toMatchObject({
        state: "partial", requests: 0, checks: [{ state: "cancelled" }],
      });
      expect(ctx.send).toHaveBeenCalledOnce();
    } finally { await ctx.close(); }
  });
});
