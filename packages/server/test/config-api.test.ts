/**
 * Config admin API tests (P5, A-series matrix subset): auth boundary, DTO
 * strictness, preview/validate side-effect freedom, publish idempotency and
 * conflicts, restore, status, redaction, and request size caps. Backed by
 * the real SQLite config store; the runtime manager exercises the install
 * hook.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryConfigStore, applyConfigChangeset, appConfigSchema, createConfigSecretSealing, parseConfigSecretsKeyMaterial, type ConfigStore, type ConfigChangesetOperation } from "@aicr/core";
import { createSqliteConfigStore, resolveAnalysisSelection, type ConfigUiSpec } from "@aicr/core";
import { createAdminSession, type AdminAuthConfig } from "../src/admin-auth.js";
import { createConfigApi, type ConfigApiOptions } from "../src/config-api.js";
import { RuntimeConfigManager } from "../src/runtime-config.js";
import { createServerApp } from "../src/index.js";
import { compileReviewApiTokenIndex } from "../src/review-api-auth.js";

const NAMESPACE = "api-test";
const DIGEST = "c".repeat(64);
/** Shared sealing service: pass-through for env-reference-only fixtures. */
const SEALING = createConfigSecretSealing(parseConfigSecretsKeyMaterial(Buffer.alloc(32, 0x5).toString("base64")));
const ADMIN: AdminAuthConfig = {
  username: "admin",
  password: "secret-password",
  sessionTtlSeconds: 3600,
};

const FILE_CONFIG = {
  config_sources: { secret_refs: [{ env: "KNOWN_ENV", target: ["llm", "providers", "db-openai", "api_key_env"], destinations: { kind: "openai_compatible" } }] },
  llm: {
    providers: [{ id: "file-main", kind: "ollama" }],
    model_chain: { default: [{ provider: "file-main", model: "m", role: "any" }] },
  },
};

let dir: string;
let store: ConfigStore;
let sessionStore: ConfigStore;
let manager: RuntimeConfigManager;
let apiOptions: ConfigApiOptions;
let token: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "aicr-config-api-"));
  store = await createSqliteConfigStore({ path: join(dir, "config.sqlite") });
  sessionStore = createMemoryConfigStore();
  manager = new RuntimeConfigManager({
    fileConfig: appConfigSchema.parse(FILE_CONFIG),
    fileDocument: FILE_CONFIG,
    fileDigest: DIGEST,
    store,
    namespace: NAMESPACE,
    baseDir: dir,
    secretSealing: SEALING,
  });
  await manager.admission();
  apiOptions = {
    store,
    adminAuth: ADMIN,
    sessionStore,
    namespace: NAMESPACE,
    fileConfig: FILE_CONFIG,
    fileDigest: DIGEST,
    formatVersion: 2,
    manager,
    envLookup: (name) => (name === "KNOWN_ENV" ? "only-in-process-secret-value" : undefined),
  };
  const session = await createAdminSession({ config: ADMIN, sessions: sessionStore }, "admin", "secret-password");
  token = session!.token;
});

afterEach(async () => {
  await sessionStore.close();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeApp(options: ConfigApiOptions = apiOptions) {
  return createConfigApi(options);
}

async function request(
  app: ReturnType<typeof makeApp>,
  path: string,
  init: { method?: string; body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const { method = "GET", body, token: bearer = token, headers = {} } = init;
  return app.request(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify((path === "/changesets" || path.endsWith("/restore")) && body && typeof body === "object"
      ? { fileDigest: DIGEST, ...body } : body), headers: { "content-type": "application/json", ...headers } } : {}),
    ...(bearer !== null ? { headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers } } : headers),
  });
}

it("authenticates explicit Pi package retries and preserves runtime-state version checks", async () => {
  const controlPiPackage = vi.fn<NonNullable<ConfigApiOptions["controlPiPackage"]>>()
    .mockResolvedValueOnce("changed").mockResolvedValueOnce("accepted");
  const app = makeApp({ ...apiOptions, formatVersion: 4, controlPiPackage });
  const body = { owner: "workspace:review", name: "@example/pi-package", expectedVersion: 3, operationId: "retry-attempt-local" };
  expect((await request(app, "/pi-package-retry", { method: "POST", body, token: null })).status).toBe(401);
  expect((await request(app, "/pi-package-retry", { method: "POST", body: { ...body, name: "https://fixture.invalid/package" } })).status).toBe(400);
  expect((await request(app, "/pi-package-retry", { method: "POST", body })).status).toBe(409);
  const accepted = await request(app, "/pi-package-retry", { method: "POST", body });
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toEqual({ state: "queued" });
  expect(controlPiPackage.mock.calls).toEqual([["retry", body], ["retry", body]]);
  controlPiPackage.mockResolvedValue("accepted");
  const restored = await request(app, "/pi-package-rollback", { method: "POST", body });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ state: "pinned" });
  expect(controlPiPackage).toHaveBeenLastCalledWith("rollback", body);
});

function providerCreate(id: string): unknown {
  return {
    op: "create",
    collection: "providers",
    record: { id, name: id, enabled: true, value: { id, kind: "ollama" } },
  };
}

async function seedLegacyCredentials(operations: readonly ConfigChangesetOperation[]) {
  // Simulate old persisted data, deliberately bypassing today's write policy.
  await store.commitChangeset({ namespace: NAMESPACE, fileDigest: DIGEST, baseRevision: null,
    now: Date.now(),
    operationId: "legacy-import-operation", actor: "legacy-import", formatVersion: 2,
    document: applyConfigChangeset({}, operations, { formatVersion: 2 }),
    audit: { action: "legacy-import", entityRefs: [], redactedDiff: {} } });
}

it("publishes, reopens and clears file workspace compaction overrides with old snapshots intact", async () => {
  const file = {
    ...FILE_CONFIG,
    agent: { context_compaction: { threshold_percent: 75 } },
    workspaces: { defaults: { agent: { context_compaction: { threshold_percent: 70 } } },
      instances: { payments: { agent: { context_compaction: { threshold_percent: 60 } } }, other: {} } },
  };
  const runtime = (document: typeof file, fileDigest: string) => new RuntimeConfigManager({
    fileConfig: appConfigSchema.parse(document), fileDocument: document, fileDigest,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING,
  });
  manager = runtime(file, DIGEST);
  const previous = await manager.admission();
  const app = makeApp({ ...apiOptions, fileConfig: file, formatVersion: 3, manager });
  const prefix = ["workspaces", "instances", "payments", "agent", "context_compaction"];
  const threshold = [...prefix, "threshold_percent"];
  const operations = [
    { op: "set", path: threshold, value: 45 },
    { op: "set", path: [...prefix, "auto"], value: false },
  ];
  const preview = await request(app, "/validate", { method: "POST", body: { operations } });
  expect(await preview.json()).toMatchObject({ valid: true, baseRevision: null, affected: [
    { id: "payments", kind: "workspaces", value: { agent: { context_compaction: { threshold_percent: 45, auto: false } } } },
  ] });
  expect(await store.readHead(NAMESPACE)).toBeNull();
  const post = (target: ReturnType<typeof makeApp>, operationId: string, ops: unknown[], baseRevision: number | null) =>
    request(target, "/changesets", { method: "POST", body: { operationId, operations: ops, baseRevision } });
  const saved = await post(app, "workspace-compaction", operations, null);
  expect(saved.status).toBe(200);
  expect((await store.readRevision(NAMESPACE, 1))).toMatchObject({ formatVersion: 3, document: {
    workspaceOverrides: { payments: { threshold_percent: 45, auto: false } },
  } });
  const published = await manager.admission();
  expect(published.config.workspaces.instances.payments?.agent?.context_compaction).toEqual({ threshold_percent: 45, auto: false });
  expect((await post(app, "stale-workspace", operations, null)).status).toBe(409);
  expect(await (await request(app, "/collections/workspace")).json()).toMatchObject({
    collections: { workspace: { records: [
      { id: "payments", readonly: true, compactionOverrides: expect.arrayContaining([
        { key: "threshold_percent", value: 45, fileValue: 60, overridden: true },
        { key: "auto", value: false, overridden: true },
      ]) },
      { id: "other", compactionOverrides: expect.arrayContaining([{ key: "threshold_percent", value: 70, overridden: false }]) },
    ] } },
  });
  await store.close();
  store = await createSqliteConfigStore({ path: join(dir, "config.sqlite") });
  const edited = structuredClone(file);
  edited.workspaces.instances.payments.agent.context_compaction.threshold_percent = 65;
  manager = runtime(edited, "d".repeat(64));
  expect((await manager.admission()).config.workspaces.instances.payments?.agent?.context_compaction?.threshold_percent).toBe(45);
  expect((await manager.resolveGeneration(previous.snapshotId)).config.workspaces.instances.payments?.agent?.context_compaction?.threshold_percent).toBe(60);
  const reopened = makeApp({ ...apiOptions, store, fileConfig: edited, fileDigest: "d".repeat(64), formatVersion: 3, manager });
  const cleared = await request(reopened, "/changesets", { method: "POST", body: {
    operationId: "workspace-clear", baseRevision: 1, fileDigest: "d".repeat(64),
    operations: [{ op: "unset", path: threshold }],
  } });
  expect(cleared.status).toBe(200);
  expect((await manager.admission()).config.workspaces.instances.payments?.agent?.context_compaction).toEqual({ threshold_percent: 65, auto: false });
  expect((await manager.resolveGeneration(published.snapshotId)).config.workspaces.instances.payments?.agent?.context_compaction?.threshold_percent).toBe(45);
});

it("rejects out-of-range and unauthorized workspace paths before publication", async () => {
  const app = makeApp({ ...apiOptions, formatVersion: 3, fileConfig: { ...FILE_CONFIG, workspaces: { instances: { payments: {} } } } });
  for (const [suffix, value, code] of [
    [["agent", "context_compaction", "threshold_percent"], 101, "invalid_field_type"],
    [["source_repo", "repo"], "another/repo", "entity_collection_misplaced"],
    [["sandbox", "kind"], "native", "entity_collection_misplaced"],
  ] as const) {
    const response = await request(app, "/validate", { method: "POST", body: {
      operations: [{ op: "set", path: ["workspaces", "instances", "payments", ...suffix], value }],
    } });
    expect(await response.json()).toMatchObject({ valid: false, issue: { code } });
  }
  expect(await store.readHead(NAMESPACE)).toBeNull();
});

it("keeps format 2 for a legacy write on a v3-capable server", async () => {
  const app = makeApp({ ...apiOptions, formatVersion: 3 });
  const response = await request(app, "/changesets", { method: "POST", body: {
    operationId: "legacy-edit", baseRevision: null, operations: [providerCreate("compat")],
  } });
  expect(response.status).toBe(200);
  expect((await store.readRevision(NAMESPACE, 1))?.formatVersion).toBe(2);
});

it.each([
  { path: ["workspaces", "defaults", "agent", "default"], value: "builtin" },
  { path: ["workspaces", "defaults", "agent", "context_compaction", "trigger_tokens"], value: 120_000 },
])("publishes default agent v4 field $path at format 4", async ({ path, value }) => {
  const app = makeApp({ ...apiOptions, formatVersion: 4 });
  const operations = [{ op: "set", path, value }];
  const preview = await request(app, "/validate", { method: "POST", body: { operations } });
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ valid: true });
  const publish = await request(app, "/changesets", { method: "POST", body: {
    baseRevision: null, operationId: "default-agent-v4", operations,
  } });
  expect(publish.status, await publish.clone().text()).toBe(200);
  expect((await store.readRevision(NAMESPACE, 1))?.formatVersion).toBe(4);
});

