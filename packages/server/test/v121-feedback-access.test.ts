import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";
import { digestStructured, ErrorCode, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { FeedbackPermissionReader, InboundFeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { giteaFeedbackPermission } from "@aicr/plugin-integration-gitea";
import { githubFeedbackPermission } from "@aicr/plugin-integration-github";
import { gitlabFeedbackPermission } from "@aicr/plugin-integration-gitlab";
import { parsePluginPlatformConfig, resolveWorkspacePlatformConfig } from "@aicr/runtime";
import { configureFeedbackAccess, type FeedbackRepository } from "../src/workers/feedback-access.js";
import { feedbackRepository } from "../src/bootstrap/feedback-repositories.js";

const first = "first" as WorkspaceUid;
const second = "second" as WorkspaceUid;
const scoped = (workspaceUid: WorkspaceUid) => createTestCall({ fence: 0, scope: createTestScope({
  workspaceUid, workspaceId: workspaceUid as unknown as WorkspaceId,
}) });
const admin: Principal = { domain: "local", externalId: "one", scopes: ["workspace_admin", "workspace:first"], authStrength: "password" };
const platform: Principal = { ...admin, scopes: ["platform_admin"] };
const account = { provider: "github", externalId: "27", app: digestStructured("bot") };
const im = { provider: "feishu", externalId: "ou_1", tenantId: "tenant-a", app: digestStructured("app") };
const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: { schema_version: "1.0.0",
  defaults: { feedback: { application_ids: { github: "bot", feishu: "app" }, tenant_ids: { feishu: "tenant-a" },
    authorized_members: { github: { "27": "legacy" } } } }, workspaces: { first: {}, second: {} } } }));
const repo = "org/payments";
const challenge = { action: "challenge", repositoryId: repo, provider: "github", externalId: "27", imProvider: "feishu",
  imExternalId: "ou_1", tenantId: "tenant-a" };

function proof(domain: "github" | "feishu", text: string): InboundFeedbackEvent {
  return {
    actor: { domain, externalId: domain === "github" ? "27" : "ou_1", authStrength: "signature", scopes: ["feedback:write"] },
    ...(domain === "github" ? { repositoryId: repo } : { tenantId: "tenant-a", chatId: "chat", replyToId: "msg" }),
    messageId: randomUUID(), externalObjectId: "1", text, sourceEventId: randomUUID(), action: "comment", at: Date.now(),
  };
}

