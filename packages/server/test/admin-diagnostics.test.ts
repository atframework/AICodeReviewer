import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ErrorCode } from "@aicr/plugin-sdk";
import type { AdminIssueSignal } from "@aicr/plugin-sdk/browser";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { configureDiagnostics } from "../src/bootstrap/diagnostics.js";

const call = createTestCall();
const query = { authorizedWorkspaces: ["payments"], workspace: "all" };
const signal: AdminIssueSignal = {
  workspaceUid: "payments", category: "model", eventId: "ev-1", reasonCode: "model.rate_limit",
  stage: "dispatch", buildVersion: "1.2.1", runId: "run-1", model: "alias", at: 1000,
};

async function race(first: StateStore, second: StateStore) {
  const a = configureDiagnostics({ stateStore: first, now: () => 2020 });
  const b = configureDiagnostics({ stateStore: second, now: () => 2020 });
  const emitters = [a, b, a, b, a, b];
  await Promise.all(emitters.map((svc, index) => svc.recordIssue({
    ...signal, eventId: "evt-" + index % 3, runId: "run-" + index % 3, model: "model-" + index % 3, at: 1000 + index % 3,
  }, createTestCall({ fence: index + 1 }))));
  const result = await a.listIssues(query, call);
  expect(result.total).toBe(1);
  const card = result.items[0]!;
  expect(card).toMatchObject({ count: 3, firstAt: 1000, lastAt: 1002, status: "open", version: 3 });
  expect(new Set(card.runIds)).toEqual(new Set(["run-0", "run-1", "run-2"]));
  expect(new Set(card.models)).toEqual(new Set(["model-0", "model-1", "model-2"]));
  const lookup = { cardId: card.cardId, authorizedWorkspaces: ["payments"] };
  const fix = { ...lookup, actor: "local:ops", action: "resolve" as const, verifiedVersion: "1.2.9",
    version: card.version, note: "Changed pool handling", verification: "replayed response" };
  const attempts = await Promise.allSettled([a.updateIssue(fix, call), b.updateIssue(fix, call)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: ErrorCode.Conflict } });
  const late = await b.recordIssue({ ...signal, eventId: "late", at: 100, buildVersion: "1.2.8" }, call);
  expect(late).toMatchObject({ count: 4, status: "resolved", firstAt: 100, lastAt: 1002, history: [{ action: "resolve" }] });
  const duplicateVersion = await a.recordIssue({ ...signal, eventId: "same", buildVersion: "1.2.9+rebuild" }, call);
  expect(duplicateVersion.status).toBe("resolved");
  const next = { ...signal, eventId: "new", buildVersion: "1.2.10-rc.1" };
  await Promise.all([a.recordIssue(next, call), b.recordIssue(next, call)]);
  expect(await a.issueDetail(lookup, call)).toMatchObject({
    status: "open", count: 6, buildVersion: "1.2.10-rc.1", history: [
      { action: "resolve", verifiedVersion: "1.2.9", actor: "local:ops" }, { action: "reopen", actor: "system" },
    ],
  });
  const audit = await b.listAudit({ ...query, type: "improvement" }, call);
  expect(audit.total).toBe(2);
  expect(audit.items.map((e) => e.action).sort()).toEqual(["reopen", "resolve"]);
}

