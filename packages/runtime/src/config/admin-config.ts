import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { ConfigSnapshot, ConfigStore } from "@aicr/plugin-sdk/contracts/storage";
import { stringify } from "yaml";
import { z } from "zod";

import {
  buildConfig, denied, editLayer, getLayer, invalid, known, layerOf, merge, object, open, readOnly,
  redact, replaceLayer, schema, seal, validKey, writable, type Fields, type Layers, type Scope,
} from "./config-layers.js";
import { resolveWorkspacePlatformConfig, type PluginPlatformConfig } from "./platform-config.js";

export { readConfigSecret } from "./config-layers.js";

const metadata = z.object({
  version: z.enum(["1.2.0", "1.2.1"]),
  scope: z.enum(["host", "defaults", "workspace"]),
  workspace: z.string(),
  actor: z.string(),
  action: z.enum(["edit", "migrate", "reset-baseline", "rollback"]),
  operationId: z.string(),
  expectedGeneration: z.string().nullable(),
  baselineDigest: z.string(),
  targetGeneration: z.string().optional(),
  changedKeys: z.array(z.string()),
});

type Audit = z.infer<typeof metadata>;
type Snapshot = { config: PluginPlatformConfig; layers: Layers; generation: string | null; head: string | null };
type Request = { scope: Scope; workspace: string; actor: string; admin: boolean };

function conflict(reason = "errors.config_head_cas_conflict"): never {
  throw createSdkError(ErrorCode.Conflict, reason);
}

function audit(payload: Fields): Audit {
  const result = metadata.safeParse(payload);
  return result.success ? result.data : conflict("errors.config_revision_integrity_failed");
}

function atPath(value: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((obj, key) => object(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined, value);
}

function leaves(fields: Fields, prefix: string[] = []): string[][] {
  return Object.entries(fields).flatMap(([key, value]) => {
    const path = [...prefix, key];
    return object(value) && !value.$inherit && Object.keys(value).length ? leaves(value, path) : [path];
  });
}

function equal(a: unknown, b: unknown): boolean {
  return a === b || a !== undefined && b !== undefined && digestStructured(a) === digestStructured(b);
}

function changes(before: Fields, after: Fields, prefix: string[] = []): string[][] {
  const result: string[][] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key];
    const b = after[key];
    if (equal(a, b)) continue;
    const path = [...prefix, key];
    if ((a === undefined || object(a) && !a.$inherit) && (b === undefined || object(b) && !b.$inherit)) {
      result.push(...changes(a ?? {}, b ?? {}, path));
    } else result.push(path);
  }
  return result;
}

function sourceOf(state: Snapshot, { workspace, scope }: Request, path: string[]) {
  function fromDb(layer: Scope) {
    const value = atPath(getLayer(state.layers, layer, workspace), path);
    return value !== undefined && !(object(value) && value.$inherit);
  }
  if (scope === "workspace" && atPath(layerOf(state.config, scope, workspace), path) !== undefined) {
    return fromDb(scope) ? "db.workspace" : "workspace";
  }
  const layer = scope === "host" ? "host" : "defaults";
  return fromDb(layer) ? "db." + layer : "default";
}

// Follow the keys of the resolved view, but copy leaf values from the input
// layers. A resolved inline chain is an internal ID, not a valid configuration
// reference. In particular, editing one weight resubmits the whole array.
function editableValues(current: Fields, defaults: Fields, overrides: Fields): Fields {
  const result: Fields = {};
  for (const [key, value] of Object.entries(current)) {
    const base = Object.hasOwn(defaults, key) ? defaults[key] : undefined;
    const local = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
    if (base === undefined && local === undefined) continue;
    result[key] = object(value) && object(base) && object(local) ? editableValues(value, base, local) : local ?? base;
  }
  return result;
}