it("publishes a built-in mode and per-workspace token threshold in v4", async () => {
  const file = { ...FILE_CONFIG, agent: { context_compaction: { trigger_tokens: 200_000 } }, workspaces: { instances: { payments: {} } } };
  const app = makeApp({ ...apiOptions, fileConfig: file, formatVersion: 4 });
  const path = ["workspaces", "instances", "payments", "agent", "context_compaction", "trigger_tokens"];
  const publish = await request(app, "/changesets", { method: "POST", body: {
    baseRevision: null, operationId: "builtin-policy", operations: [
      { op: "set", path: ["agent", "default"], value: "builtin" }, { op: "set", path, value: 90_000 },
    ],
  } });
  expect(publish.status).toBe(200);
  expect((await store.readRevision(NAMESPACE, 1))?.formatVersion).toBe(4);
  expect((await manager.admission()).config.workspaces.instances.payments?.agent?.context_compaction).toMatchObject({ trigger_tokens: 90_000 });
  const unset = await request(app, "/changesets", { method: "POST", body: {
    baseRevision: 1, operationId: "unset-builtin-limit", operations: [{ op: "unset", path }],
  } });
  expect(unset.status).toBe(200);
  expect((await store.readRevision(NAMESPACE, 2))?.document.workspaceOverrides).toBeUndefined();
  expect((await manager.admission()).config.agent).toMatchObject({ default: "builtin", context_compaction: { trigger_tokens: 200_000 } });
});

it("publishes private Pi package policy via SQLite and edits both file and database workspaces", async () => {
  const app = makeApp({ ...apiOptions, formatVersion: 4, fileConfig: {
    ...FILE_CONFIG, workspaces: { instances: { docs: {}, payments: {} } },
  } });
  const query = (id: string) => `/pi-package-policies?scope=workspace&workspace=${id}`;
  expect((await request(app, query("payments"), { token: null })).status).toBe(401);
  expect((await request(app, query("unknown"))).status).toBe(404);
  const path = (scope: string[], ...suffix: string[]) => [...scope, "agent", ...suffix];
  const add = (scope: string[], name: string) => [{ op: "set", path: path(scope, "packages", name, "source"), value: `npm:${name}` },
    { op: "set", path: path(scope, "packages", name, "version"), value: "~1.2.3" }];
  const save = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const payments = ["workspaces", "instances", "payments"];
  const database = ["workspaces", "instances", "database"];
  const first = await save(null, "pi-private-scope", [
    ...add(payments, "@scope/review"), ...add(["workspaces", "defaults"], "pi-common-fixture"),
    { op: "create", collection: "workspaces", record: { name: "database", id: "db-id", enabled: true, value: {} } },
  ]);
  expect(first.status, await first.clone().text()).toBe(200);
  const second = await save(1, "pi-database-scope", [...add(database, "pi-db-fixture"),
    { op: "set", path: path(payments, "packages", "@scope/review", "auto_update"), value: true }]);
  expect(second.status, await second.clone().text()).toBe(200);
  const desired = await (await request(app, query("payments"))).json();
  expect(desired.policies).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "@scope/review", owner: "workspace:payments", autoUpdate: true }),
    expect.objectContaining({ name: "pi-common-fixture", owner: "workspace-defaults" }),
  ]));
  expect(desired.overrides.packages["@scope/review"]).toMatchObject({ source: "npm:@scope/review" });
  expect((await (await request(app, query("docs"))).json()).policies.map(({ name }: { name: string }) => name)).not.toContain("@scope/review");
  expect((await (await request(app, query("database"))).json()).policies).toContainEqual(expect.objectContaining({
    name: "pi-db-fixture", owner: "workspace:database",
  }));
  const reset = await save(2, "pi-reset-scope", [{ op: "unset", path: path(payments, "packages", "@scope/review", "auto_update") }]);
  expect(reset.status).toBe(200);
  expect((await (await request(app, query("payments"))).json()).policies).toContainEqual(expect.objectContaining({
    name: "@scope/review", autoUpdate: false,
  }));
});

it("publishes a scoped search key, seals storage, and preserves fixed old generations", async () => {
  const target = ["workspaces", "instances", "payments", "agent", "web_search", "credentials", "tavily"];
  const providers = ["workspaces", "instances", "payments", "agent", "web_search", "providers"];
  const file = {
    ...FILE_CONFIG,
    config_sources: { secret_refs: [{ env: "PAYMENTS_TAVILY", target, destinations: {} }] },
    agent: { web_search: { enabled: true, providers: ["brave", "tavily"], credentials: { tavily: { value: "fixture-global-search" } } } },
    workspaces: { instances: { payments: {}, docs: {} } },
  };
  const runtime = () => new RuntimeConfigManager({
    fileConfig: appConfigSchema.parse(file), fileDocument: file, fileDigest: DIGEST,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING,
  });
  manager = runtime();
  const initial = await manager.admission();
  const make = () => makeApp({ ...apiOptions, store, fileConfig: file, formatVersion: 3, manager, secretSealing: SEALING });
  let app = make();
  const submit = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const localLiteral = "fixture-payments-search";
  const operations = [{ op: "set", path: providers, value: [] }, { op: "set", path: target, value: { value: localLiteral } }];
  const preview = await request(app, "/validate", { method: "POST", body: { operations } });
  const previewBody = await preview.text();
  expect(JSON.parse(previewBody)).toMatchObject({ valid: true, sealableSecrets: true });
  expect(previewBody).not.toContain(localLiteral);
  expect((await submit(null, "publish-search-local", operations)).status).toBe(200);
  const rev = await store.readRevision(NAMESPACE, 1);
  expect(rev?.document.workspaceOverrides?.payments?.web_search).toMatchObject({ providers: [], credentials: { tavily: { value: expect.any(String) } } });
  expect(JSON.stringify(rev)).not.toContain(localLiteral);
  const pinned = await manager.admission();
  const snapshot = await store.readSnapshot(pinned.snapshotId!);
  expect(JSON.stringify(snapshot)).not.toContain(localLiteral);
  expect(pinned.config.workspaces.instances.payments?.agent?.web_search?.credentials?.tavily).toEqual({ value: localLiteral });
  expect(pinned.config.workspaces.instances.docs?.agent?.web_search).toBeUndefined();
  for (const endpoint of ["/collections/workspace", "/revisions/1", `/fields?prefix=${target.join(".")}`]) {
    const response = await request(app, endpoint);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("<redacted>");
    expect(text).not.toContain(localLiteral);
  }
  const unauthorizedTarget = target.map(segment => segment === "payments" ? "docs" : segment);
  const rejected = await submit(1, "search-wrong-scope", [{ op: "set", path: unauthorizedTarget, value: "PAYMENTS_TAVILY" }]);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: "invalid_secret_env", path: unauthorizedTarget });
  const changedEndpoint = await submit(1, "search-wrong-destination", [
    { op: "set", path: target, value: "PAYMENTS_TAVILY" },
    { op: "set", path: ["agent", "web_search", "searxng", "endpoint"], value: "https://search.example.invalid" },
  ]);
  expect(changedEndpoint.status).toBe(400);
  expect(await changedEndpoint.json()).toMatchObject({ error: "invalid_secret_env", path: target });
  expect((await submit(1, "rotate-search-local", [{ op: "set", path: target, value: "PAYMENTS_TAVILY" }])).status).toBe(200);
  await store.close();
  store = await createSqliteConfigStore({ path: join(dir, "config.sqlite") });
  manager = runtime();
  app = make();
  expect((await manager.admission()).config.workspaces.instances.payments?.agent?.web_search?.credentials?.tavily).toBe("PAYMENTS_TAVILY");
  expect((await manager.resolveGeneration(pinned.snapshotId)).config.workspaces.instances.payments?.agent?.web_search?.credentials?.tavily)
    .toEqual({ value: localLiteral });
  expect((await manager.resolveGeneration(initial.snapshotId)).config.agent.web_search.credentials.tavily).toEqual({ value: "fixture-global-search" });
  expect((await submit(2, "inherit-search", [{ op: "unset", path: target }, { op: "unset", path: providers }])).status).toBe(200);
  expect((await manager.admission()).config.workspaces.instances.payments?.agent?.web_search).toBeUndefined();
});

