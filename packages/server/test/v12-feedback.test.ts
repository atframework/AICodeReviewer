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
import { DELIVERY_MEDIA, DIAGRAM_COLLECTION, type DeliveryRecord, type ReviewDiagram } from "@aicr/review";
import { BACKGROUND_MODEL_DEFERRED, parsePluginPlatformConfig, resolveWorkspacePlatformConfig } from "@aicr/runtime";
import { configureModelObservations } from "../src/bootstrap/model-observations.js";
import { DIAGRAM_FEEDBACK, parseDiagramMarker, readDiagramReview } from "../src/workers/diagram-feedback.js";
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
  "      classification_chain: classify", "      application_ids: { github: app, feishu: fs, wecom: wx }",
  "      tenant_ids: { feishu: tenant, wecom: wx }",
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
  async function bind(imProvider: "feishu" | "wecom" = "feishu") {
    const tenantId = imProvider === "feishu" ? "tenant" : "wx";
    const proof = await api.access.change(workspace, { action: "challenge", provider: "github", repositoryId, externalId: "12",
      imProvider, imExternalId: "ou_alice", tenantId }, platform, call);
    if (!proof.imCode || !proof.vcsCode) throw new Error("challenge missing");
    await api.accept(workspace, "github", event("proof-vcs", { text: proof.vcsCode }), call);
    const proofEvent = im("proof-im");
    await api.accept(workspace, imProvider, { ...proofEvent, actor: { ...proofEvent.actor, domain: imProvider }, tenantId, text: proof.imCode }, call);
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

const canRead = async () => true;
const view = (api: ReturnType<typeof fixture>["api"]) => api.diagram.list(workspace, {}, admin, call, canRead);
const runId = "version-one";
const panelId = digestStructured(findings[1]).slice(0, 16);
const submitDiagram = (graph: ReviewDiagram) => ({
  runId: graph.runId, reportId: graph.reportId, digest: graph.digest, findingId: panelId, elementId: "edge",
  requestId: randomUUID(), category: "incorrect", text: "check " + secret,
});
async function attach(db: Db, provider = "github", run = runId, reason?: string) {
  const panels = [2, 1].map((number) => ({
    number, findingId: digestStructured(findings[number - 1]).slice(0, 16), severity: "low" as const, title: "title",
    kind: "flow" as const, nodes: [{ id: "a", label: "entry", kind: "entry" as const },
      { id: "b", label: "end" + number, kind: "function" as const }], risk: "b",
    edges: [{ id: "edge", from: "a", to: "b", label: "call", kind: "call" as const, version: "head" as const }],
    sources: [{ edge: "edge", file: "example.ts", line: number, side: "head" as const, revision: "rev-" + run }],
  }));
  if (run !== runId) {
    for (const panel of panels) panel.number = 4 - panel.number;
    panels[0]!.nodes[1]!.label = "corrected";
  }
  const graph: ReviewDiagram = { workspaceUid: workspace, reportId: "rpt-" + run, runId: run, version: "1",
    panels, digest: digestStructured(panels), totalFindings: 3, incomplete: false };
  const app = provider === "github" ? "app" : provider === "feishu" ? "fs" : "wx";
  const deliveryId = run + ":" + provider;
  const main = {
    workspaceUid: workspace, runId: run, deliveryId, state: "confirmed" as const,
    target: { destination: provider, binding: "live-" + provider, channel: "@aicr/plugin-integration-" + provider,
      externalId: provider === "github" ? "42" : repositoryId, feedbackAppDigest: digestStructured(app), commentTargetKind: "pull_request" },
    receipt: { state: "confirmed", ...imReceiptReference(provider, run === runId ? "r1" : "r2", app, "group") },
    presentation: { part: "body", format: provider === "github" ? "mermaid" : "png",
      diagramDigest: graph.digest, digest: digestStructured([app, graph.digest]), panelIds: [panelId],
      ...(provider === "wecom" && { pendingImage: true }), ...(reason && { reason }) },
  };
  await db.stateStore.commit({ preconditions: [], mutations: [
    { collection: DIAGRAM_COLLECTION, key: run + ":" + graph.reportId, op: "put", value: graph },
    { collection: "timeline_run_meta", key: run, op: "put", value: { workspaceUid: workspace, runId: run } },
    { collection: "review_delivery", key: deliveryId, op: "put", value: main },
  ] }, call);
  return { graph, main };
}

async function diagramRace(first: Db, second: Db) {
  const a = fixture(first), b = fixture(second);
  await a.report();
  const { graph } = await attach(first);
  const before = await readDiagramReview(first.stateStore, repositoryId, graph, "github", "mermaid", call);
  const payload = submitDiagram(graph);
  const [one, two] = await Promise.all([a, b].map(({ api }) => api.diagram.submit(workspace, payload, admin, call, canRead)));
  expect(one).toEqual(two);
  expect(one).toMatchObject({ status: "pending", format: "report", findingId: panelId, elementId: "edge", version: 1 });
  expect(JSON.stringify(one)).not.toContain(secret);
  const review = { id: one!.id, expectedVersion: 1, action: "confirm", scope: "relation", reason: secret };
  const decisions = await Promise.allSettled([a, b].map(({ api }) => api.diagram.resolve(workspace, review, admin, call, canRead)));
  expect(decisions.filter((d) => d.status === "fulfilled")).toHaveLength(1);
  expect(decisions.find((d) => d.status === "rejected")).toMatchObject({ reason: { code: ErrorCode.Conflict } });
  expect(before).toMatchObject({ suspended: false, excluded: [] });
  await expect(second.stateStore.commit({ preconditions: before.preconditions, mutations: [] }, call))
    .rejects.toMatchObject({ code: ErrorCode.Conflict });
  const after = await readDiagramReview(second.stateStore, repositoryId, graph, "wecom", "ascii", call);
  expect(after).toMatchObject({ suspended: false, excluded: [panelId] });
  expect(after.revision).not.toBe(before.revision);
  const again = { ...graph, panels: graph.panels.map((panel) => ({
    ...panel, number: panel.number + 10, findingId: "other-" + panel.number,
    sources: panel.sources.map((source) => ({ ...source, revision: "other" })),
  })) };
  expect(await readDiagramReview(first.stateStore, repositoryId, again, "wecom", "png", call)).toMatchObject({ excluded: ["other-2"] });
  expect(await readDiagramReview(first.stateStore, "other/repo", graph, "github", "mermaid", call)).toEqual(
    expect.objectContaining({ excluded: [], suspended: false }));
  expect(JSON.stringify(await first.stateStore.scan({ collection: DIAGRAM_FEEDBACK }, call))).not.toContain(secret);
  const correct = { id: one!.id, expectedVersion: 2, action: "correct", reason: "corrected", correctedRunId: "fixed" };
  await a.report("fixed");
  await attach(first, "github", "fixed");
  await b.api.diagram.resolve(workspace, correct, admin, call, canRead);
  const restored = await readDiagramReview(first.stateStore, repositoryId, graph, "github", "mermaid", call);
  expect(restored).toMatchObject({ excluded: [], suspended: false });
  expect(restored.revision).not.toBe(before.revision);
  expect(restored.revision).not.toBe(after.revision);
  expect((await view(a.api)).summary).toMatchObject({ active: 1, diagrams: 1, confirmed: 0, corrected: 1 });
  expect((await first.stateStore.scan({ collection: "admin_audit_events" }, call)).items).toHaveLength(2);
  expect((await a.list()).summary).toMatchObject({ messages: 0, sampleSize: 0, classificationCalls: 0 });
}

describe("diagram feedback", () => {
  it("fences concurrent confirmations, preserves decisions across renumbering and forces a fresh receipt after correction", async () => {
    const root = resolve("build/tmp");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "diagram-feedback-"));
    const dbPath = join(dir, "state.sqlite");
    const a = createSqliteStorageBundle({ now: Date.now, dbPath });
    const b = createSqliteStorageBundle({ now: Date.now, dbPath });
    try { await diagramRace(a, b); }
    finally {
      a.close(); b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!process.env.AICR_PG_TEST_URL)("fences diagram confirmations on independent PostgreSQL replicas", async () => {
    const options = { now: Date.now, namespace: "diagram-feedback-" + randomUUID(), connectionString: process.env.AICR_PG_TEST_URL! };
    const a = createPostgresStorageBundle(options), b = createPostgresStorageBundle(options);
    try { await a.ensureSchema(); await diagramRace(a, b); }
    finally { await Promise.all([a.close(), b.close()]); }
  });

  it("checks report read access, submission permission, server-owned elements, retention and review role", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { report, api } = fixture(db);
      await report();
      const { graph } = await attach(db);
      const payload = submitDiagram(graph);
      const viewer = { ...admin, scopes: ["workspace_viewer", "workspace:team"] };
      const writer = { ...viewer, scopes: [...viewer.scopes, "feedback:write"] };
      const refuse = async () => false;
      const reject = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ code: ErrorCode.Denied });
      await reject(api.diagram.submit(workspace, payload, viewer, call, canRead));
      await reject(api.diagram.submit(workspace, payload, writer, call, refuse));
      await reject(api.diagram.submit(workspace, payload, { ...writer, expiresAt: 0 }, call, canRead));
      await reject(api.diagram.submit(workspace, { ...payload, digest: digestStructured("other") }, admin, call, canRead));
      for (const extra of [{ file: "private" }, { elementId: "missing" }, { findingId }]) {
        await expect(api.diagram.submit(workspace, { ...payload, ...extra }, writer, call, canRead))
          .rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      }
      const item = await api.diagram.submit(workspace, payload, writer, call, canRead);
      const decision = { id: item.id, expectedVersion: item.version, action: "dismiss", reason: "ok" };
      expect((await api.diagram.list(workspace, {}, writer, call, refuse)).items).toEqual([]);
      expect(await api.diagram.list(workspace, {}, writer, call, canRead)).toMatchObject({ canSubmit: true, canReview: false });
      await reject(api.diagram.resolve(workspace, decision, writer, call, canRead));
      await reject(api.diagram.resolve(workspace, decision, admin, call, refuse));
      await db.stateStore.commit({ preconditions: [], mutations: [{ collection: "timeline_run_meta", key: runId,
        op: "put", value: { workspaceUid: workspace, expiresAt: 0 } }] }, call);
      expect((await view(api)).items).toEqual([]);
      await reject(api.diagram.resolve(workspace, decision, admin, call, canRead));
      await reject(api.diagram.submit(workspace, payload, admin, call, canRead));
    } finally { db.close(); }
  });

  it("routes only explicit author text, keeps the original finding numbers and records unresolved markers separately", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, state, list } = fixture(db);
      await report(); await attach(db);
      for (const text of ["> 图示有误 #2", "~~~\n图示有误 #2\n~~~", "图注：图示有误 #2", "第 2 条是误报"]) {
        expect(parseDiagramMarker(text)).toBeUndefined();
      }
      expect(parseDiagramMarker("图示有误 #2 和第 3 条")).not.toHaveProperty("number");
      expect(parseDiagramMarker("图示有误 需要调整图形")).not.toHaveProperty("whole");
      const texts = ["图示有误 #2 并发\n> #1", "关系不完整 #1", "图示有误 #1 #2", "关系不完整 整图"];
      for (const [index, text] of texts.entries()) {
        const original = event(String(index), { text });
        await api.accept(workspace, "github", original, call);
        expect((await api.accept(workspace, "github", original, call)).reasonCode).toBe("deduplicated");
      }
      expect(await api.processNext("worker", system)).toMatchObject({ processed: false });
      expect((await list()).summary).toMatchObject({ messages: 0, classificationCalls: 0 });
      expect(state.calls).toBe(0);
      const { summary, items } = await view(api);
      expect(summary).toMatchObject({ active: 2, diagrams: 1, pending: 2, unresolved: 2,
        unresolvedReasons: { panel_not_shown: 1, ambiguous_panel: 1 } });
      const located = items.find(({ findingId }) => findingId === panelId)!;
      expect(located).toMatchObject({ category: "incorrect", provider: "github", format: "mermaid", panelIds: [panelId] });
      state.permission = "none";
      expect((await view(api)).items).toEqual([]);
      await expect(api.diagram.resolve(workspace, { id: located.id, expectedVersion: located.version,
        action: "confirm", scope: "relation", reason: "bad" }, admin, call, canRead)).rejects.toMatchObject({ code: ErrorCode.Denied });
    } finally { db.close(); }
  });

  it("replaces old opinions atomically across types, including a classifier already in flight", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, state, list } = fixture(db);
      await report(); await attach(db);
      const edit = (sourceEventId: string, at: number, text: string) =>
        api.accept(workspace, "github", event("single", { sourceEventId, at, action: "edit", text }), call);
      const marker = "关系不完整 #2";
      await api.accept(workspace, "github", event("single"), call);
      await edit("diagram", 2001, marker);
      expect(await api.processNext("worker", system)).toEqual({ processed: true });
      expect(state.calls).toBe(0);
      expect((await view(api)).summary.active).toBe(1);
      expect((await list()).summary.messages).toBe(0);
      await edit("ordinary", 2002, "第 2 条误报");
      expect((await view(api)).summary.active).toBe(0);
      state.beforeReply = async () => { await edit("later", 2010, marker); };
      expect(await api.processNext("worker", system)).toEqual({ processed: true });
      expect(state.calls).toBe(1);
      expect((await list()).summary).toMatchObject({ messages: 0, sampleSize: 0, classificationCalls: 1 });
      expect((await edit("stale", 2003, "第 2 条误报")).reasonCode).toBe("deduplicated");
      const other = event("single", { sourceEventId: "other", at: 2011, action: "edit", text: "第 2 条误报" });
      expect((await api.accept(workspace, "github", { ...other, actor: { ...other.actor, externalId: "24" } }, call))
        .reasonCode).toBe("feedback_unauthorized");
      expect((await view(api)).summary.active).toBe(1);
      await api.accept(workspace, "github", event("single", { sourceEventId: "gone", at: 2012, action: "withdraw" }), call);
      await edit("too-late", 2020, marker);
      expect((await view(api)).summary.active).toBe(0);
      expect((await list()).summary.messages).toBe(0);
    } finally { db.close(); }
  });

  it("keeps layout decisions after withdrawal until an authorized revocation, without blocking other formats", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, bind } = fixture(db);
      await report(); await bind();
      const { graph } = await attach(db, "feishu");
      const message = { ...im("feedback"), text: "图示有误 整图" };
      await api.accept(workspace, "feishu", message, call);
      const active = (await view(api)).items[0]!;
      await api.diagram.resolve(workspace, { id: active.id, expectedVersion: 1, action: "confirm", scope: "layout", reason: "clipped" },
        admin, call, canRead);
      await api.accept(workspace, "feishu", { ...im("feedback"), action: "withdraw", actorFromOriginal: true,
        sourceEventId: "recall", at: 2012 }, call);
      const { summary, items: [item] } = await view(api);
      expect(summary).toMatchObject({ active: 0, confirmed: 1 });
      expect(item).toMatchObject({ status: "confirmed", withdrawn: true, text: "" });
      const state = () => readDiagramReview(db.stateStore, repositoryId, graph, "@aicr/plugin-integration-feishu", "png", call);
      expect((await state()).suspended).toBe(true);
      expect((await readDiagramReview(db.stateStore, repositoryId, graph, "feishu", "ascii", call)).suspended).toBe(false);
      expect((await readDiagramReview(db.stateStore, repositoryId, graph, "wecom", "png", call)).suspended).toBe(false);
      await api.diagram.resolve(workspace, { id: item!.id, expectedVersion: item!.version, action: "revoke", reason: "reconsider" },
        admin, call, canRead);
      expect((await state()).suspended).toBe(false);
    } finally { db.close(); }
  });

  it("pins the direct IM parent, never using an upload, quote, cross-chat reply or omitted attachment", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, bind, list } = fixture(db);
      await report(); await bind();
      const { main } = await attach(db, "feishu");
      await report("later"); await attach(db, "feishu", "later", "diagram_unchanged");
      const media = { ...main, presentation: { ...main.presentation, part: "upload" },
        receipt: { state: "confirmed", ...imReceiptReference("feishu", "upload", "fs", "group") } };
      await db.stateStore.commit({ preconditions: [], mutations: [
        { collection: DELIVERY_MEDIA, key: main.deliveryId + ":upload", op: "put", value: media },
      ] }, call);
      const variants = [{ chatId: "other" }, { replyToId: "upload" }, { replyToId: "r2" }, { tenantId: "other" }, {}];
      for (const [i, variant] of variants.entries()) {
        await api.accept(workspace, "feishu", { ...im("variant-" + i), text: "图示有误 #2", ...variant }, call);
      }
      const { summary, items } = await view(api);
      expect(summary).toMatchObject({ active: 1, pending: 1, unresolvedReasons: { diagram_not_shown: 1 } });
      expect(items.find(({ status }) => status === "pending")).toMatchObject({ runId, reportId, findingId: panelId });
      expect((await api.diagram.list(workspace, { runId: "later" }, admin, call, canRead)).summary.active).toBe(0);
      expect((await list()).summary.messages).toBe(0);
    } finally { db.close(); }
  });

  it("accepts WeCom PNG feedback only after both the main message and matching image were confirmed", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try {
      const { api, report, bind } = fixture(db);
      await report(); await bind("wecom");
      const { main } = await attach(db, "wecom");
      const send = (id: string, replyToId = "r1") => api.accept(workspace, "wecom", { ...im(id), tenantId: "wx",
        actor: { ...im(id).actor, domain: "wecom" }, replyToId, text: "图示有误 #2" }, call);
      const image = (digest: string) => db.stateStore.commit({ preconditions: [], mutations: [
        { collection: DELIVERY_MEDIA, key: main.deliveryId + ":image", op: "put", value: {
          ...main, presentation: { ...main.presentation, part: "image", pendingImage: false, digest },
          receipt: { state: "confirmed", ...imReceiptReference("wecom", "image", "wx", "group") },
        } },
      ] }, call);
      await send("before"); await image("old"); await send("mismatched");
      await image(main.presentation.digest);
      await send("wrong-parent", "image"); await send("valid");
      const { summary, items } = await view(api);
      expect(summary).toMatchObject({ active: 1, unresolvedReasons: { image_unconfirmed: 2 } });
      expect(items.find(({ status }) => status === "pending")).toMatchObject({ provider: "wecom", format: "png", findingId: panelId });
      const delivery = await db.stateStore.read<DeliveryRecord>({ collection: "review_delivery", key: main.deliveryId }, call);
      await db.stateStore.commit({ preconditions: [], mutations: [{ collection: "review_delivery", key: main.deliveryId, op: "put",
        value: { ...delivery!.value, state: "unknown" } }] }, call);
      expect((await view(api)).summary.active).toBe(0);
    } finally { db.close(); }
  });
});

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