function effective(state: Snapshot, request: Request) {
  const { workspace, scope } = request;
  const layer = layerOf(state.config, scope, workspace);
  const overrides = getLayer(state.layers, scope, workspace);
  const current = scope === "workspace" ? resolveWorkspacePlatformConfig(state.config, workspace) : layer;
  const sources: Record<string, string> = {};
  const dbScopes: Record<string, string> = {};
  const view = { ...layer, ...current };
  delete view.sources;
  for (const path of leaves(view)) {
    const source = sourceOf(state, request, path);
    const field = path.join(".");
    sources[field] = source.startsWith("db.") ? "db" : source;
    if (source.startsWith("db.")) dbScopes[field] = source.slice(3);
  }
  return {
    ...redact(view) as Fields, layer: redact(layer), overrides: redact(overrides), sources, dbScopes,
    ...(scope === "workspace" ? { editorValues: redact(editableValues(view, state.config.plugin_platform.defaults, layer)) as Fields } : {}),
    scope, generation: state.generation, expectedGeneration: state.head,
  };
}

function migration(payload: Fields, request: Request, selected: unknown, overrides: Fields) {
  const { scope, workspace } = request;
  const choices = selected ?? [];
  if (!Array.isArray(choices) || !choices.every((value) => typeof value === "string")) invalid();
  const patch: Fields = {};
  const root = object(payload.plugin_platform) ? payload.plugin_platform : payload;
  const wrapped = ["workspaces", "defaults", "host"].some((name) => Object.hasOwn(root, name));
  const prefix = scope === "workspace" ? ["workspaces", workspace] : [scope];
  const items = leaves(root).map((keys) => {
    const path = keys.join(".");
    const matches = prefix.every((key, i) => keys[i] === key);
    const local = matches ? keys.slice(prefix.length) : keys;
    const field = local[0] ?? "";
    const next = atPath(root, keys);
    let status: string;
    if (keys.some((key) => !validKey(key))) status = "unknown";
    else if (readOnly.includes(keys.join(".")) || readOnly.includes(keys[0]!) ||
        readOnly.includes(scope + "." + field) || keys.some((key) => key.endsWith("_env"))) status = "read_only";
    else if (wrapped && !matches) status = "scope_required";
    else if (!known(scope, local)) status = "unknown";
    else if (!writable(scope, field, true)) status = "read_only";
    else if (atPath(overrides, local) !== undefined && !equal(atPath(overrides, local), next)) status = "conflict";
    else status = matches ? "convertible" : "scope_required";
    if (choices.includes(path)) {
      if (wrapped && !matches || status === "unknown" || status === "read_only" || status === "conflict") invalid("errors.config_migration_field_invalid");
      let target = patch;
      for (const key of local.slice(0, -1)) {
        target[key] ??= {};
        if (!object(target[key])) invalid();
        target = target[key];
      }
      target[local.at(-1)!] = next;
    }
    return { path, status };
  });
  if (choices.some((path) => items.filter((row) => row.path === path).length !== 1)) invalid();
  return { patch, items };
}

function impact(config: PluginPlatformConfig, workspace: string, resolve: RuntimeConfigOptions["capabilities"]) {
  const minimum = (...limits: (number | undefined)[]) => {
    const known = limits.filter((value): value is number => value !== undefined);
    return known.length ? Math.min(...known) : null;
  };
  const resolved = resolveWorkspacePlatformConfig(config, workspace);
  const prices = config.plugin_platform.host.model_bindings;
  return Object.values(resolved.resolvedChains).map((chain) => ({
    chain: chain.requestedChain,
    candidates: chain.candidates.map((candidate) => {
      const binding = prices?.[candidate.binding];
      const capabilities = binding && resolve?.(binding);
      return {
        capacity: {
          source: capabilities?.capabilitySource ?? "unknown", version: capabilities?.capabilityVersion ?? null,
          expiresAt: capabilities?.capabilityExpiresAt ?? null, conflict: capabilities?.capabilityConflict ?? false,
          window: minimum(resolved.context.model_window_tokens, capabilities?.contextWindow, binding?.context_window_tokens),
          input: minimum(resolved.context.max_input_tokens, capabilities?.maxInputTokens, binding?.max_input_tokens),
          output: minimum(candidate.max_output_tokens, capabilities?.maxOutputTokens, binding?.max_output_tokens),
        },
        binding: candidate.binding, reasoningEffort: candidate.reasoning_effort ?? null,
        outputLimit: candidate.max_output_tokens ?? "dynamic",
        inputPerMtokMicros: binding?.input_per_mtok_micros ?? null,
        outputPerMtokMicros: binding?.output_per_mtok_micros ?? null,
      };
    }),
  }));
}

