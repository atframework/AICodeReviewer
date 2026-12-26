import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createSdkError, digestStructured, ErrorCode, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { InboundFeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import { imReceiptReference, reportAnchor } from "@aicr/plugin-sdk/contracts/output";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { BACKGROUND_MODEL_DEFERRED, parsePluginPlatformConfig, resolveWorkspacePlatformConfig } from "@aicr/runtime";
import { configureModelObservations } from "../src/bootstrap/model-observations.js";
import { configureReviewFeedback } from "../src/workers/review-feedback.js";

const workspace = "team" as WorkspaceUid;
const call = createTestCall({ fence: 0, scope: createTestScope({ workspaceUid: workspace, workspaceId: "team" as WorkspaceId }) });
const system = createTestCall({ scope: createTestScope({ workspaceId: "system" as WorkspaceId }) });
const admin: Principal = { domain: "local", externalId: "ops", authStrength: "password", scopes: ["workspace_admin", "workspace:team"] };
const platform: Principal = { ...admin, scopes: ["platform_admin"] };
const repositoryId = "org/repo";
const reportId = "rpt-version-one";
const secret = "ghp_" + "q".repeat(32);
const findings = [1, 2, 3].map((line) => ({ line, file: "file", title: "title-" + line }));
const findingId = digestStructured(findings[2]).slice(0, 16);
const config = parsePluginPlatformConfig([
  "plugin_platform:", '  schema_version: "1.0.0"', "  defaults:", "    feedback:",
  "      classification_chain: classify", "      application_ids: { github: app, feishu: fs }",
  "      tenant_ids: { feishu: tenant }",
  "      authorized_members:", '        github: { "12": alice, "24": bob }', "        feishu: { ou_alice: alice }",
].join("\n"));
type Db = { stateStore: StateStore; queue: Queue };
const event = (id: string, extra: Partial<InboundFeedbackEvent> = {}): InboundFeedbackEvent => ({
  messageId: id, sourceEventId: id, text: "第 3 条没问题 " + secret, at: 2000,
  actor: { domain: "github", externalId: "12", authStrength: "signature", scopes: ["feedback:write"] },
  repositoryId, targetKind: "pull_request", targetId: "42", externalObjectId: "42", action: "comment", ...extra,
});
const im = (id: string): InboundFeedbackEvent => ({
  messageId: id, sourceEventId: id, chatId: "group", replyToId: "r1", externalObjectId: "r1", text: "#3 误报",
  actor: { domain: "feishu", externalId: "ou_alice", authStrength: "signature", scopes: ["feedback:write"] },
  action: "comment", at: 2001, tenantId: "tenant",
});

function fixture(db: Db) {
  const observations = configureModelObservations({ store: db.stateStore, now: Date.now });
  const state = {
    calls: 0, allowed: true, budget: true, model: true, prompts: [] as string[], beforeReply: async () => {},
    revision: "initial", refresh: async () => {}, failFirst: false,
    duringSendCheck: async () => {}, checkingDispatch: false,
    result: { category: "false_positive", confidence: 0.8, reason: "verified " + secret } as Record<string, unknown>,
    config: resolveWorkspacePlatformConfig(config, workspace),
    permission: "write" as "write" | "read" | "none" | "unknown",
  };
  const api = configureReviewFeedback({
    stateStore: db.stateStore, queue: db.queue, now: Date.now,
    refreshConfig: async () => state.refresh(),
    bindingRevision: () => state.revision,
    assertBindingRevision(_, revision) {
      if (revision !== state.revision) throw createSdkError(ErrorCode.Denied, "errors.review_model_bindings_changed");
    },
    async classificationUsage(uid, from, to, scope, runId) {
      const rows = await observations.window([uid], from, to - 1, scope);
      return rows.filter((row) => row.dimension === "feedback_classification" && (!runId || row.runId === runId))
        .map((row) => row.usage);
    },
    resolveConfig: () => state.config,
    authorizeRepository: (_, _provider, repo) => state.allowed && repo === repositoryId,
    currentFeedbackTarget: (_, destination, binding) => binding === "live-" + destination,
    repositories: () => [{ provider: "github", repositoryId, instance: "https://forge.invalid",
      async permission(id) {
        if (state.checkingDispatch) await state.duringSendCheck();
        return id === "12" || id === "24" ? state.permission : "none";
      } }],
    classificationModel: (_, before) => !state.model ? undefined : {
      async complete(request, current) {
        state.checkingDispatch = true;
        try { await before(current); } finally { state.checkingDispatch = false; }
        if (!state.budget) throw createSdkError(ErrorCode.QuotaExceeded, BACKGROUND_MODEL_DEFERRED);
        state.calls++;
        state.prompts.push(JSON.stringify(request));
        const record = (success: boolean) => observations.record({
          ...request.attribution!, workspaceUid: workspace, physicalCallId: randomUUID(), startedAt: Date.now(),
          executedBinding: "alias", executedProvider: "gateway", executedModel: "actual-model", modelSource: "gateway",
          reasoningEffort: null, maxOutputTokens: null, latencyMs: 1, success, continuation: false, truncated: false,
          ...(success ? { usage: { costMicros: 7 } } : { error: "transport_error" }),
        }, current);
        if (state.failFirst) {
          await record(false);
          await before(current);
        }
        await record(true);
        await state.beforeReply();
        return {
          requestId: randomUUID(), executedModel: "actual-model", toolCalls: [], finishReason: "stop",
          content: JSON.stringify(state.result), usage: { costMicros: 7 },
        };
      },
    },
  });
  async function report(runId = "version-one", confirmed = true, withProof = true, findingIds?: string[]) {
    const run = {
      workspaceUid: workspace, runId, status: "completed", intent: { repositoryId, targetKind: "pull_request", targetId: "42",
        action: "review", headRef: "rev-" + runId, payloadDigest: runId, workspaceId: workspace, sourceInstanceId: "fixture", sourceEventId: runId },
      report: { runId, reportId: "rpt-" + runId, revision: "rev-" + runId, committedAt: runId === "version-one" ? 1000 : 1500,
        summary: "fixture", totalCostMicros: 121, totalInputTokens: 10, totalOutputTokens: 10, currency: "USD",
        ...(findingIds ? { findingIds } : {}),
        findings: (runId === "version-one" ? findings : [...findings].reverse())
          .map((entry) => ({ ...entry, description: "fixture", severity: "low" as const })) },
    } satisfies Parameters<typeof api.indexReport>[0];
    await db.stateStore.commit({
      preconditions: [], mutations: [
        ...api.indexReport(run),
        ...["github", "feishu"].map((provider) => ({
          collection: "review_delivery", key: runId + ":" + provider, op: "put" as const,
          value: {
            workspaceUid: workspace, runId, state: confirmed ? "confirmed" : "unknown",
            target: { destination: provider, binding: "live-" + provider,
              channel: "@aicr/plugin-integration-" + provider, externalId: provider === "github" ? "42" : repositoryId,
              feedbackAppDigest: digestStructured(provider === "github" ? "app" : "fs"), commentTargetKind: "pull_request" },
            receipt: { state: "confirmed", ...imReceiptReference(provider, runId === "version-one" ? "r1" : "r2",
              withProof ? "fs" : undefined, "group") },
          },
        })),
      ],
    }, call);
  }
  async function submit(value: InboundFeedbackEvent) {
    await api.accept(workspace, value.actor.domain, value, call);
    await api.processNext("worker", system);
  }
  const list = () => api.list(workspace, {}, call);
  async function bind() {
    const proof = await api.access.change(workspace, { action: "challenge", provider: "github", repositoryId, externalId: "12",
      imProvider: "feishu", imExternalId: "ou_alice", tenantId: "tenant" }, platform, call);
    if (!proof.imCode || !proof.vcsCode) throw new Error("challenge missing");
    await api.accept(workspace, "github", event("proof-vcs", { text: proof.vcsCode }), call);
    await api.accept(workspace, "feishu", { ...im("proof-im"), text: proof.imCode }, call);
    expect((await api.access.view(workspace, platform, call)).bindings).toHaveLength(1);
  }
  return { api, state, report, submit, list, bind };
}

async function race(first: Db, second: Db) {
  const a = fixture(first);
  const b = fixture(second);
  a.state.result.confidence = b.state.result.confidence = 0.79;
  await a.report();
  const accept = (service: typeof a) => service.api.accept(workspace, "github", event("same"), call);
  const receipts = await Promise.all([accept(a), accept(b)]);
  expect(receipts.map((r) => r.reasonCode).sort()).toEqual(["deduplicated", "feedback_accepted"]);
  await Promise.all([a.api.processNext("one", system), b.api.processNext("two", system)]);
  expect(a.state.calls + b.state.calls).toBe(1);
  const { items, summary } = await b.list();
  expect(summary).toMatchObject({ needsReview: 1, sampleSize: 0, falsePositiveRate: null, costPerConfirmedMicros: null });
  expect(items[0]).toMatchObject({ model: "actual-model", findingId, status: "needs_review", confidence: 0.79 });
  const correction = { id: items[0]!.id, action: "correct", expectedVersion: items[0]!.version, category: "confirmed" };
  await expect(b.api.resolve(workspace, correction, { ...admin, scopes: ["workspace_viewer", "workspace:team"] }, call))
    .rejects.toMatchObject({ code: ErrorCode.Denied });
  const attempts = await Promise.allSettled([a.api.resolve(workspace, correction, admin, call), b.api.resolve(workspace, correction, admin, call)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: ErrorCode.Conflict } });
  const audit = await first.stateStore.scan({ collection: "admin_audit_events" }, call);
  expect(audit.items.map((entry) => entry.value)).toMatchObject([{ type: "feedback", action: "correct", target: correction.id }]);
  const final = await b.list();
  expect(final.items[0]).toMatchObject({ category: "confirmed", originalCategory: "false_positive", status: "reviewed" });
  expect(final.summary).toMatchObject({ classificationAccuracy: 0, classificationSamples: 1, classificationCostMicros: 7, corrections: 1, correctionRate: 1,
    sampleSize: 1, confirmed: 1, confirmationRate: 1, costPerConfirmedMicros: 121 });
}

