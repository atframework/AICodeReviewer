import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { digestStructured, ErrorCode, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { ConfigStore, Queue } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createRuntimeConfig, readConfigSecret } from "../src/config/admin-config.js";
import { pluginPlatformConfigSchema } from "../src/config/platform-config.js";

const baseline = pluginPlatformConfigSchema.parse({ plugin_platform: {
  schema_version: "1.0.0", defaults: { language: "zh-CN", specialists: { enabled_roles: ["lint"] } },
  workspaces: { a: { language: "en" }, b: {} },
} });
const admin: Principal = { domain: "local", externalId: "ops", authStrength: "password", scopes: ["platform_admin"] };
const local: Principal = { ...admin, externalId: "member", scopes: ["workspace_admin", "workspace:a"] };
const scope = (name = "a") => createTestCall({ scope: createTestScope({ workspaceUid: name as WorkspaceUid }) });
const call = scope();
type Runtime = ReturnType<typeof createRuntimeConfig>;
type Result = Record<string, unknown> & { items: Record<string, unknown>[]; candidateId: string; digest: string };

function request(runtime: Runtime, principal = admin, workspace = "a") {
  return async (action: string, input: Record<string, unknown> = {}) => {
    const result = await runtime.admin.handle(action, input, principal, scope(workspace));
    return result as Result;
  };
}

function sqlite() {
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  const runtime = createRuntimeConfig({ baseline, store: db.configStore });
  after.push(() => db.close());
  return { db, runtime, run: request(runtime) };
}

const after: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const fn of after.splice(0)) fn();
});