type Activation = ((generation: string | null) => void) & { discard?: () => Promise<void> };

interface RuntimeConfigOptions {
  readonly baseline: PluginPlatformConfig;
  readonly modelProtocols?: readonly string[];
  readonly capabilities?: (binding: NonNullable<PluginPlatformConfig["plugin_platform"]["host"]["model_bindings"]>[string]) => {
    readonly contextWindow?: number; readonly maxInputTokens?: number; readonly maxOutputTokens?: number;
    readonly capabilitySource?: string; readonly capabilityVersion?: string; readonly capabilityExpiresAt?: number;
    readonly capabilityConflict?: boolean;
  };
  readonly validateModels?: (config: PluginPlatformConfig, workspaces: readonly string[]) => void;
  readonly store: ConfigStore;
  readonly readBaseline?: () => Promise<PluginPlatformConfig>;
  readonly prepare?: (next: PluginPlatformConfig) => Promise<Activation>;
  readonly inFlight?: (workspaces: readonly string[], call: Call) => Promise<number>;
}

export function createRuntimeConfig(options: RuntimeConfigOptions) {
  const { baseline, store } = options;
  const baselineDigest = digestStructured(baseline);
  // A v1.2 signed head includes schema-injected defaults in its baseline
  // digest. Reconstruct only absent fields and require an exact digest.
  // Keep these values as visible overrides until an admin clears them.
  const defaults = baseline.plugin_platform.defaults;
  const historical: Fields = {};
  if (defaults.context.model_window_tokens === undefined) historical.context = { model_window_tokens: 128_000 };
  if (defaults.knowledge.periodic_audit.max_file_read_bytes === undefined) {
    historical.knowledge = { periodic_audit: { max_file_read_bytes: 33_554_432 } };
  }
  const resources = defaults.agent_resources.limits;
  if (resources.max_entries === undefined || resources.max_bytes === undefined) {
    historical.agent_resources = { limits: {
      ...(resources.max_entries === undefined ? { max_entries: 262_144 } : {}),
      ...(resources.max_bytes === undefined ? { max_bytes: 1_073_741_824 } : {}),
    } };
  }
  const initial: Snapshot = { generation: null, head: null, config: baseline, layers: { host: {}, defaults: {}, workspaces: {} } };
  let active = initial;
  const workspaces = Object.keys(baseline.plugin_platform.workspaces);
  if (!workspaces.length) workspaces.push("default");

  // Serialize local activation and publication. Across processes storage CAS is
  // authoritative; a lagging replica must finish warming the observed head first.
  let pending: Promise<void> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = pending.then(fn);
    pending = next.then(() => {}, () => {});
    return next;
  }

  async function snapshot(id: string, call: Call): Promise<ConfigSnapshot> {
    const found = await store.get(id, call);
    if (!found) throw createSdkError(ErrorCode.NotFound, "errors.config_snapshot_not_found");
    return found;
  }

  function restore(record: ConfigSnapshot): Snapshot {
    if (!record.managed) return { ...initial, head: record.generation };
    const info = audit(record.payload);
    const layers = open(record.payload, record.digest);
    if (info.baselineDigest !== baselineDigest) {
      const previous = { plugin_platform: { ...baseline.plugin_platform, defaults: merge(defaults, historical) } };
      if (info.version !== "1.2.0" || digestStructured(previous) !== info.baselineDigest) conflict("errors.config_baseline_conflict");
      layers.defaults = merge(historical, layers.defaults, true);
    }
    return { generation: record.generation, head: record.generation, config: buildConfig(baseline, layers), layers };
  }

  async function at(generation: string | null, call: Call): Promise<PluginPlatformConfig> {
    if (generation === null) return baseline;
    if (generation === active.generation) return active.config;
    const previous = restore(await snapshot(generation, call));
    if (previous.generation === null) conflict("errors.config_legacy_snapshot");
    return previous.config;
  }

  async function warm(next: PluginPlatformConfig) {
    try {
      return await options.prepare?.(next);
    } catch {
      return invalid("errors.config_preparation_failed");
    }
  }

  function switchTo(next: Snapshot, activate?: (generation: string | null) => void) {
    activate?.(next.generation);
    active = next;
  }

  async function reload(call: Call) {
    for (;;) {
      const head = await store.head(call);
      if (head === active.head) return;
      if (!head) conflict("errors.config_head_missing");
      const next = restore(await snapshot(head, call));
      if (active.generation && !next.generation) conflict("errors.config_head_unmanaged");
      const activate = next.generation ? await warm(next.config) : undefined;
      let current = false;
      try {
        current = await store.head(call) === head;
      } finally {
        if (!current) await activate?.discard?.();
      }
      if (!current) continue;
      switchTo(next, activate);
      return;
    }
  }

  function refresh(call: Call) {
    return exclusive(() => reload(call));
  }

  async function history(input: Fields, request: Request, call: Call) {
    const cursor = input.cursor;
    if (cursor !== undefined && (typeof cursor !== "string" || !/^[0-9]+$/u.test(cursor))) invalid();
    const items: Fields[] = [];
    let next = cursor;
    do {
      const page = await store.history(next, call);
      next = page.next;
      for (const record of page.items) {
        const { generation, revision, digest, publishedAt } = record;
        if (!record.managed) {
          if (request.admin) items.push({ generation, revision, digest, publishedAt, legacy: true, payloadKeys: Object.keys(record.payload) });
          continue;
        }
        const info = audit(record.payload);
        if (!request.admin && (info.scope !== "workspace" || info.workspace !== request.workspace)) continue;
        const payloadKeys = [...new Set(info.changedKeys.map((path) => path.split(".")[0]))];
        items.push({ generation, revision, digest, publishedAt, legacy: false, payloadKeys, ...info });
        if (items.length === 50 && record !== page.items.at(-1)) {
          next = String(revision);
          break;
        }
      }
    } while (next && items.length < 50);
    return { items, activeGeneration: active.generation, expectedGeneration: active.head,
      configBaselineVersion: baseline.plugin_platform.schema_version, next };
  }

  function checkAccess(request: Request, before: Fields, after: Fields) {
    const keys = changes(before, after);
    if (keys.some(([name]) => !name || !writable(request.scope, name, request.admin))) denied();
    return keys;
  }

  async function preview(input: Fields, request: Request, call: Call) {
    const { workspace, scope, actor, admin } = request;
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== active.head) conflict();
    const action = input.action ?? "edit";
    const before = getLayer(active.layers, scope, workspace);
    let after: Fields;
    let targetGeneration: string | undefined;
    let classification: ReturnType<typeof migration>["items"] | undefined;
    const base = layerOf(baseline, scope, workspace);
    if (action === "reset-baseline") {
      after = {};
    } else if (action === "rollback" || action === "migrate") {
      if (action === "migrate" && !admin) denied();
      if (typeof input.targetGeneration !== "string") invalid();
      targetGeneration = input.targetGeneration;
      const record = await snapshot(targetGeneration, call);
      if (action === "rollback") {
        if (!record.managed) invalid("errors.config_migration_required");
        const info = audit(record.payload);
        if (!admin && (info.scope !== scope || info.workspace !== workspace)) denied();
        after = getLayer(restore(record).layers, scope, workspace);
      } else {
        if (record.managed) invalid("errors.config_not_legacy");
        const result = migration(record.payload, request, input.fields, before);
        classification = result.items;
        after = editLayer(base, before, result.patch, scope, admin);
      }
    } else if (action === "edit" && object(input.payload)) {
      after = editLayer(base, before, input.payload, scope, admin);
    } else invalid();

    const paths = checkAccess(request, before, after);
    const changedKeys = paths.map((path) => path.join(".")).sort();
    const common = { scope, expectedGeneration: active.head, changedKeys, migration: classification };
    if (!paths.length) return { ...common, candidateId: null, digest: null, diff: [], affectedWorkspaces: [] };
    const layers = replaceLayer(active.layers, scope, workspace, after);
    const config = buildConfig(baseline, layers);
    const next = { ...active, layers, config };
    const prior = effective(active, request);
    const following = effective(next, request);
    const diff = paths.map((path) => ({
      path: path.join("."), before: atPath(prior.editorValues ?? prior, path) ?? null,
      after: atPath(following.editorValues ?? following, path) ?? null,
      beforeSource: sourceOf(active, request, path), afterSource: sourceOf(next, request, path),
    }));
    const affectedWorkspaces = scope === "workspace" ? [workspace] : workspaces.filter((ws) => {
      if (scope === "host") return paths.some(([, alias]) => !alias || [active.config, config].some((value) =>
        value.plugin_platform.host.model_bindings?.[alias]?.workspaces.includes(ws)));
      return !equal(resolveWorkspacePlatformConfig(active.config, ws), resolveWorkspacePlatformConfig(config, ws));
    });
    options.validateModels?.(config, affectedWorkspaces);
    const inFlight = await options.inFlight?.(affectedWorkspaces, call);
    const models = affectedWorkspaces.map((ws) => ({
      workspace: ws, before: impact(active.config, ws, options.capabilities), after: impact(config, ws, options.capabilities),
    }));
    // This version identifies the persisted format. Keep it readable by the previous patch release during rollback.
    const meta = { version: "1.2.1", scope, workspace, actor, action, baselineDigest, expectedGeneration: active.head,
      changedKeys, ...(targetGeneration ? { targetGeneration } : {}) };
    const operationId = input.operationId ?? "preview-" + seal(meta, layers).digest;
    if (typeof operationId !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(operationId)) invalid();
    const { payload, digest } = seal({ ...meta, operationId }, layers);
    const staged = await store.stage({
      operationId: "config:" + digestStructured([actor, operationId]), expectedVersion: active.head,
      inputDigest: digest, payload, managed: true,
    }, call);
    return { ...common, ...staged, operationId, diff, affectedWorkspaces, models, inFlight: inFlight ?? null };
  }

  async function publish(endpoint: string, input: Fields, request: Request, call: Call, authorize?: () => Promise<void>) {
    const { candidateId, digest, expectedGeneration } = input;
    if (typeof candidateId !== "string" || typeof digest !== "string" ||
        expectedGeneration !== null && typeof expectedGeneration !== "string") invalid("errors.config_confirmation_required");
    const staged = await store.candidate(candidateId, call);
    if (!staged || staged.digest !== digest) conflict("errors.config_candidate_conflict");
    const info = audit(staged.payload);
    if (info.actor !== request.actor || info.workspace !== request.workspace || info.scope !== request.scope ||
        info.action === "migrate" && !request.admin) denied();
    const expectedEndpoint = info.action === "edit" || info.action === "migrate" ? "publish" : info.action;
    if (endpoint !== expectedEndpoint || info.expectedGeneration !== expectedGeneration ||
        input.operationId !== undefined && input.operationId !== info.operationId) conflict("errors.config_confirmation_mismatch");
    if (info.baselineDigest !== baselineDigest) conflict("errors.config_baseline_conflict");
    const layers = open(staged.payload, digest);
    const selected = getLayer(layers, request.scope, request.workspace);
    const prior = expectedGeneration ? restore(await snapshot(expectedGeneration, call)) : initial;
    const paths = checkAccess(request, getLayer(prior.layers, request.scope, request.workspace), selected);
    if (!equal(replaceLayer(prior.layers, request.scope, request.workspace, selected), layers) ||
        !equal(paths.map((path) => path.join(".")).sort(), [...info.changedKeys].sort())) denied();

    const commit = () => store.publish({ candidateId, digest, expectedGeneration }, { ...call, operationId: info.operationId });
    if (staged.generation) {
      const receipt = await commit();
      return { generation: receipt.id, receipt };
    }
    if (expectedGeneration !== active.head) conflict();
    const config = buildConfig(baseline, layers);
    const activate = await warm(config);
    let receipt;
    try {
      if (options.readBaseline && digestStructured(await options.readBaseline()) !== baselineDigest) conflict("errors.config_baseline_conflict");
      await authorize?.();
      receipt = await commit();
    } catch (error) {
      await activate?.discard?.();
      throw error;
    }
    switchTo({ config, layers, head: receipt.id, generation: receipt.id }, activate);
    return { generation: receipt.id, receipt, ...(info.action === "rollback" ? { rolledBackTo: info.targetGeneration } : {}) };
  }

  async function handle(endpoint: string, input: Fields, principal: Principal, call: Call, authorize?: () => Promise<void>): Promise<object | string> {
    const workspace = String(call.scope.workspaceUid);
    if (!validKey(workspace)) denied();
    const admin = principal.scopes.includes("platform_admin");
    const scope = input.scope ?? "workspace";
    if (scope !== "host" && scope !== "defaults" && scope !== "workspace") invalid();
    if (scope === "workspace" && !workspaces.includes(workspace)) denied();
    if (!admin && (scope !== "workspace" || !principal.scopes.some((s) => s === "workspace:*" || s === "workspace:" + workspace))) denied();
    const request: Request = { workspace, scope, admin, actor: principal.domain + ":" + principal.externalId };
    if (endpoint === "schema") {
      await refresh(call);
      const jsonSchema = structuredClone(schema[scope]);
      if (scope === "host" && options.modelProtocols) {
        const provider = atPath(jsonSchema, ["properties", "model_bindings", "additionalProperties", "properties", "provider"]);
        if (object(provider)) provider.enum = [...options.modelProtocols];
      }
      const canWrite = admin || principal.scopes.includes("workspace_admin");
      const groups = Object.keys(jsonSchema.properties ?? {}).map((key) => ({
        key, writable: canWrite && writable(scope, key, admin),
        inherits: scope === "workspace" && known("defaults", [key]), hotReload: writable(scope, key, admin),
      }));
      const bindings = active.config.plugin_platform.host.model_bindings ?? {};
      const modelCapabilities = Object.fromEntries(Object.entries(bindings)
        .filter(([, entry]) => admin || entry.workspaces.includes(workspace))
        .map(([key, entry]) => {
          const limits = options.capabilities?.(entry);
          return [key, {
            supported_reasoning_efforts: entry.supported_reasoning_efforts ?? [],
            max_output_tokens: limits?.maxOutputTokens ?? entry.max_output_tokens,
            context_window_tokens: limits?.contextWindow ?? entry.context_window_tokens,
            max_input_tokens: limits?.maxInputTokens ?? entry.max_input_tokens,
            supports_tools: entry.supports_tools,
          }];
        }));
      return { scope, groups, jsonSchema, readOnly, platformAdmin: admin, canWrite, canPublish: canWrite, modelCapabilities };
    }
    return exclusive(async () => {
      await reload(call);
      if (endpoint === "history") return history(input, request, call);
      if (endpoint === "effective-config") return effective(active, request);
      if (endpoint === "export.yaml") {
        const layer = redact(layerOf(active.config, scope, workspace));
        return stringify({ plugin_platform: scope === "workspace" ? { workspaces: { [workspace]: layer } } : { [scope]: layer } });
      }
      if (!admin && !principal.scopes.includes("workspace_admin")) denied();
      if (endpoint === "preview") return preview(input, request, call);
      return publish(endpoint, input, request, call, authorize);
    });
  }

  const generation = () => active.generation;
  return { refresh, generation, at, withActivation: exclusive,
    current: (): PluginPlatformConfig => active.config, admin: { generation, handle } };
}