describe("B4 runtime issue cards and audit", () => {
  it("deduplicates SQLite signals and atomically reopens only for later builds", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      await race(db.stateStore, db.stateStore);
    } finally {
      db.close();
    }
  });

  const pgUrl = process.env.AICR_PG_TEST_URL;
  it.skipIf(!pgUrl)("fences PostgreSQL dispositions and serializes events across independent replicas", async () => {
    const opts = { namespace: "diag-" + randomUUID(), connectionString: pgUrl! };
    const a = createPostgresStorageBundle(opts);
    const b = createPostgresStorageBundle(opts);
    try {
      await a.ensureSchema();
      await race(a.stateStore, b.stateStore);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("authorizes before filtering, sorting and counting and never writes private error bodies", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      const diagnostics = configureDiagnostics({ stateStore: db.stateStore, now: () => 1000 });
      const other = await diagnostics.recordIssue({ ...signal, workspaceUid: "other" }, call);
      const categories = ["model", "agent", "loop_guard", "interruption", "delivery", "tool"] as const;
      for (const category of categories) {
        await diagnostics.recordIssue({ ...signal, category, eventId: category, reasonCode: category + ".timeout" }, call);
      }
      const page = await diagnostics.listIssues({ ...query, limit: 2 }, call);
      const next = await diagnostics.listIssues({ ...query, cursor: page.next!, limit: 4 }, call);
      expect([page.total, next.total]).toEqual([6, 6]);
      expect(new Set([...page.items, ...next.items].map((e) => e.category))).toEqual(new Set(categories));
      expect(next.next).toBeUndefined();
      expect((await diagnostics.listIssues({ ...query, query: "tool.time" }, call)).total).toBe(1);
      await expect(diagnostics.listIssues({ ...query, workspace: "other" }, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
      await expect(diagnostics.issueDetail({ ...query, cardId: other.cardId }, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
      await expect(diagnostics.updateIssue({ ...query, cardId: other.cardId, version: 1, actor: "member", action: "close" }, call))
        .rejects.toMatchObject({ code: ErrorCode.Denied });
      const target = { ...query, cardId: page.items[0]!.cardId, version: 1, actor: "local:ops" };
      const resolve = { ...target, action: "resolve" as const };
      await expect(diagnostics.updateIssue(resolve, call)).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      await expect(diagnostics.updateIssue({ ...resolve, note: "done", verification: "test", verifiedVersion: "latest" }, call))
        .rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      const withdrawn = await diagnostics.updateIssue({ ...target, action: "withdraw", note: "token=privateValue" }, call);
      const closed = await diagnostics.updateIssue({ ...target, action: "close", version: withdrawn.version }, call);
      expect(closed.status).toBe("closed");
      expect(closed.history.map((e) => e.action)).toEqual(["withdraw", "close"]);
      expect(JSON.stringify(closed)).not.toContain("privateValue");
      await expect(diagnostics.recordIssue({ ...signal, stage: "raw error carrying user input" }, call))
        .rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    } finally { db.close(); }
  });

  it("merges authorized sensitive-read records and paginates filtered audit entries without duplicates", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    try {
      const diagnostics = configureDiagnostics({ stateStore: db.stateStore, now: () => 1000 });
      for (const type of ["auth", "config", "feedback"] as const) {
        const event = { type, workspaceUid: "payments", actor: "member", action: type + ".ok", eventId: "evt" };
        await diagnostics.audit(event, call);
        await diagnostics.audit(event, call);
        await diagnostics.audit({ ...event, workspaceUid: "other" }, call);
      }
      await db.stateStore.commit({
        preconditions: [],
        mutations: ["payments", "other"].map((workspaceUid) => ({
          op: "put", collection: "timeline_access_audit", key: workspaceUid,
          value: { workspaceUid, auditId: workspaceUid, runId: "run-1", actor: "admin", action: "view", allowed: true,
            targetRef: "private-blob", at: 1200 },
        })),
      }, call);
      const first = await diagnostics.listAudit({ ...query, type: "all", limit: 1 }, call);
      expect(first).toMatchObject({ total: 4, items: [{ type: "timeline", action: "view.allowed" }] });
      expect(JSON.stringify(first)).not.toContain("private-blob");
      const rest = await diagnostics.listAudit({ ...query, cursor: first.next! }, call);
      expect(rest.items.map((e) => e.type).sort()).toEqual(["auth", "config", "feedback"]);
      expect((await diagnostics.listAudit({ ...query, type: "config" }, call)).total).toBe(1);
      expect((await diagnostics.listAudit({ ...query, since: 1100 }, call)).total).toBe(1);
      await expect(diagnostics.listAudit({ ...query, workspace: "other" }, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
      await expect(diagnostics.listAudit({ ...query, type: "bogus" }, call)).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    } finally { db.close(); }
  });
});
