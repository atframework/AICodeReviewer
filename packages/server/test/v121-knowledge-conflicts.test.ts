import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { createLlmWikiBundle, createLlmWikiJudge, extractWikiAuditObligations } from "@aicr/plugin-knowledge-llm-wiki";
import type { WorkspaceId, WorkspaceUid } from "@aicr/plugin-sdk";
import type { KnowledgeEntry } from "@aicr/plugin-sdk/contracts/knowledge";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import type { ReviewRunRecord } from "@aicr/review";
import { BackgroundBudgetLedger, ModelCapacityLedger, parsePluginPlatformConfig, resolveWorkspacePlatformConfig } from "@aicr/runtime";

import { configureModelBindings } from "../src/bootstrap/model-bindings.js";
import { configureKnowledgeMaintenance } from "../src/workers/knowledge-maintenance.js";
import { coverageKey, type KnowledgeCoverage } from "../src/workers/knowledge-recovery.js";

const workspaceUid = "ws" as WorkspaceUid;
const call = createTestCall({ fence: 0, scope: createTestScope({ workspaceId: "ws" as WorkspaceId, workspaceUid }) });
const source = { id: "ref", kind: "source", path: "x", scope: "s", revision: "r", mediaType: "text/plain", digest: "d", byteLength: 3 };
const model = (reply: unknown) => ({
  async complete() {
    return { requestId: "receipt", content: JSON.stringify(reply), finishReason: "stop" as const, toolCalls: [] };
  },
});

it("K01 normalizes equivalent line endings and rejects conflicting facts for the same question and citation", async () => {
  const fact = { question: "rule", fact: "true", quote: "a\nb", lineStart: 1, lineEnd: 2 };
  const extract = (other: string) => extractWikiAuditObligations({
    modelRef: "fixture", source, text: "a\nb", model: model({ facts: [fact, { ...fact, fact: other, quote: "a\r\nb" }] }),
  }, call);
  expect(await extract("true")).toHaveLength(1);
  await expect(extract("false")).rejects.toThrow(/audit_extraction_evidence_invalid/u);
});

it("K01 accepts line copies only when the entire pinned quote and its citation agree", async () => {
  const extract = (quote: unknown) => extractWikiAuditObligations({
    modelRef: "fixture", source, text: "  a\r\n\r\n\tb", firstLine: 17,
    model: model({ facts: [{ question: "rule", fact: "true", quote, lineStart: 17, lineEnd: 19 }] }),
  }, call);
  const exact = await extract("  a\n\n\tb");
  expect(await extract(["  a", "", "\tb"])).toEqual(exact);
  for (const bad of [["  a", "\tb"], ["a", "", "\tb"], ["  a\n", "\tb"], ["  a", null, "\tb"]]) {
    await expect(extract(bad)).rejects.toThrow(/evidence_invalid/u);
  }
});

it("K01 binds a fact reference to one verified obligation and rejects conflicting text", async () => {
  const add = { action: "add", title: "Rule", useExpectedFact: true, evidenceId: "e" };
  const decide = (item: unknown, verified = true) =>
    createLlmWikiJudge({ scope: "s", purpose: "formal", provider: model({ decisions: [item] }), patch: "x", modelRef: "fixture" })
      .evaluateDelta({ entries: [], obligations: [{ id: "e", sourceRefs: [source], question: "q", relationType: "rule",
        ...(verified ? { expectedFact: "exact" } : {}) }] }, call);
  expect(await decide(add)).toEqual(await decide({ action: "add", title: "Rule", fact: "exact", evidenceId: "e" }));
  await expect(decide(add, false)).rejects.toThrow(/wiki_judge_evidence_invalid/u);
  await expect(decide({ ...add, fact: "wrong" })).rejects.toThrow(/wiki_judge_evidence_invalid/u);
  await expect(decide({ ...add, evidenceId: "unrelated" })).rejects.toThrow(/wiki_judge_evidence_invalid/u);
});

it("K01 rejects contradictory actions, including unchanged updates, and unrelated evidence before publishing", async () => {
  const add = { action: "add", title: "Rule", fact: "true", evidenceId: "e" };
  const update = { ...add, action: "update", entryId: "prior" };
  const remove = { action: "tombstone", entryId: "prior", evidenceId: "e" };
  const prior: KnowledgeEntry = { scope: "s", id: "prior", version: 1, title: "Rule", fact: "true",
    citations: [source], status: "active", purpose: "formal", createdAt: 1 };
  const decide = (decisions: unknown[], path = "x") =>
    createLlmWikiJudge({ scope: "s", purpose: "formal", provider: model({ decisions }), patch: "x", modelRef: "fixture" })
      .evaluateDelta({ entries: [prior], obligations: [{ id: "e", sourceRefs: [{ ...source, path }], question: "q", relationType: "rule" }] }, call);
  const duplicate = await decide([add, add]);
  expect(duplicate).toHaveLength(1);
  expect(duplicate[0]?.proposedEntry?.citations).toEqual([source]);
  for (const actions of [[add, { ...add, fact: "false" }], [remove, update], [{ ...update, fact: "false" }, remove]]) {
    await expect(decide(actions)).rejects.toThrow(/knowledge_conflicting_fragments/u);
  }
  await expect(decide([remove], "unrelated")).rejects.toThrow(/wiki_judge_evidence_invalid/u);
});