describe("B3 managed revisions", () => {
  it("retains file-owned Feishu app credentials only for the pinned internal group", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    after.push(() => db.close());
    const channel = { id: "notify", plugin_id: "@aicr/plugin-integration-feishu" };
    const app = { app_id: "cli_review", tenant_id: "team", chat_id: "oc_review" };
    const approved = { ...app, app_secret_env: "APPROVED_APP_SECRET" };
    const baseline = pluginPlatformConfigSchema.parse({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, workspaces: { a: { outputs: { channels: [{ ...channel, feishu_app: approved }] } } },
    } });
    const runtime = createRuntimeConfig({ baseline, store: db.configStore });
    const run = request(runtime);
    const preview = (patch = {}) => run("preview", {
      payload: { outputs: { channels: [{ ...channel, feishu_app: { ...app, ...patch }, diagram: { mode: "off" } }] } },
    });
    const candidate = await preview();
    expect(JSON.stringify(candidate)).not.toContain("APPROVED_APP_SECRET");
    await run("publish", candidate);
    expect(runtime.current().plugin_platform.workspaces.a?.outputs?.channels[0]?.feishu_app).toEqual(approved);
    for (const change of [{ tenant_id: "other" }, { chat_id: "oc_other" }, { app_id: "cli_other" },
      { app_secret_env: "OTHER_SECRET" }]) {
      await expect(preview(change)).rejects.toMatchObject({ code: ErrorCode.Denied });
    }
  });

  it("retains an approved diagram uploader only on its original Feishu webhook across channel edits", async () => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:" });
    after.push(() => db.close());
    const channel = { id: "notify", plugin_id: "@aicr/plugin-integration-feishu" };
    const binding = { app_id: "cli_review", tenant_id: "team", scope: "im:resource:upload" };
    const approved = { ...binding, app_secret_env: "APPROVED_UPLOAD_SECRET" };
    const baseline = pluginPlatformConfigSchema.parse({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, workspaces: { a: { outputs: { channels: [{
        ...channel, webhook_url_env: "TEAM_WEBHOOK", diagram: { feishu_upload: approved },
      }] } } },
    } });
    const runtime = createRuntimeConfig({ baseline, store: db.configStore });
    const run = request(runtime);
    const preview = (diagram: object, overrides = {}) => run("preview", {
      payload: { outputs: { channels: [{ ...channel, ...overrides, diagram }] } },
    });
    for (const mode of ["off", "auto"]) {
      const candidate = await preview({ mode, ...(mode === "auto" && { feishu_upload: binding }) });
      expect(JSON.stringify(candidate)).not.toContain("APPROVED_UPLOAD_SECRET");
      await run("publish", candidate);
      expect(runtime.current().plugin_platform.workspaces.a?.outputs?.channels[0]).toMatchObject({
        ...channel, webhook_url_env: "TEAM_WEBHOOK", diagram: { mode, feishu_upload: approved },
      });
    }
    for (const change of [{ tenant_id: "other" }, { scope: "im:resource" }, { app_id: "cli_other" },
      { app_secret_env: "OTHER_SECRET" }]) {
      await expect(preview({ feishu_upload: { ...binding, ...change } })).rejects.toMatchObject({ code: ErrorCode.Denied });
    }
    await expect(preview({ feishu_upload: binding }, { id: "other" })).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(preview({ feishu_upload: binding }, { webhook_url: "https://example.org/new" }))
      .rejects.toMatchObject({ code: ErrorCode.Denied });
  });

  it("C01 restores a v1.2 head under its exact prior defaults until an admin confirms the migration", async () => {
    const { runtime, db, run } = sqlite();
    const prior = structuredClone(baseline);
    prior.plugin_platform.defaults.context.model_window_tokens = 128000;
    prior.plugin_platform.defaults.knowledge.periodic_audit.max_file_read_bytes = 33554432;
    prior.plugin_platform.defaults.agent_resources.limits.max_bytes = 1073741824;
    prior.plugin_platform.defaults.agent_resources.limits.max_entries = 262144;
    const payload = { version: "1.2.0", scope: "workspace", actor: "local:ops", workspace: "a", action: "edit",
      operationId: "legacy-managed", expectedGeneration: null, baselineDigest: digestStructured(prior), changedKeys: ["language"],
      layers: { defaults: {}, host: {}, workspaces: { a: { language: "zh-CN" } } } };
    const digest = digestStructured(payload);
    const staged = await db.configStore.stage({ payload, inputDigest: digest, managed: true, expectedVersion: null, operationId: "legacy-managed" }, call);
    await db.configStore.publish({ candidateId: staged.candidateId, digest, expectedGeneration: null }, call);
    await runtime.refresh(call);
    expect(runtime.current().plugin_platform.defaults.context.model_window_tokens).toBe(128000);
    const preview = await run("preview", { scope: "defaults", payload: { context: { model_window_tokens: null } } });
    expect(runtime.current().plugin_platform.defaults.context.model_window_tokens).toBe(128000);
    await run("publish", { ...preview, scope: "defaults" });
    const replica = createRuntimeConfig({ baseline, store: db.configStore });
    await replica.refresh(call);
    expect(replica.current().plugin_platform.defaults.context.model_window_tokens).toBeUndefined();
    expect(replica.current().plugin_platform.defaults.agent_resources.limits.max_bytes).toBe(1073741824);
    expect(replica.current().plugin_platform.workspaces.a?.language).toBe("zh-CN");
    const changed = structuredClone(baseline);
    changed.plugin_platform.defaults.context.model_window_tokens = 320000;
    await expect(createRuntimeConfig({ baseline: changed, store: db.configStore }).refresh(call)).rejects.toThrow(/baseline_conflict/u);
  });

  it("keeps arbitrary v1.1 snapshots inert and publishes only selected fields after explicit migration", async () => {
    const { runtime, db, run } = sqlite();
    const payload = { language: "zh-CN", rolloutPercent: 75, storage: { backend: "sqlite" }, secret: "legacy-sensitive", version: "1.2.0" };
    const stage = await db.configStore.stage({ payload, inputDigest: digestStructured(payload), expectedVersion: null, operationId: "legacy" }, call);
    await db.configStore.publish({ candidateId: stage.candidateId, expectedGeneration: null }, call);
    await runtime.refresh(call);
    expect(runtime.current().plugin_platform.workspaces.a?.language).toBe("en");
    expect(runtime.generation()).toBeNull();
    expect(await run("history")).toMatchObject({ activeGeneration: null, expectedGeneration: "gen-1", items: [{ legacy: true }] });
    expect((await request(runtime, local)("history")).items).toEqual([]);
    await expect(run("publish", { ...stage, expectedGeneration: "gen-1" })).rejects.toMatchObject({ code: ErrorCode.Conflict });
    const target = { action: "migrate", targetGeneration: "gen-1" };
    const inspection = await run("preview", target);
    expect(inspection.candidateId).toBeNull();
    expect(inspection.migration).toEqual(expect.arrayContaining([
      { path: "language", status: "scope_required" }, { path: "rolloutPercent", status: "unknown" },
      { path: "storage.backend", status: "read_only" },
    ]));
    expect(JSON.stringify(inspection)).not.toContain("legacy-sensitive");
    await expect(run("preview", { ...target, fields: ["rolloutPercent"] })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(request(runtime, local)("preview", target)).rejects.toMatchObject({ code: ErrorCode.Denied });
    const preview = await run("preview", { ...target, fields: ["language"], operationId: "migrate-a" });
    expect(preview.expectedGeneration).toBe("gen-1");
    expect(runtime.generation()).toBeNull();
    const restart = createRuntimeConfig({ baseline, store: db.configStore });
    await restart.refresh(call);
    expect(restart.generation()).toBeNull();
    expect(await request(restart)("publish", preview)).toMatchObject({ generation: "gen-2" });
    expect(await run("publish", preview)).toMatchObject({ generation: "gen-2" });
    expect(await db.configStore.head(call)).toBe("gen-2");
    expect(runtime.current().plugin_platform.workspaces.a).toEqual({ language: "zh-CN" });
    expect(JSON.stringify(await db.configStore.get("gen-2", call))).not.toContain("legacy-sensitive");
    await expect(run("preview", { action: "rollback", targetGeneration: "gen-1" })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
  });

  it("tracks file and database sources including false, zero, empty lists, inheritance and reset to baseline", async () => {
    const { runtime, run } = sqlite();
    const schema = await run("schema");
    expect(schema).toMatchObject({ platformAdmin: true, jsonSchema: { properties: { language: { enum: ["zh-CN", "en"] } } } });
    const input = { scope: "defaults", payload: { tgrep_enabled: false, specialists: { enabled_roles: [] }, skills: { model_routing_ratio: 0 } } };
    const first = await run("preview", input);
    expect(first.candidateId).toBe((await run("preview", input)).candidateId);
    await run("publish", { ...first, scope: "defaults" });
    const second = await run("preview", { payload: { language: { $inherit: true } } });
    expect(second.diff).toContainEqual({ path: "language", before: "en", after: "zh-CN", beforeSource: "workspace", afterSource: "default" });
    await run("publish", second);
    expect(await run("effective-config")).toMatchObject({
      language: "zh-CN", tgrep_enabled: false, specialists: { enabled_roles: [] }, skills: { model_routing_ratio: 0 },
      sources: { language: "default", tgrep_enabled: "db" }, dbScopes: { tgrep_enabled: "defaults" },
    });
    expect((await run("preview", { payload: { language: { $inherit: true } } })).candidateId).toBeNull();
    const clear = await run("preview", { payload: { language: null } });
    await run("publish", clear);
    expect(await run("effective-config")).toMatchObject({ language: "en", sources: { language: "workspace" } });
    const prior = await run("preview", { action: "rollback", targetGeneration: "gen-2" });
    await expect(run("publish", prior)).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(await run("rollback", prior)).toMatchObject({ generation: "gen-4" });
    const reset = await run("preview", { action: "reset-baseline" });
    expect(await run("reset-baseline", reset)).toMatchObject({ generation: "gen-5" });
    expect(runtime.current().plugin_platform.workspaces.a?.language).toBe("en");
    expect((await runtime.at("gen-2", call)).plugin_platform.workspaces.a?.language).toBeUndefined();
  });

  it("rechecks workspace membership, actor and changed paths, rejects unknown or restart-only fields", async () => {
    const { runtime, run } = sqlite();
    const member = request(runtime, local);
    const input = { payload: { language: "zh-CN" } };
    const candidate = await member("preview", input);
    await expect(run("publish", candidate)).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(request(runtime, local, "b")("export.yaml")).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(member("preview", { ...input, scope: "defaults" })).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(run("preview", { scope: "host", payload: { lockfile: "other" } })).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(run("preview", { payload: { skills: { bogus: true } } })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(run("preview", { payload: { skills: { optimization: { allow_auto_apply: true } } } })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(run("preview", { payload: JSON.parse('{"__proto__":{"language":"en"}}') })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(member("publish", { ...candidate, digest: "altered" })).rejects.toMatchObject({ code: ErrorCode.Conflict });
    await member("publish", candidate);
    const b = request(runtime, admin, "b");
    await b("publish", await b("preview", { payload: { language: "en" } }));
    expect((await member("history")).items.map((r) => r.generation)).toEqual(["gen-1"]);
    expect(await member("history")).toMatchObject({ activeGeneration: "gen-2" });
    expect(runtime.current().plugin_platform.workspaces).toMatchObject({ a: { language: "zh-CN" }, b: { language: "en" } });
  });

  it("seals credentials before staging, prevents redirection and fails closed on key loss or corruption", async () => {
    const { runtime, db, run } = sqlite();
    const secret = "only-in-the-snapshot-keyring";
    const input = { payload: {
      mcp_servers: { search: { endpoint: "https://example.com/mcp", tools: ["index"], token: secret } },
      webhooks: [{ provider: "github", repositories: ["org/repo"], secret }],
    } };
    vi.stubEnv("AICR_CONFIG_SECRETS_KEY", "");
    await expect(run("preview", input)).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    const key = randomBytes(32).toString("base64");
    vi.stubEnv("AICR_CONFIG_SECRETS_KEY", key);
    const preview = await run("preview", input);
    expect((await run("preview", input)).candidateId).toBe(preview.candidateId);
    await run("publish", preview);
    const token = runtime.current().plugin_platform.workspaces.a!.mcp_servers!.search!.token_env!;
    expect(readConfigSecret(runtime.current(), token)).toBe(secret);
    expect(readConfigSecret(baseline, token)).toBeUndefined();
    for (const value of [runtime.current(), preview, await run("effective-config"), await run("history"), await run("export.yaml"),
      db.db.prepare("SELECT * FROM config_staged").all(), db.db.prepare("SELECT * FROM config_snapshots").all()]) {
      expect(JSON.stringify(value)).not.toContain(secret);
    }
    const update = (field: Record<string, unknown>) => run("preview", { payload: { mcp_servers: { search: field } } });
    await expect(update({ token_env: "OTHER_WORKSPACE_TOKEN" })).rejects.toMatchObject({ code: ErrorCode.Denied });
    await expect(update({ token: "********" })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await expect(update({ endpoint: "https://elsewhere.invalid/" })).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    const retained = await run("preview", { payload: { webhooks: [{ provider: "github", repositories: ["org/new"] }] } });
    await run("publish", retained);
    const current = runtime.current();
    expect(readConfigSecret(current, current.plugin_platform.workspaces.a!.webhooks![0]!.secret_env)).toBe(secret);
    await run("publish", await update({ token: null }));
    expect(runtime.current().plugin_platform.workspaces.a!.mcp_servers!.search!.token_env).toBeUndefined();
    const restart = createRuntimeConfig({ baseline, store: db.configStore });
    vi.stubEnv("AICR_CONFIG_SECRETS_KEY", randomBytes(32).toString("hex"));
    await expect(restart.refresh(call)).rejects.toMatchObject({ code: ErrorCode.Conflict });
    vi.stubEnv("AICR_CONFIG_SECRETS_KEY", key);
    await restart.refresh(call);
    expect(restart.generation()).toBe("gen-3");
    db.db.prepare("UPDATE config_snapshots SET payload_json='{}' WHERE generation='gen-3'").run();
    await expect(createRuntimeConfig({ baseline, store: db.configStore }).refresh(call)).rejects.toMatchObject({ code: ErrorCode.Conflict });
  });

  it("prewarms before publishing and recovers after a crash between commit and local swap", async () => {
    const { db } = sqlite();
    const store = db.configStore;
    const discard = vi.fn(async () => {});
    const apply = Object.assign(vi.fn(() => { throw new Error("crash"); }), { discard });
    const prepare = vi.fn(async () => apply);
    const runtime = createRuntimeConfig({ baseline, store, prepare });
    const run = request(runtime);
    const preview = await run("preview", { payload: { language: "zh-CN" } });
    prepare.mockRejectedValueOnce(new Error("private details"));
    await expect(run("publish", preview)).rejects.toMatchObject({ messageKey: "errors.config_preparation_failed" });
    expect(await store.head(call)).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    const drift = createRuntimeConfig({ baseline, store, prepare, readBaseline: async () => ({
      plugin_platform: { ...baseline.plugin_platform, review_workers: 10 },
    }) });
    await expect(request(drift)("publish", preview)).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(discard).toHaveBeenCalledTimes(1);
    await expect(runtime.admin.handle("publish", preview, admin, call, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect(discard).toHaveBeenCalledTimes(2);
    expect(await store.head(call)).toBeNull();
    await expect(run("publish", preview)).rejects.toThrow("crash");
    expect(await store.head(call)).toBe("gen-1");
    expect(runtime.generation()).toBeNull();
    const recovered = createRuntimeConfig({ baseline, store });
    await recovered.refresh(call);
    expect(recovered.current().plugin_platform.workspaces.a?.language).toBe("zh-CN");
  });

  it("stamps an imported cache server-side and never reuses it after account rotation", async () => {
    vi.stubEnv("AICR_CONFIG_SECRETS_KEY", randomBytes(32).toString("base64"));
    const { runtime, run } = sqlite();
    const edit = (fields: object) => run("preview", { scope: "host", payload: { model_bindings: { first: fields } } });
    const identity = { provider: "openai_compatible", endpoint: "https://models.example.invalid", model: "fixture" };
    const capability_cache = { ...identity, version: "v", fetched_at: 100, expires_at: 200, max_output_tokens: 9999 };
    const binding = { ...identity, workspaces: ["a"], input_per_mtok_micros: 1, output_per_mtok_micros: 2, api_key: "first-account" };
    const preview = await edit({ ...binding, capability_cache });
    expect(JSON.stringify(preview)).not.toContain("first-account");
    await run("publish", { ...preview, scope: "host" });
    const current = () => runtime.current().plugin_platform.host.model_bindings!.first!;
    const original = current().api_key_env;
    expect(original).toBeTruthy();
    expect(current().capability_cache?.api_key_env).toBe(original);
    await run("publish", { ...await edit({ api_key: "second-account" }), scope: "host" });
    expect(current().capability_cache?.api_key_env).toBe(original);
    expect(current().api_key_env).not.toBe(original);
    await expect(edit({ capability_cache: { ...capability_cache, api_key_env: "OTHER" } })).rejects.toMatchObject({ code: ErrorCode.Denied });
  });

  it("replaces named chain definitions atomically and limits model capabilities to authorized workspaces", async () => {
    const { db } = sqlite();
    const binding = { provider: "openai_compatible", endpoint: "https://models.example.invalid", model: "fixture",
      workspaces: ["a", "b"], input_per_mtok_micros: 0, output_per_mtok_micros: 1 };
    const config = pluginPlatformConfigSchema.parse({ plugin_platform: {
      ...baseline.plugin_platform, host: { model_bindings: { first: binding, second: { ...binding, supported_reasoning_efforts: ["deep"] },
        isolated: { ...binding, workspaces: ["b"] } } },
      defaults: { ...baseline.plugin_platform.defaults, model_chains: { review: { primary: "first", fallbacks: ["second"], retry: { max_attempts: 4 } } } },
    } });
    const runtime = createRuntimeConfig({ store: db.configStore, baseline: config });
    const run = request(runtime);
    expect((await request(runtime, local)("schema")).modelCapabilities).toEqual({
      first: { supported_reasoning_efforts: [] }, second: { supported_reasoning_efforts: ["deep"] },
    });
    const edit = (primary: string) => run("preview", { scope: "defaults", payload: { model_chains: { review: { primary } } } });
    await expect(edit("isolated")).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
    await run("publish", await edit("second"));
    expect(runtime.current().plugin_platform.defaults.model_chains?.review).toEqual({ primary: "second" });
  });
});

async function race(first: ConfigStore, second: ConfigStore) {
  const a = createRuntimeConfig({ baseline, store: first });
  const b = createRuntimeConfig({ baseline, store: second });
  const x = request(a);
  const y = request(b);
  const p = await x("preview", { payload: { language: "zh-CN" } });
  const q = await y("preview", { payload: { tgrep_enabled: false } });
  const attempts = await Promise.allSettled([x("publish", p), y("publish", q)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: ErrorCode.Conflict } });
  await Promise.all([a.refresh(call), b.refresh(call)]);
  expect(a.current()).toEqual(b.current());
  const reset = await x("preview", { action: "reset-baseline" });
  await y("publish", await y("preview", { payload: { specialists: { enabled_roles: [] } } }));
  const rollback = await x("preview", { action: "rollback", targetGeneration: "gen-1" });
  await expect(x("reset-baseline", reset)).rejects.toMatchObject({ code: ErrorCode.Conflict });
  await y("publish", await y("preview", { payload: { retention: { execution_details_days: 0 } } }));
  await expect(x("rollback", rollback)).rejects.toMatchObject({ code: ErrorCode.Conflict });
  const z = await x("preview", { payload: { language: "en" } });
  const same = await Promise.all([x("publish", z), y("publish", z)]);
  expect(same.map((r) => r.generation)).toEqual(["gen-4", "gen-4"]);
  expect(await first.head(call)).toBe("gen-4");
}

it("serializes concurrent SQLite editors and refreshes replicas", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "config-"));
  const dbPath = join(dir, "state.db");
  const a = createSqliteStorageBundle({ dbPath });
  const b = createSqliteStorageBundle({ dbPath });
  try {
    await race(a.configStore, b.configStore);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true });
  }
});

