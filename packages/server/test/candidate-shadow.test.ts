import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createConfigSecretSealing, createReviewEvent } from "@aicr/core";
import { createResilientChatClient, dispatchDirectModelRequest, type ModelSpec } from "@aicr/llm";
import { closeStoreDb, createCandidateShadowStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { parseUnifiedDiff } from "@aicr/vcs";
import { describe, expect, it, vi } from "vitest";
import { enqueueCandidateShadow, preparePatchShadow } from "../src/candidate-shadow.js";

const prepareCandidateShadow = preparePatchShadow.bind(null, "candidate");

const model: ModelSpec = { providerId: "mock", providerKind: "openai_compatible", modelId: "local",
  costInputPerMTok: 1, costOutputPerMTok: 2, contextWindow: 8192, maxOutputTokens: 512 };
const event = createReviewEvent({ provider: "github", workspaceId: "ws", repoRef: "owner/repo",
  author: {}, reason: "opened", triggerName: "gh", targetKind: "pull_request",
  headSha: "a".repeat(40), baseSha: "b".repeat(40), title: "hidden-title" });
const diff = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old();\n+writeTwice();\n");
const problem = { file: "a.ts", line: 1, severity: "high", category: "logic", message: "duplicate write", suggestion: "skip all writes" } as const;
const input = { event, runId: "review", snapshotId: "generation", diff,
  problems: [{ ...problem, severity: "low" as const, message: "other finding" }, problem] };
const pg = process.env.AICR_PG_TEST_URL;

it("keeps unknown costs visible and requires explicit unlimited authorization for unpriced candidates", async () => {
  const db = createStoreDb(":memory:");
  try {
    const sealing = createConfigSecretSealing(randomBytes(32));
    const queue = createCandidateShadowStore(db, "unknown");
    const ledger = createReviewModelRequestStore(db, "unknown");
    const unpriced: ModelSpec = { providerId: "mock", providerKind: "openai_compatible", modelId: "local" };
    const llm = createResilientChatClient({ providers: [], fallbackChain: [],
      clientFactory: () => ({ complete: request => dispatchDirectModelRequest(request, async () => ({
        providerId: "mock", modelId: "local", raw: {}, usage: { promptTokens: 100, completionTokens: 10 },
        content: JSON.stringify({ verdict: "confirmed", reason: "introduced", sources: [1],
          suggestion: "unverified", suggestionSources: [] }),
      })) }) });
    expect(await enqueueCandidateShadow(queue, sealing, unpriced, input)).toBe(true);
    const job = (await queue.claim())!;
    const journal = ledger.journal({ workspaceId: "ws", runId: job.executionId });
    const prepare = (budgetMicros: number | "unlimited") =>
      prepareCandidateShadow(job, sealing, journal, async () => ({ budgetMicros, model: unpriced, llm }));
    expect(await prepare(10000)).toBe("unpriced_model");
    const plan = await prepare("unlimited");
    if (typeof plan === "string") throw new Error(plan);
    expect(await queue.start(job, { dailyBudgetMicros: plan.budgetMicros, costMicros: plan.reservationMicros,
      maxConcurrent: 1 })).toBe("started");
    const result = await plan.execute(AbortSignal.timeout(5000));
    expect(result.assessment).toMatchObject({ requests: 1 });
    expect(result.costMicros).toBeNull();
    expect(await queue.settle(job, result.assessment, null)).toBe(true);
  } finally { await closeStoreDb(db); }
});

describe.each(["sqlite", "postgres"] as const)("candidate shadow (%s)", kind => {
  it.skipIf(kind === "postgres" && !pg)("recovers encrypted jobs, checks permission at dispatch and never replays a started request", async () => {
    const parent = resolve("build/tmp/review-quality");
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, "candidate-"));
    const schema = "aicr_candidate_" + randomUUID().replaceAll("-", "");
    const open = async () => kind === "sqlite" ? createStoreDb(join(directory, "jobs.sqlite"))
      : createStoreDb({ kind: "postgres", url: pg!, schema });
    const db = await open();
    const other = await open();
    try {
      const sealing = createConfigSecretSealing(randomBytes(32));
      const queue = createCandidateShadowStore(db, "test");
      const peer = createCandidateShadowStore(other, "test");
      const ledger = createReviewModelRequestStore(other, "test");
      const journal = (runId: string) => ledger.journal({ workspaceId: "ws", runId });
      const enqueue = (runId: string) => enqueueCandidateShadow(queue, sealing, model, { ...input, runId });
      const sql = async (statement: string) => db.kind === "sqlite" ? db.sqlite.exec(statement) : db.pool.query(statement);
      const send = vi.fn(async () => ({ providerId: "mock", modelId: "local", raw: {},
        usage: { promptTokens: 100, completionTokens: 10 }, content: JSON.stringify({
          verdict: "confirmed", reason: "introduced", sources: [1], suggestion: "harmful", suggestionSources: [0],
        }) }));
      const llm = createResilientChatClient({ providers: [], fallbackChain: [],
        clientFactory: () => ({ complete: request => dispatchDirectModelRequest(request, send) }) });
      const allow = async () => ({ budgetMicros: 10000, llm, model });
      expect(await enqueue("review")).toBe(true);
      expect(await enqueue("review")).toBe(false);
      const stale = (await queue.claim())!;
      expect(JSON.stringify(stale)).not.toMatch(/writeTwice|hidden-title|duplicate write/u);
      expect(await peer.claim()).toBeUndefined();
      await sql("UPDATE candidate_shadow_jobs SET claimed_until = 1");
      const job = (await peer.claim())!;
      expect(job.fence).not.toBe(stale.fence);
      expect(await queue.settle(stale, {}, 0)).toBe(false);
      await expect(prepareCandidateShadow({ ...job, workspaceId: "other" }, sealing, journal("bad"), allow)).rejects.toThrow();
      expect(await prepareCandidateShadow(job, undefined, journal("bad"), allow)).toBe("unavailable_source");
      expect(await prepareCandidateShadow(job, sealing, journal("bad"), async () => undefined)).toBe("disabled");
      const plan = await prepareCandidateShadow(job, sealing, journal(job.executionId), allow);
      if (typeof plan === "string") throw new Error(plan);
      const cap = { costMicros: plan.reservationMicros, dailyBudgetMicros: plan.budgetMicros, maxConcurrent: 1 };
      expect(await peer.start(job, cap)).toBe("started");
      expect(await enqueue("next")).toBe(true);
      const next = (await queue.claim())!;
      expect(await queue.start(next, cap)).toBe("busy");
      const result = await plan.execute(new AbortController().signal);
      expect(result.assessment).toMatchObject({ candidate: 1, verdict: "confirmed", suggestion: "harmful", requests: 1 });
      expect(result.costMicros).toBeGreaterThan(0);
      expect(await peer.settle(job, result.assessment, result.costMicros)).toBe(true);
      expect(await enqueue("review")).toBe(false);
      expect(await queue.read("other", job.runId)).toBeUndefined();
      expect(await queue.read("ws", job.runId)).toMatchObject({ state: "settled", assessment: { verdict: "confirmed" } });
      const select = "SELECT source_json FROM candidate_shadow_jobs WHERE run_id = 'review'";
      expect(db.kind === "sqlite" ? db.sqlite.prepare(select).get() : (await db.pool.query(select)).rows[0]).toMatchObject({ source_json: null });
      expect(await ledger.readRun({ workspaceId: "ws", runId: job.executionId })).toMatchObject([
        { phase: "candidate_verify", receipt: { state: "completed" } },
      ]);
      expect(await ledger.readRun({ workspaceId: "ws", runId: "review" })).toEqual([]);
      expect(await queue.start(next, { ...cap, dailyBudgetMicros: cap.costMicros })).toBe("budget");
      expect(await queue.start(next, cap)).toBe("started");
      let authorized = true;
      const revoked = await prepareCandidateShadow(next, sealing, journal(next.executionId), async () => authorized ? allow() : undefined);
      if (typeof revoked === "string") throw new Error(revoked);
      authorized = false;
      const denied = await revoked.execute(new AbortController().signal);
      expect(denied.assessment).toMatchObject({ verdict: "unknown", requests: 0 });
      await sql("UPDATE candidate_shadow_jobs SET deadline = 1 WHERE run_id = 'next'");
      await peer.expire();
      expect(await peer.claim()).toBeUndefined();
      expect(await queue.settle(next, {}, 0)).toBe(false);
      expect(await enqueue("next")).toBe(false);
      expect(await queue.read("ws", "next")).toMatchObject({ assessment: { assessment: { reason: "shadow_interrupted" } } });
      expect(send).toHaveBeenCalledOnce();
      expect(await queue.purgeBefore(Date.now() + 1)).toBe(0);
    } finally {
      await closeStoreDb(other);
      if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(db);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