it("publishes file-workspace SearXNG overrides and preserves pinned credentials", async () => {
  const file = {
    ...FILE_CONFIG,
    agent: { web_search: { enabled: true, providers: ["searxng"],
      searxng: { endpoint: "https://global-search.invalid" }, credentials: { searxng_token: { value: "file-search-fixture" } } } },
    workspaces: { instances: { payments: {}, docs: {} } },
  };
  manager = new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(file), fileDocument: file, fileDigest: DIGEST,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING });
  const app = makeApp({ ...apiOptions, store, fileConfig: file, formatVersion: 4, manager, secretSealing: SEALING });
  const submit = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const root = ["workspaces", "instances", "payments", "agent", "web_search"];
  const endpoint = [...root, "searxng", "endpoint"];
  const token = [...root, "credentials", "searxng_token"];
  const resolveSearch = (config: Parameters<typeof resolveAnalysisSelection>[0], workspace: string) =>
    resolveAnalysisSelection(config, workspace).agent?.web_search;
  const initial = await manager.admission();
  const custom = "https://payments-search.invalid/api";
  const changed = await submit(null, "searxng-endpoint", [{ op: "set", path: endpoint, value: custom }]);
  expect(changed.status, await changed.text()).toBe(200);
  const point = await manager.admission();
  expect(resolveSearch(point.config, "payments")?.credentials.searxng_token).toBeUndefined();
  expect(resolveSearch(point.config, "docs")?.credentials.searxng_token).toEqual({ value: "file-search-fixture" });
  const first = "payments-private-first";
  expect((await submit(1, "searxng-new-token", [{ op: "set", path: token, value: { value: first } }])).status).toBe(200);
  const pinned = await manager.admission();
  const second = "payments-private-rotated";
  expect((await submit(2, "searxng-rotate-token", [{ op: "set", path: token, value: { value: second } }])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")).toMatchObject({ searxng: { endpoint: custom },
    credentials: { searxng_token: { value: second } } });
  expect(resolveSearch((await manager.resolveGeneration(pinned.snapshotId)).config, "payments")?.credentials.searxng_token)
    .toEqual({ value: first });
  expect(resolveSearch((await manager.resolveGeneration(initial.snapshotId)).config, "payments")?.credentials.searxng_token)
    .toEqual({ value: "file-search-fixture" });
  expect(JSON.stringify(await store.readRevision(NAMESPACE, 3))).not.toContain(second);
  const panel = await (await request(app, "/collections/workspace")).text();
  expect(panel).toContain(custom);
  expect(panel).not.toContain(second);
  const moved = "https://payments-search.invalid/moved";
  expect((await submit(3, "searxng-endpoint-only", [{ op: "set", path: endpoint, value: moved }])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")?.credentials.searxng_token).toBeUndefined();
  const replacement = "payments-private-replacement";
  expect((await submit(4, "searxng-endpoint-and-new-token", [
    { op: "set", path: token, value: { value: replacement } }, { op: "set", path: endpoint, value: custom },
  ])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")?.credentials)
    .toEqual({ searxng_token: { value: replacement } });
  const username = [...root, "credentials", "searxng_basic_username"];
  const password = [...root, "credentials", "searxng_basic_password"];
  expect((await submit(5, "searxng-basic-rotation", [
    { op: "set", path: username, value: { value: "reviewer" } },
    { op: "set", path: password, value: { value: "basic-private-fixture" } },
  ])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")?.credentials).toEqual({
    searxng_basic_username: { value: "reviewer" }, searxng_basic_password: { value: "basic-private-fixture" },
  });
  const latest = "payments-private-latest";
  expect((await submit(6, "searxng-token-rotation", [{ op: "set", path: token, value: { value: latest } }])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")?.credentials)
    .toEqual({ searxng_token: { value: latest } });
  expect((await submit(7, "searxng-inherit", [{ op: "unset", path: endpoint }])).status).toBe(200);
  expect(resolveSearch((await manager.admission()).config, "payments")?.credentials)
    .toEqual({ searxng_token: { value: "file-search-fixture" } });
});

it.each(["global", "defaults"])("keeps a stored workspace credential when pinning the inherited SearXNG endpoint from %s", async (layer) => {
  const endpoint = "https://global-search.invalid";
  const file = {
    ...FILE_CONFIG,
    agent: { web_search: { enabled: true, providers: ["searxng"], ...(layer === "global" ? { searxng: { endpoint } } : {}) } },
    workspaces: { defaults: { agent: { web_search: layer === "defaults" ? { searxng: { endpoint } } : {} } }, instances: { payments: {} } },
  };
  manager = new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(file), fileDocument: file, fileDigest: DIGEST,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING });
  const app = makeApp({ ...apiOptions, store, fileConfig: file, formatVersion: 4, manager, secretSealing: SEALING });
  const submit = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const root = ["workspaces", "instances", "payments", "agent", "web_search"];
  const endpointPath = [...root, "searxng", "endpoint"];
  const tokenPath = [...root, "credentials", "searxng_token"];
  const secret = "payments-private-inherited-endpoint";
  expect((await submit(null, "workspace-token-first", [{ op: "set", path: tokenPath, value: { value: secret } }])).status).toBe(200);
  const initial = await manager.admission();
  const pinned = await submit(1, "pin-inherited-endpoint", [{ op: "set", path: endpointPath, value: endpoint }]);
  expect(pinned.status, await pinned.text()).toBe(200);
  const current = await manager.admission();
  expect(resolveAnalysisSelection(current.config, "payments").agent?.web_search)
    .toMatchObject({ searxng: { endpoint }, credentials: { searxng_token: { value: secret } } });
  expect(JSON.stringify(await store.readRevision(NAMESPACE, 2))).not.toContain(secret);
  expect(resolveAnalysisSelection((await manager.resolveGeneration(initial.snapshotId)).config, "payments")
    .agent?.web_search.credentials.searxng_token).toEqual({ value: secret });
});

it("rotates SearXNG auth schemes without reviving stale same-layer credentials", async () => {
  const file = {
    ...FILE_CONFIG,
    agent: { web_search: { enabled: true, providers: ["searxng"], searxng: { endpoint: "https://global-search.invalid" } } },
    workspaces: { instances: {
      tokenFile: { agent: { web_search: { credentials: { searxng_token: { value: "file-token-fixture" } } } } },
      basicFile: { agent: { web_search: { credentials: {
        searxng_basic_username: { value: "file-user" }, searxng_basic_password: { value: "file-password" },
      } } } },
    } },
  };
  manager = new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(file), fileDocument: file, fileDigest: DIGEST,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING });
  const app = makeApp({ ...apiOptions, store, fileConfig: file, formatVersion: 4, manager, secretSealing: SEALING });
  const submit = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const path = (workspace: string, name: string) => ["workspaces", "instances", workspace, "agent", "web_search", "credentials", name];
  const credentials = async (workspace: string) =>
    resolveAnalysisSelection((await manager.admission()).config, workspace).agent?.web_search.credentials;
  expect((await submit(null, "file-token-to-basic", [
    { op: "set", path: path("tokenFile", "searxng_basic_username"), value: { value: "database-user" } },
    { op: "set", path: path("tokenFile", "searxng_basic_password"), value: { value: "database-password" } },
  ])).status).toBe(200);
  expect(await credentials("tokenFile")).toEqual({
    searxng_basic_username: { value: "database-user" }, searxng_basic_password: { value: "database-password" },
  });
  expect((await submit(1, "database-basic-to-token", [
    { op: "set", path: path("tokenFile", "searxng_token"), value: { value: "database-token" } },
  ])).status).toBe(200);
  expect(await credentials("tokenFile")).toEqual({ searxng_token: { value: "database-token" } });
  expect((await submit(2, "restore-file-token", [
    { op: "unset", path: path("tokenFile", "searxng_token") },
  ])).status).toBe(200);
  expect(await credentials("tokenFile")).toEqual({ searxng_token: { value: "file-token-fixture" } });

  expect((await submit(3, "file-basic-to-token", [
    { op: "set", path: path("basicFile", "searxng_token"), value: { value: "database-token" } },
  ])).status).toBe(200);
  expect(await credentials("basicFile")).toEqual({ searxng_token: { value: "database-token" } });
  expect((await submit(4, "restore-file-basic", [
    { op: "unset", path: path("basicFile", "searxng_token") },
  ])).status).toBe(200);
  expect(await credentials("basicFile")).toEqual({
    searxng_basic_username: { value: "file-user" }, searxng_basic_password: { value: "file-password" },
  });
});

it("seals machine API credentials and preserves masked entries by ID across a revision", async () => {
  const file = { ...FILE_CONFIG, workspaces: { instances: { payments: { review_api: { branches: { stable: { svn_path: "branches/stable" } } } } } } };
  manager = new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(file), fileDocument: file, fileDigest: DIGEST,
    store, namespace: NAMESPACE, baseDir: dir, secretSealing: SEALING });
  const app = makeApp({ ...apiOptions, store, fileConfig: file, formatVersion: 4, manager, secretSealing: SEALING });
  const put = (baseRevision: number | null, operationId: string, operations: unknown[]) =>
    request(app, "/changesets", { method: "POST", body: { baseRevision, operationId, operations } });
  const workspace = ["workspaces", "instances", "payments", "review_api", "tokens"];
  const branches = ["workspaces", "instances", "payments", "review_api", "branches"];
  const alice = Buffer.alloc(32, 7).toString("base64url");
  const bob = Buffer.alloc(32, 11).toString("base64url");
  const global = { id: "global-ci", principal: "ci", workspaces: ["payments"], scopes: ["review:read"], secret: { value: alice } };
  const scoped = { id: "private-ci", principal: "ci", scopes: ["review:create"], secret: { value: bob } };
  const first = await put(null, "machine-api-initial", [
    { op: "set", path: ["review_api"], value: { enabled: true, tokens: [global] } },
    { op: "set", path: workspace, value: [scoped] },
    { op: "set", path: branches, value: { secret: { p4_depot: "//depot/main/..." } } },
  ]);
  expect(first.status, await first.text()).toBe(200);
  const before = await manager.admission();
  const globalView = await (await request(app, "/globals?prefix=review_api")).text();
  const workspaceView = await (await request(app, "/collections/workspace")).text();
  const fieldView = await (await request(app, "/fields?prefix=review_api")).text();
  for (const view of [globalView, workspaceView, fieldView, JSON.stringify(await store.readRevision(NAMESPACE, 1)),
    JSON.stringify(await store.readSnapshot(before.snapshotId!))]) {
    expect(view).not.toContain(alice);
    expect(view).not.toContain(bob);
  }
  expect(JSON.parse(globalView)).toMatchObject({ value: { tokens: [{ ...global, secret: "<redacted>" }] } });
  expect(JSON.parse(workspaceView)).toMatchObject({ collections: { workspace: { records: [{
    name: "payments", reviewApiOverride: { tokens: [{ ...scoped, secret: "<redacted>" }] },
  }] } } });
  expect(workspaceView).toContain('"branches":[["secret",{"p4_depot":"//depot/main/..."}]]');
  const second = await put(1, "machine-api-rotation", [{ op: "set", path: workspace, value: [
    { id: scoped.id, principal: scoped.principal, scopes: scoped.scopes },
    { ...scoped, id: "private-next", secret: { value: Buffer.alloc(32, 13).toString("base64url") } },
  ] }]);
  expect(second.status, await second.text()).toBe(200);
  const after = await manager.admission();
  expect(compileReviewApiTokenIndex(after.config, NAMESPACE)?.authenticate(`Bearer aicr_v1.private-ci.${bob}`, Date.now())?.keyId)
    .toBe("private-ci");
  expect((await manager.resolveGeneration(before.snapshotId)).config.workspaces.instances.payments?.review_api?.tokens).toHaveLength(1);
  expect(after.config.workspaces.instances.payments?.review_api?.branches).toEqual({ secret: { p4_depot: "//depot/main/..." } });
  const restored = await put(2, "machine-api-restore-file-branches", [{ op: "unset", path: branches }]);
  expect(restored.status, await restored.text()).toBe(200);
  expect((await manager.admission()).config.workspaces.instances.payments?.review_api?.branches).toEqual({ stable: { svn_path: "branches/stable" } });
  const cleared = await put(3, "machine-api-clear-global-tokens", [{ op: "set", path: ["review_api", "tokens"], value: [] }]);
  expect(cleared.status, await cleared.text()).toBe(200);
  expect(await (await request(app, "/globals?prefix=review_api.tokens")).json()).toMatchObject({ value: [] });
});