async function exercise(a: StateStore, b: StateStore) {
  let now = Date.now();
  let host = "https://api.example.invalid";
  let allowed = true;
  let active = true;
  let duringLookup: (() => Promise<void>) | undefined;
  const repository = (repositoryId: string, level: "read" | "write"): FeedbackRepository => ({
    repositoryId, provider: "github", instance: host, async permission(id) {
      await duringLookup?.();
      return id === "27" && active ? level : "none";
    },
  });
  const configure = (stateStore: StateStore) => configureFeedbackAccess({
    stateStore, now: () => now, refreshConfig: async () => {},
    resolveConfig: (workspace) => resolveWorkspacePlatformConfig(config, workspace),
    authorizeRepository: () => allowed,
    repositories: () => [repository(repo, "write"), repository("org/other", "read")],
  });
  const service = configure(a);
  const replica = configure(b);
  const call = scoped(first);
  const other = scoped(second);
  const grant = { action: "grant", provider: "github", repositoryId: "org/other", externalId: "27", reason: "rotating reviewer",
    expiresAt: now + 600_000 };
  expect((await service.permission(first, account, repo, call)).status).toBe("allowed");
  expect((await service.permission(first, { ...account, repositoryOrigin: "https://forged.invalid" }, repo, call)).status).toBe("denied");
  expect((await service.permission(first, account, grant.repositoryId, call)).status).toBe("denied");
  expect((await service.view(first, admin, call)).legacy).toEqual([{ provider: "github", externalId: "27" }]);
  await expect(service.change(first, { ...grant, externalId: "77" }, admin, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(service.change(first, { ...grant, repositoryId: repo }, admin, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(service.change(second, grant, admin, other)).rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(service.change(second, grant, platform, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  const attempts = await Promise.allSettled([service.change(first, grant, admin, call), replica.change(first, grant, admin, call)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await replica.permission(first, account, grant.repositoryId, call)).status).toBe("allowed");
  expect((await replica.permission(second, account, grant.repositoryId, other)).status).toBe("denied");
  const entry = (await replica.view(first, admin, call)).grants[0]!;
  await expect(replica.change(second, { action: "revoke", id: entry.id, expectedVersion: entry.version }, platform, other))
    .rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(service.change(first, challenge, admin, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(service.change(first, { ...challenge, externalId: "77" }, platform, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
  const create = async () => {
    const result = await service.change(first, challenge, platform, call);
    if (!result.imCode || !result.vcsCode) throw new Error("missing proof challenge");
    return { imCode: result.imCode, vcsCode: result.vcsCode };
  };
  const stale = await create();
  now += 300_001;
  expect(await service.prove(first, proof("github", stale.vcsCode), call)).toBe(false);
  const revoked = await create();
  expect(await service.prove(first, proof("github", revoked.vcsCode), call)).toBe(true);
  active = false;
  expect(await service.prove(first, proof("feishu", revoked.imCode), call)).toBe(false);
  expect((await service.view(first, platform, call)).bindings).toHaveLength(0);
  active = true;
  const { vcsCode, imCode } = await create();
  const vcs = proof("github", vcsCode);
  const reply = proof("feishu", imCode);
  expect(await service.prove(first, { ...reply, tenantId: "tenant-b" }, call)).toBe(false);
  expect(await service.prove(first, { ...vcs, actor: { ...vcs.actor, externalId: "28" } }, call)).toBe(false);
  expect(await service.prove(first, { ...vcs, repositoryOrigin: "https://forged.invalid" }, call)).toBe(false);
  expect(await service.prove(second, vcs, other)).toBe(false);
  expect(await service.prove(first, proof("feishu", vcsCode), call)).toBe(false);
  expect((await service.permission(first, im, repo, call)).status).toBe("denied");
  expect(await Promise.all([service.prove(first, vcs, call), replica.prove(first, reply, call)])).toEqual([true, true]);
  expect(await service.prove(first, reply, call)).toBe(false);
  expect(await replica.prove(first, vcs, call)).toBe(false);
  await expect(create()).rejects.toMatchObject({ code: ErrorCode.Conflict });
  expect((await replica.view(first, admin, call)).bindings).toHaveLength(0);
  expect((await service.permission(first, im, repo, call)).member).toBe((await replica.permission(first, account, repo, call)).member);
  expect((await service.permission(second, im, repo, other)).status).toBe("allowed");
  expect((await replica.permission(second, im, grant.repositoryId, other)).status).toBe("denied");
  expect((await service.permission(first, { ...im, tenantId: "tenant-b" }, repo, call)).status).toBe("denied");
  expect((await service.permission(first, { ...im, app: digestStructured("other") }, repo, call)).status).toBe("denied");
  expect((await service.permission(first, { ...im, sourceProvider: "gitlab" }, repo, call)).status).toBe("denied");
  host = "https://another.invalid";
  expect((await replica.permission(first, im, repo, call)).status).toBe("denied");
  host = "https://api.example.invalid";
  allowed = false;
  expect((await replica.permission(first, account, repo, call)).status).toBe("denied");
  allowed = true;
  now += 300_000;
  expect((await replica.permission(first, account, grant.repositoryId, call)).status).toBe("denied");
  const link = (await service.view(first, platform, call)).bindings[0]!;
  const authorized = await replica.permission(first, im, repo, call);
  duringLookup = async () => {
    await service.change(first, { action: "unlink", id: link.id, expectedVersion: link.version }, platform, call);
  };
  expect((await replica.permission(first, im, repo, call)).status).toBe("denied");
  duringLookup = undefined;
  expect((await replica.permission(second, im, repo, other)).status).toBe("denied");
  await expect(b.commit({ preconditions: authorized.guards,
    mutations: [{ collection: "test_feedback", key: "stale", op: "put", value: true }] }, call))
    .rejects.toMatchObject({ code: ErrorCode.Conflict });
  const audit = await a.scan<{ action: string }>({ collection: "admin_audit_events" }, call);
  expect(audit.items.map(({ value }) => value.action).sort()).toEqual(["challenge", "challenge", "challenge", "grant", "link", "unlink"]);
  expect(JSON.stringify(audit)).not.toContain("AICR-LINK-");
}

describe("feedback permission boundaries", () => {
  it("requires a live repository permission independent of the verified IM link and rejects stale writes", async () => {
    const db = createSqliteStorageBundle({ now: Date.now, dbPath: ":memory:" });
    try { await exercise(db.stateStore, db.stateStore); } finally { db.close(); }
  });

  it.skipIf(!process.env.AICR_PG_TEST_URL)("fences a revoked binding on another PostgreSQL replica", async () => {
    const options = { now: Date.now, namespace: "v121-feedback-" + randomUUID(), connectionString: process.env.AICR_PG_TEST_URL! };
    const a = createPostgresStorageBundle(options);
    const b = createPostgresStorageBundle(options);
    try { await a.ensureSchema(); await exercise(a.stateStore, b.stateStore); }
    finally { await Promise.all([a.close(), b.close()]); }
  });

  it.each([["github", githubFeedbackPermission], ["gitea", giteaFeedbackPermission]] as const)(
    "looks up %s by ID and checks collaboration before accepting a read grant", async (name, read: FeedbackPermissionReader) => {
      const user = { id: 27, type: "User", login: "renamed", active: false };
      let status = 404;
      const access = { user: { id: 27 }, permission: "read" };
      const request = () => read(repo, "27", async (path) => {
        if (path === (name === "github" ? "user/27" : "users/search?uid=27")) {
          return { status: 200, body: name === "github" ? user : { data: [user] } };
        }
        if (path === "repos/org/payments/collaborators/renamed/permission") return { status: 200, body: access };
        if (path === "repos/org/payments/collaborators/renamed") return { status, body: {} };
        throw new Error("unexpected path");
      });
      expect(await request()).toBe("none");
      status = 204;
      expect(await request()).toBe("read");
      access.permission = "write";
      expect(await request()).toBe("write");
      access.user.id = 28;
      expect(await request()).toBe("none");
      expect(await read(repo, "27", async () => ({ status: 429, body: {} }))).toBe("unknown");
    });

  it("uses GitLab effective membership and ignores nonmembers, expired and suspended accounts", async () => {
    const request = (fields: object, user: object = {}) => gitlabFeedbackPermission("org/sub/repo", "27", async (path) => {
      if (path === "users/27") return { status: 200, body: { id: 27, state: "active", bot: false, ...user } };
      expect(path).toBe("projects/org%2Fsub%2Frepo/members/all/27");
      return { status: 200, body: { id: 27, access_level: 30, state: "active", ...fields } };
    });
    expect(await request({})).toBe("write");
    expect(await request({ access_level: 20 })).toBe("read");
    expect(await request({}, { bot: undefined })).toBe("unknown");
    for (const user of [{ bot: true }, { state: "blocked" }, { locked: true }, { id: 99 }]) {
      expect(await request({}, user)).toBe("none");
    }
    for (const fields of [{ access_level: 10 }, { id: 28 }, { state: "blocked" }, { expires_at: "2020-01-01" }, { bot: true }]) {
      expect(await request(fields)).toBe("none");
    }
  });

  it("blocks private endpoints, stale workspace scope and malformed account IDs before reading credentials", async () => {
    let credentials = 0;
    const source = feedbackRepository({ workspace: first, provider: "github", repositoryId: repo, allowPrivateNetwork: false,
      endpoint: new URL("https://127.0.0.1/private"), async credential() { credentials++; return {}; } });
    expect(await source.permission("27", scoped(first))).toBe("none");
    expect(await source.permission("27", scoped(second))).toBe("none");
    expect(await source.permission("../path", scoped(first))).toBe("none");
    expect(credentials).toBe(0);
  });
});
