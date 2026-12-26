import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { PeriodicPartitionedAuditScheduler } from "@aicr/knowledge";
import { createLlmWikiJudge, extractWikiAuditObligations } from "@aicr/plugin-knowledge-llm-wiki";
import { parseModelsDevApiJson } from "@aicr/plugin-model-providers";
import type { WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_CONTEXT_EXECUTION_CONFIG } from "@aicr/plugin-sdk/context";
import type { ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { prepareModelRequest } from "@aicr/runtime";

import { resolveModelCapabilities } from "../src/bootstrap/model-capabilities.js";

const workspaceUid = "work" as WorkspaceUid;
const call = createTestCall({ scope: createTestScope({ workspaceUid, workspaceId: "work" as WorkspaceId }) });
const price = { inputPerMTokMicros: 0, outputPerMTokMicros: 1_000_000 };
const binding = { model: "test", endpoint: "https://api.invalid/v1", provider: "openai_compatible", workspaces: ["work"],
  input_per_mtok_micros: 1, output_per_mtok_micros: 2 };
const req: ModelRequest = { modelRef: "main", purpose: "review", limits: { currency: "USD" },
  messages: [{ role: "user", content: "hello" }] };
const candidate = { binding: "test" };

describe("R01 and R02", () => {
  it("resolves only matching, fresh catalog records, with per-field fallback and explicit overrides", () => {
    const catalog = parseModelsDevApiJson({
      other: { api: "https://other.invalid", models: { test: { limit: { context: 17 } } } },
      correct: { api: binding.endpoint + "/", models: { test: { limit: { context: 400000, input: 350000, output: 226000 } } } },
    });
    const cache = { ...binding, version: "f2", fetched_at: 100, expires_at: 200, max_output_tokens: 250000 };
    const current = { ...binding, capability_cache: cache };
    const limits = resolveModelCapabilities(current, 120, catalog);
    expect(limits).toMatchObject({ contextWindow: 400000, maxInputTokens: 350000, maxOutputTokens: 250000,
      capabilitySource: "online_cache" });
    for (const item of [{ ...cache, expires_at: 120 }, { ...cache, model: "other" }, { ...cache, api_key_env: "OTHER" },
      { ...cache, provider: "other" }, { ...cache, endpoint: "https://other.invalid" }]) {
      expect(resolveModelCapabilities({ ...binding, capability_cache: item }, 120, catalog)).toMatchObject({
        capabilitySource: "bundled", maxOutputTokens: 226000,
      });
    }
    for (const change of [{ vertex_project: "new" }, { vertex_location: "us" }, { aws_region: "eu" }]) {
      const swapped = resolveModelCapabilities({ ...current, ...change }, 120, catalog);
      expect(swapped.capabilitySource).toBe("bundled");
      expect(swapped.capabilityVersion).not.toBe(limits.capabilityVersion);
    }
    expect(resolveModelCapabilities({ ...current, max_output_tokens: 260000 }, 120, catalog)).toMatchObject({
      capabilityConflict: true, maxOutputTokens: 250000,
    });
    expect(resolveModelCapabilities({ ...binding, endpoint: "https://unknown.invalid" }, 120, catalog))
      .toMatchObject({ capabilitySource: "unknown" });
    expect(prepareModelRequest(req, candidate, DEFAULT_CONTEXT_EXECUTION_CONFIG, { ...price, ...limits }).limits.maxTokens).toBe(250000);
    expect(prepareModelRequest(req, { ...candidate, max_output_tokens: 10000 }, DEFAULT_CONTEXT_EXECUTION_CONFIG,
      { ...price, ...limits }).limits.maxTokens).toBe(10000);
  });

  it("omits unknown optional maxima, enforces required parameters and uses both input bounds and real cost", () => {
    const ctx = DEFAULT_CONTEXT_EXECUTION_CONFIG;
    expect(ctx.model_window_tokens).toBeUndefined();
    expect(prepareModelRequest(req, candidate, ctx, price).limits).not.toHaveProperty("maxTokens");
    expect(() => prepareModelRequest(req, candidate, ctx, { ...price, requiresOutputLimit: true })).toThrow(/capability_missing/u);
    expect(() => prepareModelRequest(req, candidate, ctx, { ...price, maxInputTokens: 8 })).toThrow(/input_exhausted/u);
    expect(() => prepareModelRequest(req, candidate, { ...ctx, max_input_tokens: 2 }, price)).toThrow(/input_exhausted/u);
    expect(prepareModelRequest(req, candidate, ctx, { ...price, outputPerMTokMicros: 0 }, 0).limits).not.toHaveProperty("maxTokens");
    expect(prepareModelRequest(req, candidate, ctx, price, 16000).limits.maxTokens).toBe(16000);
  });
});

const source = { path: "x.ts", scope: "s", revision: "a", id: "id", kind: "source", mediaType: "text/plain",
  byteLength: 12, digest: "hash", range: { unit: "lines" as const, start: 17, end: 18 } };
const fact = { question: "condition?", fact: "condition", quote: "  a\nb", lineStart: 17, lineEnd: 18 };
const fence = (json: string) => "\x60\x60\x60json\r\n" + json + "\r\n\x60\x60\x60";
const model = (content: string, finishReason: ModelReply["finishReason"] = "stop") => ({
  async complete() { return { content, finishReason, toolCalls: [], requestId: "receipt" }; },
});
const extract = (content: string, reason?: ModelReply["finishReason"]) =>
  extractWikiAuditObligations({ model: model(content, reason), modelRef: "m", text: "  a\r\nb", source }, call);

it("K01 rechecks all 64 extraction cases with pinned line evidence and preserves facts past the old cutoff", async () => {
  const valid = JSON.stringify({ facts: [fact] });
  const invalid = JSON.stringify({ facts: [{ ...fact, quote: "a\nb" }] });
  const many = JSON.stringify({ facts: Array.from({ length: 25 }, (_, i) => ({ ...fact, question: "rule" + i })) });
  for (let i = 0; i < 64; i++) {
    if (i < 14) expect(await extract(fence(valid))).toHaveLength(1);
    else if (i < 46) await expect(extract(fence(invalid))).rejects.toThrow(/evidence_invalid/u);
    else if (i < 48) expect(await extract(fence(many))).toHaveLength(25);
    else if (i < 52) await expect(extract(invalid)).rejects.toThrow(/evidence_invalid/u);
    else if (i < 59) await expect(extract(valid, "length")).rejects.toThrow(/truncated/u);
    else if (i < 62) expect(await extract('{"facts":[]}')).toEqual([]);
    else expect(await extract(valid)).toHaveLength(1);
  }
  for (const body of [fence(valid) + " prose", fence(valid) + fence(valid), fence(fence(valid)), fence(valid).slice(0, -1),
    ...[{ path: "other" }, { revision: "b" }, { lineStart: 1 }, { lineEnd: 19 }].map((patch) => JSON.stringify({ facts: [{ ...fact, ...patch }] }))]) {
    await expect(extract(body)).rejects.toThrow(/audit_extraction/u);
  }
  const judge = createLlmWikiJudge({ provider: model(fence('{"decisions":[]}')), modelRef: "m", purpose: "formal", scope: "s", patch: "diff" });
  expect(await judge.evaluateDelta({ obligations: [], entries: [] }, call)).toEqual([]);
});

const pg = process.env["AICR_PG_TEST_URL"];
for (const backend of ["sqlite", "postgres"] as const) {
  it.skipIf(backend === "postgres" && !pg)("K03 checkpoints before cancellation and fences concurrent writers on " + backend, async () => {
    const storage = backend === "postgres" ? createPostgresStorageBundle({ connectionString: pg!, namespace: "audit-" + randomUUID() })
      : createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      if ("ensureSchema" in storage) await storage.ensureSchema();
      let now = 0;
      const scheduler = new PeriodicPartitionedAuditScheduler(storage.stateStore, () => now);
      const invalid = await scheduler.startCycle({ workspaceUid, repositoryId: "repo", revision: "previous",
        units: [{ unitId: "bad", path: "bad", bytes: 1, revision: "previous", contentDigest: "d", module: "m" }],
      }, call);
      for (let index = 0; index < 3; index++) {
        const result = await scheduler.runTick({ cycleId: invalid.cycleId, maxUnitsThisTick: 1, paidBudgetAvailable: true,
          async inspectUnit() {
            return { state: "failed", reason: "errors.audit_extraction_invalid", obligationsChecked: 0, allMissingCount: 0, requiresPaidModel: true };
          },
        }, call);
        expect(result.processedUnitIds).toHaveLength(index === 0 ? 1 : 0);
        expect(result.cycle.status).toBe("paused");
        expect(result.metrics.verifiedUnits).toBe(0);
      }
      for (const total of [798, 1187]) {
        const cycle = await scheduler.startCycle({ workspaceUid, repositoryId: "repo", revision: "r",
          units: Array.from({ length: total }, (_, i) => ({ unitId: String(i), path: "file-" + i, bytes: 1, revision: "r", contentDigest: "d", module: "m" })),
        }, call);
        const tick = { cycleId: cycle.cycleId, maxUnitsThisTick: 64, paidBudgetAvailable: true };
        const checked = { obligationsChecked: 1, allMissingCount: 0, requiresPaidModel: true };
        const seen = new Set<string>();
        const first = await scheduler.runTick({ ...tick, finishBeforeMs: now + 175000, async inspectUnit(unit) {
          now += 60000;
          seen.add(unit.unitId);
          return checked;
        } }, call);
        expect(first.metrics).toMatchObject({ verifiedUnits: 2, totalUnits: total });
        let calls = 0;
        await expect(scheduler.runTick({ ...tick, async inspectUnit(unit) {
          expect(seen.has(unit.unitId)).toBe(false);
          if (++calls === 2) throw new Error("cancelled");
          seen.add(unit.unitId);
          return checked;
        } }, call)).rejects.toThrow("cancelled");
        const next = new PeriodicPartitionedAuditScheduler(storage.stateStore, () => now);
        expect(Object.values((await next.getCycle(cycle.cycleId, call))!.receipts).filter((r) => r.state === "verified")).toHaveLength(3);
        await expect(scheduler.runTick({ ...tick, async inspectUnit() {
          await next.runTick({ ...tick, maxUnitsThisTick: 1, async inspectUnit() { return { ...checked, state: "blocked_budget" }; } }, call);
          return checked;
        } }, call)).rejects.toThrow();
        expect(Object.values((await next.getCycle(cycle.cycleId, call))!.receipts).filter((r) => r.state === "blocked_budget")).toHaveLength(1);
      }
    } finally { await storage.close(); }
  });
}