describe("config api auth (A01/A02)", () => {
  it("P6 offers approved unused secret names without enumerating the environment", async () => {
    const envLookup = vi.fn(() => "private-value");
    const response = await request(makeApp({ ...apiOptions, envLookup }), "/options/secret_envs");
    expect(await response.json()).toMatchObject({ source: "secret_envs", head: null, fileDigest: DIGEST,
      options: [{ value: "KNOWN_ENV", label: "KNOWN_ENV" }] });
    expect(envLookup.mock.calls).toEqual([["KNOWN_ENV"]]);
  });

  it.each(["constructor", "toString", "__proto__"])("P6 rejects inherited options source %s", async (source) => {
    const response = await request(makeApp(), `/options/${source}`);
    expect(response.status).toBe(400);
  });

  it.each(["<redacted>", "http://localhost/?key=%3Credacted%3E"])("P6 rejects redaction placeholders before persistence: %s", async (base_url) => {
    const response = await request(makeApp(), "/changesets", { method: "POST", body: { baseRevision: null, operationId: "masked-value",
      operations: [{ op: "create", collection: "providers", record: { id: "masked", name: "masked", enabled: true, value: { id: "masked", kind: "ollama", base_url } } }] } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_field_type" });
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("A07: prefixed replicas share persisted sessions and report activation versions", async () => {
    const replicaStore = await createSqliteConfigStore({ path: join(dir, "config.sqlite") });
    const replicaManager = new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(FILE_CONFIG), fileDocument: FILE_CONFIG,
      fileDigest: DIGEST, store: replicaStore, namespace: NAMESPACE, baseDir: dir });
    const session = await createAdminSession({ config: ADMIN, sessions: store }, "admin", "secret-password");
    const headers = { authorization: `Bearer ${session!.token}`, "content-type": "application/json" };
    const first = createServerApp({ pathPrefix: "/aicr", configApi: { ...apiOptions, sessionStore: store } });
    const second = createServerApp({ pathPrefix: "/aicr", configApi: { ...apiOptions, store: replicaStore, sessionStore: replicaStore, manager: replicaManager } });
    try {
      const saved = await first.request("/aicr/api/admin/config/changesets", { method: "POST", headers,
        body: JSON.stringify({ baseRevision: null, fileDigest: DIGEST, operationId: "replica-save", operations: [providerCreate("shared")] }) });
      expect(saved.status).toBe(200);
      expect((await first.request("/aicr/api/admin/config/status", { headers })).status).toBe(200);
      const status = await second.request("/aicr/api/admin/config/status", { headers });
      expect(status.status).toBe(200);
      const body = await status.json() as { instances: { ready: boolean; version: { databaseRevision: number } }[] };
      expect(body.instances).toHaveLength(2);
      expect(body.instances.every(instance => instance.ready && instance.version.databaseRevision === 1)).toBe(true);
      expect((await second.request("/api/admin/config/status", { headers })).status).toBe(404);
    } finally { replicaManager.close(); await replicaStore.close(); }
  });

  it("A13: direct API writes require an approved credential purpose", async () => {
    const envLookup = vi.fn(() => "private-process-value");
    const app = makeApp({ ...apiOptions, envLookup });
    const forbidden = await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "forbidden-env",
      operations: [{ op: "create", collection: "providers", record: { id: "db-openai", name: "db-openai", enabled: true,
        value: { id: "db-openai", kind: "openai_compatible", api_key_env: "PRIVATE_PROCESS_ENV" } } }] } });
    expect(forbidden.status).toBe(400);
    expect(await forbidden.json()).toMatchObject({ code: "invalid_secret_env" });
    expect(envLookup).not.toHaveBeenCalled();
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("A14/A15: malicious notes remain JSON data; cross-origin mutations do not write or log payloads", async () => {
    const logs = [vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const app = makeApp();
    const note = '<img src=x onerror="fetch(\'/secret\')">';
    const operation = { op: "create", collection: "providers", record: { id: "text", name: "text", enabled: true, note, value: { id: "text", kind: "ollama" } } };
    const body = { baseRevision: null, operationId: "malicious-note", operations: [operation] };
    const denied = await request(app, "/changesets", { method: "POST", body, headers: { origin: "https://external.example" } });
    expect(denied.status).toBe(403);
    expect(await store.readHead(NAMESPACE)).toBeNull();
    expect((await request(app, "/changesets", { method: "POST", body, headers: { origin: "http://localhost" } })).status).toBe(200);
    const read = await request(app, "/revisions/1");
    expect(read.headers.get("content-type")).toContain("application/json");
    expect(await read.text()).toContain("onerror");
    for (const log of logs) { expect(JSON.stringify(log.mock.calls)).not.toContain("onerror"); log.mockRestore(); }
  });

  it("rejects unauthenticated requests on every endpoint", async () => {
    const app = makeApp();
    for (const [path, method] of [
      ["/", "GET"],
      ["/status", "GET"],
      ["/schema", "GET"],
      ["/collections/provider", "GET"],
      ["/fields?page=review", "GET"],
      ["/globals?prefix=review", "GET"],
      ["/builtin-assets", "GET"],
      ["/provider-presets", "GET"],
      ["/changesets", "POST"],
      ["/validate", "POST"],
    ] as const) {
      const response = await request(app, path, { method, body: method === "GET" ? undefined : { operations: [] }, token: null });
      expect([path, response.status]).toEqual([path, 401]);
    }
  });

  it("rejects invalid tokens with 401", async () => {
    const app = makeApp();
    const response = await request(app, "/", { token: "not-a-real-token" });
    expect(response.status).toBe(401);
  });
});

describe("config api GET / (A05 redaction + shape)", () => {
  it.each(["templates", "prompts"] as const)("preserves %s document text through validation, persistence, reads and restore", async (collection) => {
    const app = makeApp();
    const kind = collection === "templates" ? "template" : "prompt";
    const document = "https://example.test/guide?token=EXAMPLE#section";
    const create = { op: "create", collection, record: { id: "secret", name: "example_env", enabled: true, value: document } };
    const validated = await request(app, "/validate", { method: "POST", body: { operations: [create] } });
    expect(await validated.json()).toMatchObject({ valid: true, sealableSecrets: false,
      diff: { entities: { added: [`${collection}/example_env`] } },
      affected: [{ kind: collection, id: "example_env", value: document }] });
    const saved = await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "document-create", operations: [create] } });
    expect(saved.status).toBe(200);
    const read = await request(app, `/collections/${kind}`);
    expect(await read.json()).toMatchObject({ collections: { [kind]: { records: [{ value: document, effectiveValue: document }] } } });
    const revision = await request(app, "/revisions/1");
    expect(await revision.json()).toMatchObject({ document: { entities: { [collection]: { secret: { value: document } } } },
      audit: [{ entityRefs: [`+${collection}/example_env`] }] });
    const updated = await request(app, "/changesets", { method: "POST", body: { baseRevision: 1, operationId: "document-update",
      operations: [{ op: "update", collection, recordId: "secret", value: "Use <redacted> when documenting secrets." }] } });
    expect(updated.status).toBe(200);
    const restored = await request(app, "/revisions/1/restore", { method: "POST", body: { baseRevision: 2, operationId: "document-restore" } });
    expect(restored.status).toBe(200);
    expect((await store.readRevision(NAMESPACE, 3))?.document).toMatchObject({ entities: { [collection]: { secret: { value: document } } } });
  });

  it("keeps file-owned template and prompt content intact in records and field views", async () => {
    const document = "https://example.test/guide#section";
    const app = makeApp({ ...apiOptions, fileConfig: { ...FILE_CONFIG,
      outputs: { templates: { token: document } }, prompts: { system: { token: document } } } });
    const templates = await (await request(app, "/collections/template")).json();
    expect(templates.collections.template.records[0]).toMatchObject({ value: document, effectiveValue: document, readonly: true });
    const prompts = await (await request(app, "/collections/prompt")).json();
    expect(prompts.collections.prompt.records[0]).toMatchObject({ value: document, effectiveValue: document, readonly: true });
    const templateFields = await (await request(app, "/fields?prefix=outputs.templates")).json();
    const promptFields = await (await request(app, "/fields?prefix=prompts.system")).json();
    expect([...templateFields.fields, ...promptFields.fields]).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "outputs.templates.token", effectiveValue: document }),
      expect.objectContaining({ path: "prompts.system.token", effectiveValue: document }),
    ]));
  });

  it("reports head, collections, and secret env presence without values", async () => {
    const app = makeApp();
    // Publish a provider that references an env var name.
    await request(app, "/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "op-get-1",
        operations: [{
          op: "create",
          collection: "providers",
          record: { id: "db-openai", name: "db-openai", enabled: true, value: { id: "db-openai", kind: "openai_compatible", api_key_env: "KNOWN_ENV" } },
        }],
      },
    });

    const response = await request(app, "/");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      head: { activeRevision: number } | null;
      collections: { provider: { count: number } };
      secretEnvs: { name: string; present: boolean }[];
    };
    expect(body.head?.activeRevision).toBe(1);
    expect(body.collections.provider.count).toBe(2);
    expect(body.collections.provider).not.toHaveProperty("records");
    expect(body).not.toHaveProperty("fields");
    expect(body).not.toHaveProperty("globals");
    expect(body.secretEnvs).toContainEqual({ name: "KNOWN_ENV", present: true });
    expect(JSON.stringify(body)).not.toContain("only-in-process-secret-value");
    const providers = await (await request(app, "/collections/provider")).json() as {
      collections: { provider: { records: { id: string }[] } };
    };
    expect(providers.collections.provider.records.map((record) => record.id)).toContain("db-openai");
  });

  it("rejects new literal credentials instead of persisting them", async () => {
    const app = makeApp();
    const response = await request(app, "/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "op-redact-1",
        operations: [{
          op: "create",
          collection: "channels",
          record: { id: "ch", name: "ch", enabled: true, value: { name: "ch", kind: "feishu_bot", webhook_url_env: "FEISHU_URL", api_token: "super-secret-token-value" } },
        }],
      },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_secret_env" });
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });
});

describe("config api schema endpoint", () => {
  it("exposes the inventory, entity kinds, and channel kinds", async () => {
    const app = makeApp();
    const response = await request(app, "/schema");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      entityCollections: { kind: string }[];
      channelKinds: string[];
      inventory: { path: string; wired: boolean }[];
    };
    expect(body.entityCollections.map((entry) => entry.kind)).toContain("provider");
    expect(body.channelKinds).toContain("feishu_bot");
    expect(body.inventory.length).toBeGreaterThan(100);
    expect(body.inventory.some((row) => row.path === "config_sources.database.enabled" && row.wired)).toBe(true);
  });

  it("exposes curated LLM provider presets without credentials", async () => {
    const app = makeApp();
    const response = await request(app, "/provider-presets");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      providerPresets: {
        id: string; kind: string; baseUrl: string; apiKeyEnv: string;
        catalogProvider: string; suggestedModels: string[];
      }[];
    };
    expect(Array.isArray(body.providerPresets)).toBe(true);
    const zhipu = body.providerPresets.find((preset) => preset.id === "zhipuai-coding-plan-anthropic");
    expect(zhipu).toMatchObject({
      kind: "anthropic",
      baseUrl: "https://open.bigmodel.cn/api/anthropic",
      catalogProvider: "zhipuai-coding-plan",
    });
    expect(body.providerPresets.some((preset) => preset.id === "kimi-for-coding")).toBe(true);
    for (const preset of body.providerPresets) {
      // Presets carry endpoint metadata only; credential-shaped fields must
      // never appear (api keys stay env references or user-entered literals).
      expect(Object.keys(preset).sort()).toEqual(
        expect.arrayContaining(["id", "label", "kind", "baseUrl", "apiKeyEnv", "catalogProvider", "docsUrl", "suggestedModels"]),
      );
      expect(preset).not.toHaveProperty("apiKey");
    }
  });
});