const pgUrl = process.env.AICR_PG_TEST_URL;
it.skipIf(!pgUrl)("serializes concurrent PostgreSQL editors in one namespace", async () => {
  const config = { namespace: "config-" + randomUUID(), connectionString: pgUrl! };
  const a = createPostgresStorageBundle(config);
  const b = createPostgresStorageBundle(config);
  try {
    await a.ensureSchema();
    await race(a.configStore, b.configStore);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

async function processRestart(db: { configStore: ConfigStore; queue: Queue }, locator: { dbPath: string } | { namespace: string }) {
  const runtime = createRuntimeConfig({ baseline, store: db.configStore });
  const run = request(runtime);
  await run("publish", await run("preview", { payload: { language: "zh-CN" } }));
  const taskCall = createTestCall({ scope: createTestScope({ workspaceId: "a" as typeof call.scope.workspaceId, workspaceUid: "a" as WorkspaceUid }) });
  await db.queue.enqueue({ topic: "review", key: "pending", dueAt: 0, payload: { generation: runtime.generation() } }, taskCall);
  const child = (command: string) => spawnSync(process.execPath, ["packages/server/test/fixtures/config-replica.mjs"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000, input: JSON.stringify({ ...locator, command, input: baseline }),
  });
  const crash = child("publish");
  expect(crash.status, crash.stderr).toBe(42);
  expect(await db.configStore.head(call)).toBe("gen-2");
  expect(runtime.generation()).toBe("gen-1");
  const replacement = child("recover");
  expect(replacement.status, replacement.stderr).toBe(0);
  expect(JSON.parse(replacement.stdout)).toEqual({ active: "gen-2", current: "en", accepted: "gen-1", pinned: "zh-CN" });
  await runtime.refresh(call);
  expect(runtime.generation()).toBe("gen-2");
  expect(await db.queue.claim({ holderId: "next", topics: ["review"], ttlMs: 10_000 }, taskCall)).toBeNull();
}

it("recovers SQLite on a new process and claims pending work with its original generation", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "config-process-"));
  const dbPath = join(dir, "state.db");
  const db = createSqliteStorageBundle({ dbPath });
  try {
    await processRestart(db, { dbPath });
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

it.skipIf(!pgUrl)("recovers PostgreSQL on a new process and claims pending work with its original generation", async () => {
  const namespace = "config-process-" + randomUUID();
  const db = createPostgresStorageBundle({ namespace, connectionString: pgUrl! });
  try {
    await db.ensureSchema();
    await processRestart(db, { namespace });
  } finally {
    await db.close();
  }
});