const pg = process.env.AICR_PG_TEST_URL;
for (const db of ["sqlite", "postgres"] as const) {
  it.skipIf(db === "postgres" && !pg)("K01 keeps all source ranges for agreeing fragments and commits nothing for conflicts on " + db, async () => {
    const storage = db === "postgres" ? createPostgresStorageBundle({ connectionString: pg!, namespace: "wiki-" + randomUUID() })
      : createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      if ("ensureSchema" in storage) await storage.ensureSchema();
      const { stateStore } = storage;
      const now = Date.now;
      const wiki = createLlmWikiBundle({ stateStore, now });
      const config = resolveWorkspacePlatformConfig(parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
        schema_version: "1.0.0", defaults: { knowledge: { maintenance_chain: ["judge"] },
          background_budget: { zero_review_extra_allowance_micros: 1_000_000 } }, workspaces: { ws: {} },
      } })), workspaceUid);
      for (const conflict of [true, false]) {
        const runId = conflict ? "conflict" : "agree";
        const revisions = { kind: "git", repositoryId: runId, viewDigest: "view", headRevision: "head" };
        const run = { runId, workspaceUid, revisions, createdAt: now(), status: "completed",
          intent: { sourceInstanceId: "git", repositoryId: runId, targetKind: "commit", targetId: "head" } } as ReviewRunRecord;
        const maintain = configureKnowledgeMaintenance({
          stateStore, wiki, now, authorize: () => "binding", resolveConfig: () => config, readBody: () => undefined,
          source: {
            ...createGitRevisionSource({ repositories: {} }).source,
            async changeStatus() { return { state: "integrated" }; },
            async listChanges() { return { items: [{ path: "x", status: "added", binary: false }], snapshot: "head", truncated: false }; },
            async *diffStream() { yield Buffer.from("diff --git a/x b/x\n+" + "x".repeat(72000) + "\n"); },
          },
          budgetLedger: new BackgroundBudgetLedger(stateStore, now), modelCapacity: new ModelCapacityLedger(stateStore, 8, now),
          modelPrice: () => ({ inputPerMTokMicros: 1, outputPerMTokMicros: 1, contextWindow: 180000, maxOutputTokens: 8192 }),
          modelProvider: { ...configureModelBindings(undefined).modelProvider, async complete(request) {
            const { obligations } = JSON.parse(String(request.messages[1]?.content));
            const evidenceId = obligations[0].id;
            const fact = conflict && evidenceId !== "changed-1" ? "false" : "true";
            const decision = { action: "add", title: "Rule", fact, evidenceId };
            return { requestId: evidenceId, content: JSON.stringify({ decisions: [decision] }), finishReason: "stop",
              toolCalls: [], usage: { costMicros: 1 } };
          } },
        });
        const outcome = maintain({ run, changedPaths: ["x"] }, call);
        if (conflict) await expect(outcome).rejects.toThrow(/knowledge_conflicting_fragments/u);
        else expect(await outcome).toBe("completed");
        const saved = (await stateStore.read<KnowledgeCoverage>(coverageKey("ws:formal:" + runId), call))!.value;
        const entries = await wiki.findBySourcePath(saved.scope, "x", call);
        expect(saved.manifest.parts.length).toBeGreaterThan(1);
        expect(entries).toHaveLength(conflict ? 0 : 1);
        if (!conflict) {
          expect(entries[0]?.applicablePaths).toEqual(["x"]);
          expect(entries[0]?.citations.map((ref) => ref.range)).toEqual(
            saved.manifest.parts.map(({ start, end }) => ({ start, end, unit: "bytes" })));
        }
      }
    } finally { await storage.close(); }
  });
}

it("checks every source-bound row ID and derives exactly the same citation as a verbatim quote", async () => {
  const fact = { question: "why", fact: "rule", lineStart: 14, lineEnd: 16 };
  const text = "  a\r\n\r\n\tb";
  const input = { modelRef: "fixture", source, text, firstLine: 14, anchored: true };
  const exact = await extractWikiAuditObligations({ ...input, model: model({ facts: [{ ...fact, quote: text }] }) }, call);
  let lineIds: string[] = [];
  const checked = await extractWikiAuditObligations({ ...input, model: {
    async complete(req) {
      const { lines } = JSON.parse(String(req.messages[1]!.content)) as { lines: [number, string, string][] };
      lineIds = lines.map(row => row[2]);
      return model({ facts: [{ ...fact, lineIds }] }).complete();
    },
  } }, call);
  expect(checked).toEqual(exact);
  const replay = (extra: object, revision = source.revision) => extractWikiAuditObligations({ ...input, source: { ...source, revision },
    model: model({ facts: [{ ...fact, lineIds, ...extra }] }) }, call);
  for (const bad of [{ lineIds: lineIds.slice(1) }, { lineIds: [...lineIds].reverse() }, { lineIds: [lineIds[0], "", lineIds[2]] },
    { quote: "a" }, { lineStart: 15 }, { path: "other" }]) await expect(replay(bad)).rejects.toThrow(/evidence_invalid/u);
  await expect(replay({}, "other")).rejects.toThrow(/evidence_invalid/u);
});