describe("config api validate + preview-route (A09)", () => {
  const draftOperations: ConfigChangesetOperation[] = [
    { op: "create", collection: "workspaces", record: { id: "draft-workspace", name: "draft-workspace", enabled: true,
      value: { match: [{ source: { repo_ref: { exact: "acme/x" } } }], work_path: "{{segment git.repository}}" } } },
    { op: "create", collection: "routes", record: { id: "draft-route", name: "draft-route", enabled: true,
      value: { id: "draft-route", enabled: true, priority: 100, workspace: "draft-workspace", match: { triggers: ["t"], target_kinds: ["push"] } } } },
  ];

  it("previews staged workspace and routing edits without committing or installing them", async () => {
    const app = makeApp({ ...apiOptions, fileConfig: { ...apiOptions.fileConfig, triggers: [{ name: "t", kind: "github", token_env: "GH_TOKEN" }] } });
    const response = await request(app, "/preview-route", { method: "POST", body: {
      event: { triggerName: "t", targetKind: "push", repoRef: "acme/x" },
      draft: { baseRevision: null, fileDigest: "0".repeat(64), operations: draftOperations },
    } });
    const preview = await response.json() as { workspaceInstanceId: string; layout: Record<string, unknown> };
    expect(preview).toMatchObject({ status: "matched", workspace: "draft-workspace", routeRuleId: "draft-route" });
    expect(preview.workspaceInstanceId).toMatch(/^[a-f0-9]{64}$/u);
    expect(preview.layout).toMatchObject({
      instanceRoot: `workspaces/x/${preview.workspaceInstanceId}`,
      sourceRoot: `workspaces/x/${preview.workspaceInstanceId}/source`,
      agentDir: `workspaces/x/${preview.workspaceInstanceId}/agent`,
    });
    expect(response.status).toBe(200);
    expect(await store.readHead(NAMESPACE)).toBeNull();
    expect(await store.listRevisions(NAMESPACE)).toEqual([]);
    expect(await store.readAudit(NAMESPACE)).toEqual([]);
  });

  it("rejects a stale database revision for a route preview", async () => {
    const response = await request(makeApp(), "/preview-route", { method: "POST", body: {
      event: { triggerName: "t", targetKind: "push" }, draft: { baseRevision: 1, operations: draftOperations },
    } });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "revision_conflict" });
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("does not offer forbidden variables and supplies valid nullable completion expressions", async () => {
    const response = await request(makeApp(), "/options/path_template_variables");
    const { options } = await response.json() as { options: { value: string; label: string; insertText?: string; disabled?: boolean }[] };
    expect(options).toContainEqual({ value: "git.repository", label: "git.repository", insertText: "{{segment git.repository}}" });
    expect(options).toContainEqual({ value: "git.branch", label: "git.branch", insertText: '{{segment (default git.branch "unknown")}}' });
    expect(options.find((option: { value: string }) => option.value === "event.actor")).toMatchObject({ disabled: true });
  });

  it("validate reports issues without writing", async () => {
    const app = makeApp();
    const before = await store.readHead(NAMESPACE);
    const response = await request(app, "/validate", {
      method: "POST",
      body: { operations: [{ op: "set", path: ["review", "max_files"], value: 5 }] },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { valid: boolean };
    expect(body.valid).toBe(true);
    expect(await store.readHead(NAMESPACE)).toEqual(before);
  });

  it("preview-route answers from the current effective config", async () => {
    const app = makeApp();
    const response = await request(app, "/preview-route", {
      method: "POST",
      body: { event: { triggerName: "t", targetKind: "push", repoRef: "acme/x" } },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { status: string };
    expect(typeof body.status).toBe("string");
  });

  it("preview-route validates nullable string provider fields", async () => {
    const event = { triggerName: "t", targetKind: "push", providerFields: { text: "value", empty: null } };
    const accepted = await request(makeApp(), "/preview-route", { method: "POST", body: { event } });
    expect(accepted.status).toBe(200);
    const rejected = await request(makeApp(), "/preview-route", {
      method: "POST",
      body: { event: { ...event, providerFields: { invalid: 1 } } },
    });
    expect(rejected.status).toBe(400);
  });

  it("rejects malformed DTOs with field-level issues", async () => {
    const app = makeApp();
    const response = await request(app, "/validate", {
      method: "POST",
      body: { operations: [{ op: "set", path: ["__proto__", "x"], value: 1 }] },
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; issues: { path: string[] }[] };
    expect(body.error).toBe("invalid_request");
    expect(body.issues[0]?.path).toContain("path");
  });
});

describe("config api changesets (A10/A12/A13/H13)", () => {
  it("publishes, installs the generation, and stays idempotent per operationId", async () => {
    const app = makeApp();
    const publishBody = {
      baseRevision: null,
      operationId: "op-publish-1",
      operations: [providerCreate("db-main")],
    };
    const first = await request(app, "/changesets", { method: "POST", body: publishBody });
    expect(first.status).toBe(200);
    const body = await first.json() as { status: string; snapshotId: string; revision: { revision: number } };
    expect(body.status).toBe("committed");
    expect(body.revision.revision).toBe(1);
    // The local generation installed (H01 surface).
    expect(manager.current().snapshotId).toBe(body.snapshotId);
    expect(manager.current().config.llm.providers.map((provider) => provider.id).sort()).toEqual(["db-main", "file-main"]);

    // Same operationId + same content → same revision, no duplicate.
    const retry = await request(app, "/changesets", { method: "POST", body: publishBody });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { revision: { revision: number } }).revision.revision).toBe(1);
  });

  it("same operationId with different content → 409 operation_conflict", async () => {
    const app = makeApp();
    await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "op-conflict", operations: [providerCreate("a")] } });
    const clash = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-conflict", operations: [providerCreate("b")] },
    });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { error: string }).error).toBe("operation_conflict");
  });

  it("stale baseRevision → 409 revision_conflict with the current head", async () => {
    const app = makeApp();
    await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "op-cas-1", operations: [providerCreate("a")] } });
    const stale = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-cas-2", operations: [providerCreate("b")] },
    });
    expect(stale.status).toBe(409);
    const body = await stale.json() as { error: string; headRevision: number };
    expect(body.error).toBe("revision_conflict");
    expect(body.headRevision).toBe(1);
  });

  it("invalid references fail atomically with field-level errors (C02/C03)", async () => {
    const app = makeApp();
    const response = await request(app, "/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "op-bad-ref-1",
        operations: [{
          op: "create",
          collection: "channels",
          record: { id: "ch", name: "ch", enabled: true, value: { name: "ch", kind: "gitea_issue" } },
        }, {
          op: "set",
          path: ["outputs", "routes", "default", "summary"],
          value: ["missing-channel"],
        }],
      },
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_reference");
    expect(body.message).toContain("missing-channel");
    // Nothing committed.
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("bootstrap paths are rejected (A13/C05)", async () => {
    const app = makeApp();
    const response = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-bootstrap-1", operations: [{ op: "set", path: ["server", "port"], value: 9999 }] },
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("bootstrap_readonly");
  });

  it("committed_activating surfaces as 202 when the install hook fails", async () => {
    const install = vi.spyOn(manager, "install").mockRejectedValue(new Error("install exploded"));
    const admission = vi.spyOn(manager, "admission").mockRejectedValue(new Error("activation unavailable"));
    const app = makeApp();
    const response = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-activating-1", operations: [providerCreate("late")] },
    });
    expect(response.status).toBe(202);
    const body = await response.json() as { status: string; stage: string };
    expect(body.status).toBe("committed_activating");
    expect(body.stage).toBe("install");
    // The operation is queryable (H14).
    const query = await request(app, "/operations/op-activating-1");
    expect(query.status).toBe(202);
    expect(((await query.json()) as { status: string }).status).toBe("committed_activating");
    install.mockRestore();
    admission.mockRestore();
    const recovered = await request(app, "/operations/op-activating-1");
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ status: "committed", runtime: { databaseRevision: 1 } });
  });
});

describe("config api revisions (A11)", () => {
  it("restore republishes a historical revision as a higher revision", async () => {
    const app = makeApp();
    await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "op-rev-1", operations: [providerCreate("v1-provider")] } });
    await request(app, "/changesets", { method: "POST", body: { baseRevision: 1, operationId: "op-rev-2", operations: [{ op: "delete", collection: "providers", recordId: "v1-provider" }] } });

    const list = await request(app, "/revisions");
    expect(((await list.json()) as { revisions: unknown[] }).revisions).toHaveLength(2);

    const restore = await request(app, "/revisions/1/restore", {
      method: "POST",
      body: { baseRevision: 2, operationId: "op-restore-1" },
    });
    expect(restore.status).toBe(200);
    const body = await restore.json() as { status: string; revision: { revision: number } };
    expect(body.status).toBe("committed");
    expect(body.revision.revision).toBe(3);
    // The restored generation includes the provider again.
    expect(manager.current().config.llm.providers.map((provider) => provider.id)).toContain("v1-provider");

    const detail = await request(app, "/revisions/1");
    expect(detail.status).toBe(200);
    const detailBody = await detail.json() as { revision: { revision: number }; audit: { action: string }[] };
    expect(detailBody.revision.revision).toBe(1);
    expect(detailBody.audit[0]?.action).toBe("publish");
  });

  it("unknown revisions 404", async () => {
    const app = makeApp();
    expect((await request(app, "/revisions/99")).status).toBe(404);
    expect((await request(app, "/operations/op-none")).status).toBe(404);
  });

  it("missing base/target revisions report 404, not a generic 400", async () => {
    const app = makeApp();
    const changeset = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: 99, operationId: "op-missing-base", operations: [{ op: "set", path: ["review", "max_files"], value: 1 }] },
    });
    expect(changeset.status).toBe(404);
    expect(await changeset.json()).toMatchObject({ code: "entity_not_found" });
    const restore = await request(app, "/revisions/99/restore", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-restore-missing" },
    });
    expect(restore.status).toBe(404);
  });
});

describe("config api request limits (A08)", () => {
  it("rejects oversized bodies with 413", async () => {
    const app = makeApp({ ...apiOptions, maxBodyBytes: 200 });
    const response = await request(app, "/validate", {
      method: "POST",
      body: { operations: [{ op: "set", path: ["review", "max_files"], value: "x".repeat(500) }] },
    });
    expect(response.status).toBe(413);
  });
});

describe("config api status", () => {
  it("reports the durable head and generation state", async () => {
    const app = makeApp();
    await request(app, "/changesets", { method: "POST", body: { baseRevision: null, operationId: "op-status-1", operations: [providerCreate("s")] } });
    const response = await request(app, "/status");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      head: { activeRevision: number } | null;
      manager: { snapshotId: string | null; databaseRevision: number | null } | null;
    };
    expect(body.head?.activeRevision).toBe(1);
    expect(body.manager?.databaseRevision).toBe(1);
    expect(body.manager?.snapshotId).not.toBeNull();
  });
});