describe("B4 developer feedback", () => {
  it("uses the IDs committed with the report and refuses an ambiguous legacy receipt", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { report, submit, list } = fixture(db);
      const ids = ["1111111111111111", "2222222222222222", "3333333333333333"];
      await report("version-one", true, true, ids);
      await submit(event("confirmed-id"));
      expect((await list()).items[0]?.findingId).toBe(ids[2]);
      await report("version-two", true, true, [ids[2]!, ids[1]!, ids[2]!]);
      await submit(event("ambiguous-id", { at: 3100 }));
      expect((await list()).items[0]?.status).toBe("unresolved");
    } finally { db.close(); }
  });

  it("pins the workspace binding catalog on receipt and refreshes before dispatch and after a reply", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { state, report, submit, list } = fixture(db);
      await report();
      state.refresh = async () => { state.revision = "swapped-before-send"; };
      await submit(event("before"));
      expect(state.calls).toBe(0);
      state.refresh = async () => { if (state.calls > 0) state.revision = "swapped-in-flight"; };
      await submit(event("during"));
      expect(state.calls).toBe(1);
      const view = await list();
      expect(view.summary).toMatchObject({ sampleSize: 0, classificationCalls: 1, classificationCostMicros: 7 });
      expect(view.items.map(({ status, text }) => ({ status, text }))).toEqual(Array(2).fill({ status: "unauthorized", text: "" }));
    } finally { db.close(); }
  });

  it("charges retries, edits, failures and recalls by physical send separately from active opinions", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, state, report, submit, list } = fixture(db);
      await report();
      state.failFirst = true;
      await submit(event("cost"));
      state.failFirst = false;
      await submit(event("cost", { action: "edit", sourceEventId: "edit", at: 3000 }));
      await submit(event("cost", { action: "withdraw", sourceEventId: "recall", at: 4000 }));
      expect((await list()).summary).toMatchObject({ sampleSize: 0, classificationCalls: 3,
        classificationUnknownCostCalls: 1, classificationKnownCostMicros: 14, classificationCostMicros: null });
      expect((await api.list(workspace, { runId: "version-one" }, call)).summary.classificationCalls).toBe(3);
      expect((await api.list(workspace, { to: 5000 }, call)).summary.classificationCalls).toBe(0);
    } finally { db.close(); }
  });
  it("requires the original application, chat, repository and direct parent even with a valid report number", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { report, state, submit, list } = fixture(db);
      const text = reportAnchor(reportId) + " #3 wrong";
      await report("version-one", true, false);
      await submit({ ...im("missing-proof"), text });
      await report();
      await submit({ ...im("other-group"), text, chatId: "elsewhere" });
      await submit({ ...im("wrong-parent"), text, replyToId: "other" });
      await submit({ ...im("anchor"), text, replyToId: reportAnchor(reportId) });
      const { replyToId: _parent, ...orphan } = im("no-parent");
      await submit({ ...orphan, text });
      expect((await list()).items.map((item) => item.status)).toEqual(Array(5).fill("unresolved"));
      state.config = { ...state.config, feedback: { ...state.config.feedback, application_ids: { feishu: "new", github: "new" } } };
      await submit({ ...im("new-app"), text });
      await submit(event("new-mention", { text }));
      expect(state.calls).toBe(0);
      expect((await list()).items.map((item) => item.status)).toEqual(["unresolved", "unresolved"]);
    } finally { db.close(); }
  });

  it("permits a newer edit after removing a mention while a deleted message stays withdrawn", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { report, submit, list, state } = fixture(db);
      await report();
      const update = (at: number, action: "edit" | "withdraw", removed = false) =>
        submit(event("message", { sourceEventId: action + at, at, action, ...(removed ? { mentionRemoved: true } : {}) }));
      await submit(event("message"));
      await update(2300, "withdraw", true);
      await update(2200, "edit");
      expect((await list()).summary.sampleSize).toBe(0);
      await update(2400, "edit");
      expect((await list()).summary.falsePositive).toBe(1);
      await update(2500, "withdraw");
      await update(2600, "edit");
      expect((await list()).summary.sampleSize).toBe(0);
      expect(state.calls).toBe(2);
    } finally { db.close(); }
  });
  it("deduplicates independent SQLite replicas, classifies once and fences conflicting corrections", async () => {
    const root = resolve("build/tmp");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "v12-feedback-"));
    const dbPath = join(dir, "state.sqlite");
    const a = createSqliteStorageBundle({ now: Date.now, dbPath });
    const b = createSqliteStorageBundle({ now: Date.now, dbPath });
    try {
      await race(a, b);
    } finally {
      a.close();
      b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!process.env.AICR_PG_TEST_URL)("deduplicates and fences independent PostgreSQL replicas", async () => {
    const options = { now: Date.now, namespace: "feedback-" + randomUUID(), connectionString: process.env.AICR_PG_TEST_URL! };
    const a = createPostgresStorageBundle(options);
    const b = createPostgresStorageBundle(options);
    try {
      await a.ensureSchema();
      await race(a, b);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("merges channels, separates disputes and recalculates on recall, edit and older delivery", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { state, report, submit, list, api, bind } = fixture(db);
      await report();
      await bind();
      await submit(event("one"));
      await submit(im("two"));
      expect((await list()).summary).toMatchObject({ findings: 3, independentOpinions: 1, withFeedback: 1, falsePositive: 1, messages: 2, coverage: 1 / 3 });
      expect(state.prompts[0]).toContain("title-3");
      expect(state.prompts[0]).not.toContain("title-1");
      expect(state.prompts[0]).not.toContain(secret);
      expect(JSON.stringify(await list())).not.toContain(secret);
      state.result.category = "confirmed";
      await submit(event("one", { action: "edit", sourceEventId: "edit", at: 2003, text: "第3条确实有问题" }));
      const dispute = await list();
      expect(dispute.summary).toMatchObject({ disputed: 1, sampleSize: 0, confirmationRate: null, unanswered: 2 });
      expect(dispute.items.every((item) => item.disputed)).toBe(true);
      await submit({ ...im("two"), action: "withdraw", sourceEventId: "removed", actorFromOriginal: true, at: 2004 });
      await submit({ ...im("two"), sourceEventId: "late" });
      expect((await list()).summary).toMatchObject({ confirmed: 1, disputed: 0, sampleSize: 1 });
      expect((await api.outcomes(workspace, {}, call)).find((item) => item.findingId === findingId)?.category).toBe("confirmed");
      state.result.category = "fixed";
      await submit(event("fixed"));
      expect((await list()).summary).toMatchObject({ confirmed: 1, fixed: 1, sampleSize: 1, withFeedback: 1 });
      expect(state.calls).toBe(4);
    } finally { db.close(); }
  });

  it("uses only a unique confirmed report version and resolves positions against that report's ordering", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { state, report, submit, list, api } = fixture(db);
      await report("version-one", false);
      await submit(event("unknown"));
      expect((await list()).items[0]?.status).toBe("unresolved");
      await report();
      await report("version-two");
      await submit(event("ambiguous"));
      expect(state.calls).toBe(0);
      await submit(event("explicit", { text: reportAnchor(reportId) + " 第3条是误报" }));
      const first = await api.list(workspace, { from: 1000, to: 1500 }, call);
      expect(first.items).toHaveLength(1);
      expect(first.items[0]).toMatchObject({ reportId, findingId, runId: "version-one" });
      state.result = { category: "missed", rootCause: "missing unlock", confidence: 1, reason: "new issue" };
      for (const id of ["leak-1", "leak-2"]) await submit(event(id, { text: reportAnchor(reportId) + " missed unlock" }));
      expect((await list()).summary).toMatchObject({ missed: 1, missedSamples: 1, missedRate: 1, sampleSize: 1 });
      const page = await api.list(workspace, { limit: 2 }, call);
      if (!page.next) throw new Error("feedback cursor missing");
      const next = await api.list(workspace, { cursor: page.next, limit: 3 }, call);
      expect(new Set([...page.items, ...next.items].map((item) => item.id)).size).toBe(5);
    } finally { db.close(); }
  });

  it("rechecks membership and repository authorization, ignores revoked and stale in-flight opinions", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { state, report, submit, list, api } = fixture(db);
      await report();
      await expect(api.list("outside" as WorkspaceUid, {}, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
      await submit(event("forged", { actor: { ...event("forged").actor, externalId: "stranger" } }));
      expect((await list()).items[0]).toMatchObject({ status: "unauthorized", text: "" });
      expect(state.calls).toBe(0);
      state.beforeReply = async () => { state.allowed = false; };
      await submit(event("revoked"));
      expect((await list()).summary.sampleSize).toBe(0);
      state.allowed = true;
      state.beforeReply = async () => {
        await api.accept(workspace, "github", event("race", { action: "withdraw", sourceEventId: "out", at: 2500 }), call);
      };
      await submit(event("race"));
      expect((await list()).items.some(({ status }) => status === "withdrawn")).toBe(true);
      expect((await list()).summary.sampleSize).toBe(0);
    } finally { db.close(); }
  });

  it("keeps deferred budget, model failures and ordinary discussion out of quality denominators", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { state, report, submit, list } = fixture(db);
      await report();
      state.budget = false;
      await submit(event("budget"));
      state.budget = true;
      state.model = false;
      await submit(event("missing"));
      state.model = true;
      state.result = { category: "comment", reason: "ack", confidence: 1 };
      await submit(event("discussion"));
      const result = await list();
      expect(result.items.map(({ status }) => status).sort()).toEqual(["budget_deferred", "classified", "model_failed"]);
      expect(result.summary).toMatchObject({ withFeedback: 0, sampleSize: 0, confirmed: 0, costPerConfirmedMicros: null });
    } finally { db.close(); }
  });

  it("excludes historical mappings, unavailable permissions, revoked members and unlinked identities", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, submit, state, list, bind } = fixture(db);
      await report();
      state.permission = "read";
      await submit(event("old-map"));
      await submit(im("unbound"));
      expect(state.calls).toBe(0);
      expect((await list()).items.map((i) => i.status)).toEqual(["unauthorized", "unauthorized"]);
      state.permission = "unknown";
      await submit(event("lookup-down"));
      expect(state.calls).toBe(0);
      expect((await list()).items.find((i) => i.status === "pending_permission")).toMatchObject({ text: "", reason: "permission_unavailable" });
      state.permission = "write";
      await api.accept(workspace, "github", event("queued"), call);
      state.permission = "none";
      await api.processNext("worker", system);
      expect(state.calls).toBe(0);
      state.permission = "write";
      await bind();
      await submit(im("valid"));
      expect((await list()).summary.falsePositive).toBe(1);
      const link = (await api.access.view(workspace, platform, call)).bindings[0]!;
      state.beforeReply = async () => {
        await api.access.change(workspace, { action: "unlink", id: link.id, expectedVersion: link.version }, platform, call);
      };
      await submit(im("during"));
      expect(state.calls).toBe(2);
      expect((await list()).summary.sampleSize).toBe(0);
      // Re-binding the same external ID does not revive old replies.
      await bind();
      expect((await list()).summary.sampleSize).toBe(0);
    } finally { db.close(); }
  });

  it("sends nothing when a second replica unlinks an account during the final repository check", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, bind, state, submit, list } = fixture(db);
      const replica = fixture(db);
      await report();
      await bind();
      const link = (await api.access.view(workspace, platform, call)).bindings[0]!;
      state.duringSendCheck = async () => {
        await replica.api.access.change(workspace, { action: "unlink", id: link.id, expectedVersion: link.version }, platform, call);
      };
      await submit(im("revoke-before-send"));
      expect(state.calls).toBe(0);
      expect((await list()).summary.sampleSize).toBe(0);
      expect((await replica.api.access.view(workspace, platform, call)).bindings).toHaveLength(0);
    } finally { db.close(); }
  });

  it("removes a read exception after dispatch and rejects a stale moderation decision", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, submit, state, list } = fixture(db);
      await report();
      state.permission = "read";
      await api.access.change(workspace, { action: "grant", provider: "github", repositoryId, externalId: "12",
        expiresAt: Date.now() + 60_000, reason: "project reviewer" }, admin, call);
      const grant = (await api.access.view(workspace, admin, call)).grants[0]!;
      state.result.confidence = 0.79;
      await submit(event("low"));
      const pending = (await list()).items[0]!;
      expect(pending.status).toBe("needs_review");
      state.beforeReply = async () => {
        await api.access.change(workspace, { action: "revoke", id: grant.id, expectedVersion: grant.version }, admin, call);
      };
      await submit(event("during"));
      await expect(api.resolve(workspace, { action: "confirm", id: pending.id, expectedVersion: pending.version }, admin, call))
        .rejects.toMatchObject({ code: ErrorCode.Denied });
      expect((await list()).summary).toMatchObject({ sampleSize: 0, needsReview: 0 });
    } finally { db.close(); }
  });
});