describe("config api literal credentials (sealed at rest)", () => {
  const sealing = SEALING;

  it("retries a literal publication without changing the immutable snapshot", async () => {
    const app = makeApp(sealedOptions());
    const body = { baseRevision: null, operationId: "literal-retry", operations: [triggerCreate("retry")] };
    const first = await request(app, "/changesets", { method: "POST", body });
    expect(first.status).toBe(200);
    const original = await first.json();
    const retry = await request(app, "/changesets", { method: "POST", body });
    expect(await retry.json()).toEqual(original);
    expect(retry.status).toBe(200);
  });

  it.each(["enc:v1.broken", createConfigSecretSealing(Buffer.alloc(32, 9)).seal("foreign", "token")])(
    "rejects unreadable ciphertext before committing: %s", async (ciphertext) => {
      const operation = { op: "create", collection: "triggers", record: { id: "invalid", name: "invalid", enabled: true,
        value: { name: "invalid", kind: "gitea", token: ciphertext } } };
      const app = makeApp(sealedOptions());
      const validation = await request(app, "/validate", { method: "POST", body: { operations: [operation] } });
      expect(await validation.json()).toMatchObject({ valid: false });
      const response = await request(app, "/changesets", { method: "POST", body: {
        baseRevision: null, operationId: "invalid-ciphertext", operations: [operation],
      } });
      expect(response.status).toBe(400);
      expect(await store.readHead(NAMESPACE)).toBeNull();
    },
  );

  it("round-trips search credential maps through the read view and clears a literal global leaf", async () => {
    const app = makeApp(sealedOptions());
    const create = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "search-literal", operations: [
        { op: "set", path: ["agent", "web_search", "credentials"], value: { exa: { value: "search-secret" } } },
      ],
    } });
    expect(create.status, await create.text()).toBe(200);
    const view = await (await request(app, "/globals?prefix=agent.web_search")).json() as { value: { credentials: unknown } };
    expect(view.value.credentials).toEqual({ exa: { value: "<redacted>" } });
    const clear = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: 1, operationId: "clear-search-literal", operations: [{ op: "set", path: ["agent", "web_search", "credentials", "exa"], value: null }],
    } });
    expect(clear.status).toBe(200);
    expect((await manager.captureForTask()).config.agent.web_search.credentials).not.toHaveProperty("exa");
  });

  it("restores a sealed revision and rejects a restore with a missing retired key before commit", async () => {
    const app = makeApp(sealedOptions());
    const create = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "restore-seed", operations: [triggerCreate("restore")],
    } });
    expect(create.status).toBe(200);
    const restore = await request(app, "/revisions/1/restore", { method: "POST", body: { baseRevision: 1, operationId: "restore-literal" } });
    expect(restore.status).toBe(200);
    expect((await manager.captureForTask()).config.triggers.find(trigger => trigger.name === "restore")?.token).toBe("gtok-plain-secret");
    const wrongKey = makeApp({ ...apiOptions, secretSealing: createConfigSecretSealing(Buffer.alloc(32, 9)) });
    const rejected = await request(wrongKey, "/revisions/1/restore", { method: "POST", body: { baseRevision: 2, operationId: "restore-wrong-key" } });
    expect(rejected.status).toBe(400);
    expect((await store.readHead(NAMESPACE))?.activeRevision).toBe(2);
  });

  function triggerCreate(name: string): unknown {
    return {
      op: "create", collection: "triggers",
      record: { id: `rec-${name}`, name, enabled: true, value: { name, kind: "gitea", base_url: "https://gitea.example", token: "gtok-plain-secret" } },
    };
  }

  function sealedOptions(): ConfigApiOptions {
    return { ...apiOptions, secretSealing: sealing };
  }

  it("validate reports the literal and fails closed without a sealing key", async () => {
    const keyless = await request(makeApp(), "/validate", { method: "POST", body: { operations: [triggerCreate("v-keyless")] } });
    const keylessBody = await keyless.json() as { valid: boolean; issue?: { code: string } };
    expect(keylessBody.valid).toBe(false);
    expect(keylessBody.issue?.code).toBe("secrets_key_missing");

    const keyed = await request(makeApp(sealedOptions()), "/validate", { method: "POST", body: { operations: [triggerCreate("v-keyed")] } });
    const keyedBody = await keyed.json() as { valid: boolean; sealableSecrets?: boolean };
    expect(keyedBody.valid).toBe(true);
    expect(keyedBody.sealableSecrets).toBe(true);
  });

  it("publish without a sealing key fails closed and commits nothing", async () => {
    const response = await request(makeApp(), "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-literal-keyless", operations: [triggerCreate("t-keyless")] },
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error?: string };
    expect(body.error).toBe("secrets_key_missing");
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("publish seals literals before persistence, redacts reads, and keeps secrets across redacted round-trips", async () => {
    const app = makeApp(sealedOptions());
    const create = await request(app, "/changesets", {
      method: "POST",
      body: { baseRevision: null, operationId: "op-literal-sealed", operations: [triggerCreate("t-sealed")] },
    });
    expect(create.status).toBe(200);

    // The durable revision holds ciphertext only.
    const headState = await store.readHead(NAMESPACE);
    const head = headState?.activeRevision ?? null;
    const revision = head === null ? null : await store.readRevision(NAMESPACE, head);
    const storedDoc = JSON.stringify(revision?.document);
    expect(storedDoc).not.toContain("gtok-plain-secret");
    const storedTrigger = revision?.document.entities?.triggers?.["rec-t-sealed"]?.value as Record<string, unknown>;
    expect(String(storedTrigger.token)).toMatch(/^enc:v1\./u);

    // Reads redact the literal; the runtime generation resolves plaintext.
    const view = await (await request(app, "/collections/trigger")).json() as { collections: { trigger: { records: { name: string; value: Record<string, unknown> }[] } } };
    const viewTrigger = view.collections.trigger.records.find((record) => record.name === "t-sealed")!;
    expect(viewTrigger.value.token).toBe("<redacted>");
    const generation = await manager.captureForTask();
    const runtimeTrigger = (generation.config as { triggers: Record<string, unknown>[] }).triggers.find((t) => t.name === "t-sealed")!;
    expect(runtimeTrigger.token).toBe("gtok-plain-secret");

    // Redacted round-trip: an update that omits the masked token keeps it.
    const update = await request(app, "/changesets", {
      method: "POST",
      body: {
        baseRevision: head, operationId: "op-literal-keep",
        operations: [{ op: "update", collection: "triggers", recordId: "rec-t-sealed", value: { name: "t-sealed", kind: "gitea", base_url: "https://gitea2.example" } }],
      },
    });
    expect(update.status).toBe(200);
    const after = await store.readRevision(NAMESPACE, 2);
    const afterTrigger = after?.document.entities?.triggers?.["rec-t-sealed"]?.value as Record<string, unknown>;
    expect(String(afterTrigger.token)).toMatch(/^enc:v1\./u);
    expect(afterTrigger.base_url).toBe("https://gitea2.example");
    const generation2 = await manager.captureForTask();
    const runtimeTrigger2 = (generation2.config as { triggers: Record<string, unknown>[] }).triggers.find((t) => t.name === "t-sealed")!;
    expect(runtimeTrigger2.token).toBe("gtok-plain-secret");

    // Explicit null clears the stored secret.
    const clear = await request(app, "/changesets", {
      method: "POST",
      body: {
        baseRevision: 2, operationId: "op-literal-clear",
        operations: [{ op: "update", collection: "triggers", recordId: "rec-t-sealed", value: { name: "t-sealed", kind: "gitea", token: null } }],
      },
    });
    expect(clear.status).toBe(200);
    const cleared = await store.readRevision(NAMESPACE, 3);
    expect(cleared?.document.entities?.triggers?.["rec-t-sealed"]?.value).not.toHaveProperty("token");
  });
});

describe("config API regression boundaries", () => {
  it.each([
    { op: "set", path: ["review", "max_files"] },
    { op: "update", collection: "providers", recordId: "db" },
    { op: "create", collection: "providers", record: { id: "db", name: "db", enabled: true } },
  ])("rejects missing values on $op operations", async operation => {
    const response = await request(makeApp(), "/validate", { method: "POST", body: { operations: [operation] } });
    expect(response.status).toBe(400);
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });
  it("uses the server's loaded file for preview, publication and restore regardless of the client digest", async () => {
    const app = makeApp();
    const operations = [providerCreate("db")];
    const validate = await request(app, "/validate", { method: "POST", body: { fileDigest: "old-client-digest", operations } });
    expect(validate.status).toBe(200);
    expect(await store.readHead(NAMESPACE)).toBeNull();
    const publish = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "op-digest", fileDigest: undefined, operations } });
    expect(publish.status).toBe(200);
    expect(await store.readRevision(NAMESPACE, 1)).toMatchObject({ fileDigest: DIGEST });
    const restore = await request(app, "/revisions/1/restore", { method: "POST", body: {
      baseRevision: 1, operationId: "op-digest-restore", fileDigest: "old-client-digest" } });
    expect(restore.status).toBe(200);
    expect(await store.readRevision(NAMESPACE, 2)).toMatchObject({ fileDigest: DIGEST });
  });

  it("applies the actual UTF-8 byte limit even with an understated Content-Length", async () => {
    const body = JSON.stringify({ operations: [{ op: "set", path: ["review", "output_language"], value: "汉".repeat(35) }] });
    const response = await makeApp({ ...apiOptions, maxBodyBytes: 150 }).request("/validate", {
      method: "POST", headers: { authorization: 'Bearer ' + token, "content-length": "1" }, body });
    expect(body.length).toBeLessThan(150);
    expect(Buffer.byteLength(body)).toBeGreaterThan(150);
    expect(response.status).toBe(413);
  });

  it("cancels oversized streamed bodies before draining the source", async () => {
    let reads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { reads++; controller.enqueue(new Uint8Array(64)); },
      cancel() { cancelled = true; },
    });
    const req = new Request("http://localhost/validate", { method: "POST", body,
      headers: { authorization: 'Bearer ' + token }, duplex: "half" } as RequestInit);
    const response = await makeApp({ ...apiOptions, maxBodyBytes: 100 }).request(req);
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThan(5);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects nested %s before Zod can strip it", async key => {
    const body = '{"operations":[{"op":"set","path":["review","labels"],"value":{"' + key + '":{"secret":"hidden"}}}]}';
    const response = await makeApp().request("/validate", { method: "POST", body,
      headers: { authorization: 'Bearer ' + token } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "prototype_key" });
  });

  it("blocks cross-origin writes before publication", async () => {
    const response = await request(makeApp(), "/changesets", { method: "POST", headers: { origin: "https://untrusted.example" },
      body: { baseRevision: null, operationId: "op-origin", operations: [providerCreate("db")] } });
    expect(response.status).toBe(403);
    expect(await store.readHead(NAMESPACE)).toBeNull();
  });

  it("keeps immutable record IDs, disabled entries, file entities, and effective values in the paginated view", async () => {
    const app = makeApp();
    const response = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "op-view-1", operations: [{ op: "create", collection: "providers",
        record: { id: "immutable-id", name: "display-name", enabled: false, value: { id: "display-name", kind: "ollama" } } }] } });
    expect(response.status, await response.text()).toBe(200);
    const first = await (await request(app, "/collections/provider?limit=1")).json() as { collections: { provider: { records: unknown[]; nextOffset: number } } };
    expect(first.collections.provider.records).toEqual([expect.objectContaining({ id: "file-main", source: "file", readonly: true, effectiveValue: { id: "file-main", kind: "ollama" } })]);
    expect(first.collections.provider.nextOffset).toBe(1);
    const second = await (await request(app, "/collections/provider?limit=1&offset=1")).json() as { collections: { provider: { records: unknown[] } } };
    expect(second.collections.provider.records).toEqual([expect.objectContaining({ id: "immutable-id", name: "display-name", enabled: false, source: "database" })]);
  });

  it("reads the head once for a coherent GET view", async () => {
    const readHead = vi.spyOn(store, "readHead");
    expect((await request(makeApp(), "/")).status).toBe(200);
    expect(readHead).toHaveBeenCalledTimes(1);
  });

  it("memoizes the merged view per revision across subresource reads", async () => {
    const app = makeApp();
    const readRevision = vi.spyOn(store, "readRevision");
    await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "op-memo-1", operations: [providerCreate("db")] } });
    readRevision.mockClear();
    const responses = await Promise.all(["/", "/collections/provider", "/fields?page=review", "/globals?prefix=review"]
      .map(path => request(app, path)));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);
    expect(readRevision).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed view load and invalidates the memo on publication", async () => {
    const app = makeApp();
    await request(app, "/changesets", { method: "POST", body: {
      baseRevision: null, operationId: "memo-retry-seed", operations: [providerCreate("one")] } });
    const readRevision = vi.spyOn(store, "readRevision").mockRejectedValueOnce(new Error("temporary failure"));
    expect((await request(app, "/collections/provider")).status).toBe(500);
    const recovered = await (await request(app, "/collections/provider")).json();
    expect(recovered.collections.provider.records.map((record: { id: string }) => record.id)).toContain("one");
    expect(readRevision).toHaveBeenCalledTimes(2);
    const saved = await request(app, "/changesets", { method: "POST", body: {
      baseRevision: 1, operationId: "memo-retry-next", operations: [providerCreate("two")] } });
    expect(saved.status).toBe(200);
    const updated = await (await request(app, "/collections/provider")).json();
    expect(updated.head.activeRevision).toBe(2);
    expect(updated.collections.provider.records.map((record: { id: string }) => record.id)).toContain("two");
  });

  it("reports blocked activation instead of healthy status", async () => {
    vi.spyOn(manager, "admission").mockRejectedValue(new Error("cannot open postgres://a:private-password@db"));
    const response = await request(makeApp(), "/status");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ admission: { available: false, reason: "store_unavailable" } });
  });

  it("does not expose raw driver errors", async () => {
    vi.spyOn(store, "readHead").mockRejectedValue(new Error("cannot open postgres://a:private-password@db"));
    const response = await request(makeApp(), "/");
    expect(await response.text()).not.toContain("private-password");
  });

  it("redacts short credentials, URL userinfo, signed queries and custom headers", async () => {
    const app = makeApp();
    await seedLegacyCredentials([{ op: "create", collection: "providers", record: {
        id: "db", name: "db", enabled: true, value: { id: "db", kind: "ollama", password: "abc",
          base_url: "https://user:pw@example.com/api?sig=querysecret", headers: { "X-Custom": "headersecret" } } } }]);
    for (const path of ["/collections/provider", "/revisions/1"]) {
      const body = await (await request(app, path)).text();
      for (const secret of ['"abc"', "user:pw", "querysecret", "headersecret"]) expect(body).not.toContain(secret);
    }
    const restore = await request(app, "/revisions/1/restore", { method: "POST", body: { baseRevision: 1, operationId: "op-restore-secrets" } });
    expect(restore.status).toBe(400);
    expect((await store.readHead(NAMESPACE))?.activeRevision).toBe(1);
  });

  it("keeps non-credential URL query values visible (no editor save trap)", async () => {
    const app = makeApp();
    await seedLegacyCredentials([{ op: "create", collection: "providers", record: {
        id: "db", name: "db", enabled: true, value: { id: "db", kind: "ollama",
          base_url: "https://gateway.example.com/v1?tenant=acme&api-version=2024-10-01&sig=querysecret" } } }]);
    const body = await (await request(app, "/collections/provider")).text();
    expect(body).toContain("tenant=acme");
    expect(body).toContain("api-version=2024-10-01");
    expect(body).not.toContain("querysecret");
    // Credential-named query keys stay redacted — and placeholders still
    // cannot be written back (pinned by the placeholder rejection test).
  });
});

describe("config api P6 fields view + options sources", () => {
  it("GET /fields scopes the effective fields view to a page's globals fields", async () => {
    const fileConfig = { ...FILE_CONFIG, review: { max_files: 7 } } as never;
    const app = makeApp({ ...apiOptions, fileConfig });
    // Bypass the write policy to place a database value over a file-owned field.
    await seedLegacyCredentials([{ op: "set", path: ["review", "max_files"], value: 99 }]);

    const response = await request(app, "/fields?page=review");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      fields: { path: string; source: string; editable: boolean; effectiveValue: unknown;
        overriddenValues: { source: string; value: unknown }[] }[];
    };
    expect(Array.isArray(body.fields)).toBe(true);
    // Database-priority prefix (§3.15 exception): the database value wins and
    // the file value is reported as overridden instead of locking the field.
    const priority = body.fields.find((field) => field.path === "review.max_files");
    expect(priority).toMatchObject({
      source: "database",
      editable: true,
      effectiveValue: 99,
      overriddenValues: [{ source: "file", value: 7 }],
    });
    // Entity collection paths are out of scope for a globals page.
    expect(body.fields.some((field) => field.path.startsWith("llm."))).toBe(false);
    const provider = await request(app, "/fields?prefix=llm.providers");
    const providerFields = await provider.json() as { fields: { path: string }[] };
    expect(providerFields.fields.find((field) => field.path === "llm.providers.file-main.kind")).toMatchObject({
      source: "file", editable: false, effectiveValue: "ollama",
    });
  });

  it("GET /fields, /globals and /collections validate their query parameters", async () => {
    const app = makeApp();
    expect((await request(app, "/fields")).status).toBe(400);
    expect((await request(app, "/fields?page=not-a-page")).status).toBe(400);
    expect((await request(app, "/fields?prefix=not a path")).status).toBe(400);
    expect((await request(app, "/globals")).status).toBe(400);
    expect((await request(app, "/globals?prefix=not a path")).status).toBe(400);
    expect((await request(app, "/collections/not-a-kind")).status).toBe(400);
    const globals = await request(app, "/globals?prefix=review");
    expect(globals.status).toBe(200);
    expect(await globals.json()).toMatchObject({ prefix: "review", head: null });
    await expect((await request(app, "/globals?prefix=does.not.exist")).json()).resolves.toMatchObject({ value: null });
  });

  it("GET /globals strips entity collections from the subtree", async () => {
    const app = makeApp();
    await seedLegacyCredentials([{ op: "set", path: ["review", "max_files"], value: 12 }]);
    const review = await (await request(app, "/globals?prefix=review")).json() as { value: { max_files: number } };
    expect(review.value.max_files).toBe(12);
    const root = await (await request(app, "/globals?prefix=llm")).json() as { value: Record<string, unknown> };
    expect(root.value).not.toHaveProperty("providers");
    expect(root.value).not.toHaveProperty("model_chain");
  });

  it("redacts global leaves and descendants using their complete config ancestry", async () => {
    const app = makeApp({ ...apiOptions, fileConfig: { ...FILE_CONFIG, agent: {
      web_search: { credentials: { exa: { value: "opaque-private-value" } } },
    }, server: { extra_secret: { ordinary: "nested-private-value" } } } });
    for (const [prefix, expected] of [
      ["agent.web_search.credentials.exa.value", "<redacted>"],
      ["server.extra_secret", "<redacted>"],
      ["server.extra_secret.ordinary", null],
    ]) {
      const response = await request(app, `/globals?prefix=${prefix}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ value: expected });
    }
  });

  it("GET /schema exposes the derived UI spec as JSON", async () => {
    const app = makeApp();
    const response = await request(app, "/schema");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      protocolVersion: number;
      uiSpec: { protocolVersion: number; pages: { id: string }[]; optionsSources: { id: string }[] };
    };
    expect(body.protocolVersion).toBe(2);
    expect(body.uiSpec.protocolVersion).toBe(1);
    const pageIds = body.uiSpec.pages.map((page) => page.id);
    for (const id of ["providers", "model-groups", "routing", "templates", "prompts", "versions"]) expect(pageIds).toContain(id);
    expect(body.uiSpec.optionsSources.map((source) => source.id)).toContain("secret_envs");
    // The spec round-trips through JSON and carries no secret material.
    expect(JSON.parse(JSON.stringify(body.uiSpec))).toEqual(body.uiSpec);
    expect(JSON.stringify(body)).not.toContain("only-in-process-secret-value");
  });

  it("only offers v2 Agent and orchestration choices on the v2 deployment", async () => {
    const strict = makeApp({ ...apiOptions, requireV2: true });
    const response = await request(strict, "/schema");
    expect(response.status).toBe(200);
    const { uiSpec } = await response.json() as { uiSpec: ConfigUiSpec };
    const fields = uiSpec.pages.flatMap(page => page.sections.flatMap(section => section.fields));
    const agents = fields.filter(field => field.path.slice(-2).join(".") === "agent.default");
    expect(agents.length).toBeGreaterThan(1);
    for (const agent of agents) {
      expect(agent.options?.map(option => option.value)).toEqual(["builtin"]);
      if (agent.hasDefault) expect(agent.defaultValue).toBe("builtin");
    }
    const modes = fields.filter(field => field.path.slice(-2).join(".") === "orchestration.mode");
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) expect(mode.options?.map(option => option.value)).toEqual(["execute"]);
    expect(fields.filter(field => field.path.includes("long_task"))).toHaveLength(0);
  });

  it("GET /builtin-assets serves read-only copy sources", async () => {
    const app = makeApp();
    const response = await request(app, "/builtin-assets?kind=templates");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      templates: { id: string; document: string }[];
      prompts: { id: string; document: string }[];
    };
    // Built-in assets are read-only copy sources; templates ship from
    // @aicr/outputs, prompts default to none without bootstrap wiring.
    expect(body.templates.length).toBeGreaterThan(0);
    expect(body.templates.map((asset) => asset.id)).toContain("gitea_pr_review/summary");
    expect(body.templates.find((asset) => asset.id === "gitea_pr_review/summary")?.document).toContain("AI Code Review");
    expect(body).not.toHaveProperty("prompts");
    expect((await request(app, "/builtin-assets?kind=unknown")).status).toBe(400);
    expect((await request(app, "/builtin-assets")).status).toBe(400);
    const schema = await (await request(app, "/schema")).json();
    expect(schema).not.toHaveProperty("providerPresets");
    expect(schema).not.toHaveProperty("builtinAssets");
  });

  it("GET /builtin-assets serves configured built-in prompts", async () => {
    const app = makeApp({
      ...apiOptions,
      builtinPrompts: [{ id: "code-reviewer", name: "Built-in code reviewer", document: "You review code." }],
    });
    const response = await request(app, "/builtin-assets?kind=prompts");
    expect(response.status).toBe(200);
    const body = await response.json() as { prompts: { id: string; name?: string; document: string }[] };
    expect(body.prompts).toEqual([{ id: "code-reviewer", name: "Built-in code reviewer", document: "You review code." }]);
    expect(body).not.toHaveProperty("templates");
  });

  it("GET /options serves all nine sources with disabled and secret-presence flags", async () => {
    const fileConfig = {
      config_sources: { secret_refs: [
        { env: "KNOWN_ENV", target: ["llm", "providers", "db-openai", "api_key_env"], destinations: { kind: "openai_compatible" } },
        { env: "ABSENT_ENV", target: ["llm", "providers", "db-absent", "api_key_env"], destinations: { kind: "openai_compatible" } },
      ] },
      llm: {
        providers: [{ id: "file-main", kind: "ollama" }],
        model_chain: { default: [{ provider: "file-main", model: "m", role: "any" }] },
      },
    } as never;
    const app = makeApp({ ...apiOptions, fileConfig });
    await seedLegacyCredentials([
      { op: "create", collection: "providers", record: { id: "db-openai", name: "db-openai", enabled: true,
        value: { id: "db-openai", kind: "openai_compatible", api_key_env: "KNOWN_ENV" } } },
      { op: "create", collection: "providers", record: { id: "db-absent", name: "db-absent", enabled: true,
        value: { id: "db-absent", kind: "openai_compatible", api_key_env: "ABSENT_ENV" } } },
      { op: "create", collection: "providers", record: { id: "db-off", name: "db-off", enabled: false,
        value: { id: "db-off", kind: "ollama" } } },
    ]);

    type Option = { value: string; label?: string; disabled?: boolean };
    const getOptions = async (source: string) => {
      const response = await request(app, `/options/${source}`);
      expect([source, response.status]).toEqual([source, 200]);
      return (await response.json() as { source: string; options: Option[] }).options;
    };

    const providers = await getOptions("providers");
    expect(providers).toContainEqual({ value: "file-main", label: "file-main" });
    expect(providers).toContainEqual({ value: "db-openai", label: "db-openai" });
    expect(providers).toContainEqual({ value: "db-off", label: "db-off", disabled: true });

    const modelGroups = await getOptions("model_groups");
    expect(modelGroups).toContainEqual({ value: "default", label: "default" });

    for (const source of ["triggers", "channels", "workspaces", "templates", "prompts"]) {
      expect(await getOptions(source)).toEqual([]);
    }

    const secretEnvs = await getOptions("secret_envs");
    expect(secretEnvs).toContainEqual({ value: "KNOWN_ENV", label: "KNOWN_ENV" });
    expect(secretEnvs).toContainEqual({ value: "ABSENT_ENV", label: "ABSENT_ENV", disabled: true });
    expect(JSON.stringify(secretEnvs)).not.toContain("only-in-process-secret-value");

    const variables = await getOptions("path_template_variables");
    expect(variables).toContainEqual({ value: "git.branch", label: "git.branch", insertText: '{{segment (default git.branch "unknown")}}' });
    const unavailable = variables.find((option) => option.value === "scheduled.job_id");
    expect(unavailable?.label).toBe("scheduled.job_id (unavailable)");
  });

  it("GET /options lists template and prompt entities", async () => {
    const app = makeApp({ ...apiOptions, fileConfig: { outputs: { templates: { "file-template": "x" } } } as never });
    await seedLegacyCredentials([
      { op: "create", collection: "templates", record: { id: "rec-t", name: "db-template", enabled: true, value: "Summary {{run.id}}" } },
      { op: "create", collection: "prompts", record: { id: "rec-p", name: "team-base", enabled: false, value: "You review code." } },
    ] as never);
    type Option = { value: string; label?: string; disabled?: boolean };
    const getOptions = async (source: string) => {
      const response = await request(app, `/options/${source}`);
      expect(response.status).toBe(200);
      return (await response.json() as { options: Option[] }).options;
    };
    expect(await getOptions("templates")).toEqual([
      { value: "db-template", label: "db-template" },
      { value: "file-template", label: "file-template" },
    ]);
    expect(await getOptions("prompts")).toEqual([{ value: "team-base", label: "team-base", disabled: true }]);
  });

  it("rejects unknown options sources with 400 invalid_request", async () => {
    const app = makeApp();
    const response = await request(app, "/options/catalog_models");
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toBe("invalid_request");
  });

  it("rejects unauthenticated options requests with 401", async () => {
    const app = makeApp();
    const response = await request(app, "/options/providers", { token: null });
    expect(response.status).toBe(401);
  });
});

describe("config api IM entities (IM-03: C08)", () => {
  const imFileConfig = {
    config_sources: { secret_refs: [
      { env: "AICR_WECOM_APP_SECRET", target: ["im", "connections", "corp-review", "app_secret_env"], destinations: { kind: "wecom_app", corp_id: "ww_example", agent_id: 1000002 } },
      { env: "AICR_WECOM_APP_SECRET_2", target: ["im", "connections", "corp-review", "app_secret_env"], destinations: { kind: "wecom_app", corp_id: "ww_example", agent_id: 1000002 } },
    ] },
    llm: {
      providers: [{ id: "file-main", kind: "ollama" }],
      model_chain: { default: [{ provider: "file-main", model: "m", role: "any" }] },
    },
  };

  let imDir: string;
  let imStore: ConfigStore;
  let imManager: RuntimeConfigManager;
  let imToken: string;
  let imApp: ReturnType<typeof createConfigApi>;

  beforeEach(async () => {
    imDir = mkdtempSync(join(tmpdir(), "aicr-config-api-im-"));
    imStore = await createSqliteConfigStore({ path: join(imDir, "config.sqlite") });
    imManager = new RuntimeConfigManager({
      fileConfig: appConfigSchema.parse(imFileConfig),
      fileDocument: imFileConfig,
      fileDigest: DIGEST,
      store: imStore,
      namespace: NAMESPACE,
      baseDir: imDir,
      secretSealing: SEALING,
    });
    await imManager.admission();
    const sessionStore = createMemoryConfigStore();
    const session = await createAdminSession({ config: ADMIN, sessions: sessionStore }, "admin", "secret-password");
    imToken = session!.token;
    imApp = createConfigApi({
      store: imStore,
      adminAuth: ADMIN,
      sessionStore,
      namespace: NAMESPACE,
      fileConfig: imFileConfig,
      fileDigest: DIGEST,
      formatVersion: 2,
      manager: imManager,
      secretSealing: SEALING,
      envLookup: (name) => (name.startsWith("AICR_WECOM_APP_SECRET") ? "in-process-secret-value" : undefined),
    });
  });

  afterEach(async () => {
    await imStore.close();
    rmSync(imDir, { recursive: true, force: true });
  });

  function imRequest(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return imApp.request(path, {
      method: init.method ?? "GET",
      ...(init.body !== undefined ? { body: JSON.stringify(path === "/changesets" || path.endsWith("/restore") ? { fileDigest: DIGEST, ...init.body } : init.body), headers: { "content-type": "application/json" } } : {}),
      headers: { authorization: `Bearer ${imToken}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
    });
  }

  const wecomConnection = {
    kind: "wecom_app",
    corp_id: "ww_example",
    agent_id: 1000002,
    app_secret_env: "AICR_WECOM_APP_SECRET",
  };

  it("runs the create-edit-restore loop with masked secrets and sealed literals", async () => {
    const created = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "im-c08-create",
        operations: [{ op: "create", collection: "im_connections", record: { id: "rec-corp", name: "corp-review", enabled: true, value: wecomConnection } }],
      },
    });
    expect(created.status).toBe(200);
    expect(((await created.json()) as { status: string }).status).toBe("committed");
    expect(imManager.current().config.im?.connections?.["corp-review"]?.kind).toBe("wecom_app");

    const edited = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 1,
        operationId: "im-c08-edit",
        operations: [{ op: "update", collection: "im_connections", recordId: "rec-corp", value: { ...wecomConnection, app_secret_env: "AICR_WECOM_APP_SECRET_2" } }],
      },
    });
    expect(edited.status).toBe(200);
    expect(imManager.current().config.im?.connections?.["corp-review"]?.app_secret_env).toBe("AICR_WECOM_APP_SECRET_2");

    const literal = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 2,
        operationId: "im-c08-literal",
        operations: [{ op: "update", collection: "im_connections", recordId: "rec-corp", value: { ...wecomConnection, app_secret_env: undefined, app_secret: "literal-im-app-secret" } }],
      },
    });
    expect(literal.status).toBe(200);
    const head = await imStore.readHead(NAMESPACE);
    const revision = await imStore.readRevision(NAMESPACE, head!.activeRevision);
    expect(JSON.stringify(revision?.document)).not.toContain("literal-im-app-secret");

    const records = await imRequest("/collections/im_connection");
    const body = (await records.json()) as { collections: { im_connection: { records: { name: string; value: Record<string, unknown> }[] } } };
    const record = body.collections.im_connection.records.find((entry) => entry.name === "corp-review");
    expect(record?.value.kind).toBe("wecom_app");
    expect(String(record?.value.app_secret)).not.toBe("literal-im-app-secret");

    const restored = await imRequest("/revisions/1/restore", { method: "POST", body: { baseRevision: 3, operationId: "im-c08-restore" } });
    expect(restored.status).toBe(200);
    expect(imManager.current().config.im?.connections?.["corp-review"]?.app_secret_env).toBe("AICR_WECOM_APP_SECRET");
  });

  it("rejects reference deletion and protocol switches atomically", async () => {
    const seeded = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "im-c08-seed",
        operations: [
          { op: "create", collection: "im_connections", record: { id: "rec-corp", name: "corp-review", enabled: true, value: wecomConnection } },
          {
            op: "create",
            collection: "im_command_bindings",
            record: {
              id: "rec-reviewers",
              name: "reviewers",
              // Record-level enabled keeps the reference visible to publish
              // integrity; the value-level disabled flag is the draft state.
              enabled: true,
              value: {
                connection: "corp-review",
                actors: [{ type: "wecom_userid", id: "alice_zhang" }],
                conversations: [{ kind: "app_direct" }],
                commands: ["status"],
              },
            },
          },
        ],
      },
    });
    expect(seeded.status).toBe(200);

    const deleted = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 1,
        operationId: "im-c08-del-ref",
        operations: [{ op: "delete", collection: "im_connections", recordId: "rec-corp" }],
      },
    });
    expect(deleted.status).toBeGreaterThanOrEqual(400);
    expect(((await deleted.json()) as { error: string }).error).toBe("invalid_reference");

    const switched = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 1,
        operationId: "im-c08-switch",
        operations: [{
          op: "update",
          collection: "im_connections",
          recordId: "rec-corp",
          value: { kind: "feishu_app", app_id: "cli_x", app_secret_env: "AICR_WECOM_APP_SECRET_2", tenant_key: "t1" },
        }],
      },
    });
    expect(switched.status).toBeGreaterThanOrEqual(400);

    const cleanup = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 1,
        operationId: "im-c08-cleanup",
        operations: [
          { op: "delete", collection: "im_command_bindings", recordId: "rec-reviewers" },
          { op: "delete", collection: "im_connections", recordId: "rec-corp" },
        ],
      },
    });
    expect(cleanup.status).toBe(200);
    expect(imManager.current().config.im).toBeUndefined();
  });

  it("serves im_connections as a reference options source and rejects destination drift", async () => {
    await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: null,
        operationId: "im-c08-options",
        operations: [{ op: "create", collection: "im_connections", record: { id: "rec-corp", name: "corp-review", enabled: true, value: wecomConnection } }],
      },
    });
    const options = await imRequest("/options/im_connections");
    expect(options.status).toBe(200);
    const body = (await options.json()) as { options: { value: string }[] };
    expect(body.options.map((option) => option.value)).toContain("corp-review");

    const drifted = await imRequest("/changesets", {
      method: "POST",
      body: {
        baseRevision: 1,
        operationId: "im-c08-drift",
        operations: [{ op: "update", collection: "im_connections", recordId: "rec-corp", value: { ...wecomConnection, corp_id: "ww_other" } }],
      },
    });
    expect(drifted.status).toBeGreaterThanOrEqual(400);
  });
});
