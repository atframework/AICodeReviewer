import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode } from "@aicr/plugin-sdk";
import { z } from "zod";

import { pluginPlatformConfigSchema, resolveWorkspacePlatformConfig, type PluginPlatformConfig } from "./platform-config.js";

export type Fields = Record<string, unknown>;
export type Scope = "defaults" | "workspace" | "host";
export type Layers = { defaults: Fields; host: Fields; workspaces: Record<string, Fields> };

const secretNames = ["secret", "encrypt_key", "token", "api_key", "webhook_url", "webhook_signing_secret", "private_key"];
const refs = new WeakMap<PluginPlatformConfig, Map<string, string>>();
const prefix = "AICR_SEALED_";
const mask = "********";
const shape = pluginPlatformConfigSchema.shape.plugin_platform.shape;
export const schema = {
  workspace: z.toJSONSchema(shape.workspaces.unwrap().valueType, { io: "input", unrepresentable: "any" }),
  defaults: z.toJSONSchema(shape.defaults, { io: "input", unrepresentable: "any" }),
  host: z.toJSONSchema(shape.host.unwrap(), { io: "input", unrepresentable: "any" }),
};
export const readOnly = ["schema_version", "storage", "model_slots", "review_workers", "admin", "telemetry",
  ...Object.keys(shape.host.unwrap().shape).filter((key) => key !== "model_bindings").map((key) => "host." + key),
  "plugin_instances"];
const privileged = new Set(["webhooks", "outputs", "git_repositories", "svn_repositories", "p4_repositories",
  "mcp_servers", "web_search", "feedback", "agent_resources", "rate_limit_pool_policies"]);

export function readConfigSecret(config: PluginPlatformConfig | undefined, envName: string): string | undefined {
  if (!envName.startsWith(prefix)) return process.env[envName];
  return config && refs.get(config)?.get(envName);
}

export function invalid(key = "errors.config_invalid"): never {
  throw createSdkError(ErrorCode.InvalidContract, key);
}

export function denied(): never {
  throw createSdkError(ErrorCode.Denied, "errors.config_scope_denied");
}

export function object(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validKey(key: string): boolean {
  return key.length > 0 && key.length <= 512 && !Object.hasOwn(Object.prototype, key) && key !== "prototype" &&
    !Array.from(key).some((character) => character.charCodeAt(0) < 32);
}

export function writable(scope: Scope, name: string, admin: boolean): boolean {
  if (scope !== "workspace" && !admin) return false;
  if (scope === "host") return name === "model_bindings";
  return !readOnly.includes(name) && (admin || !privileged.has(name));
}

function child(node: unknown, key: string): unknown {
  if (!object(node)) return undefined;
  if (Array.isArray(node.anyOf)) {
    return node.anyOf.map((item) => child(item, key)).find(Boolean);
  }
  if (object(node.properties) && Object.hasOwn(node.properties, key)) return node.properties[key];
  return object(node.additionalProperties) ? node.additionalProperties : undefined;
}

// A slot permits a name or a definition, and a definition permits a list
// or an object. JSON Schema represents this as nested anyOf branches.
function arrayItems(node: unknown): unknown {
  if (!object(node)) return undefined;
  return node.items ?? (Array.isArray(node.anyOf) ? node.anyOf.map(arrayItems).find(Boolean) : undefined);
}

export function known(scope: Scope, path: readonly string[]): boolean {
  return Boolean(path.reduce<unknown>((node, key) => child(node, key), schema[scope]));
}

function secretProperty(node: unknown, name: string): boolean {
  return secretNames.includes(name) && object(node) && object(node.properties) && Object.hasOwn(node.properties, name + "_env");
}

function inherited(value: unknown): boolean {
  return object(value) && value.$inherit === true && Object.keys(value).length === 1;
}

// Plaintext and env references are mutually exclusive. A client can never name a
// process environment variable. Reuse is tied to the original destination and ID.
function validatePatch(value: unknown, node: unknown, scope: Scope, depth: number): void {
  if (depth > 32) invalid();
  if (Array.isArray(value)) {
    if (!object(node)) invalid();
    const items = arrayItems(node);
    for (const item of value) validatePatch(item, items, scope, depth + 1);
  } else if (object(value)) {
    if (depth && scope === "workspace" && inherited(value)) return;
    for (const [key, field] of Object.entries(value)) {
      if (!validKey(key)) invalid();
      if (secretProperty(node, key)) {
        if (field !== null && (typeof field !== "string" || !field.trim() || /^(?:\*+|•+|\[redacted\])$/iu.test(field))) {
          invalid("errors.config_secret_invalid");
        }
        continue;
      }
      const next = child(node, key);
      if (!next) invalid("errors.config_unknown_field");
      if (key.endsWith("_env") && object(node) && object(node.properties)) denied();
      if (typeof field === "string" && /(?:endpoint|_url)$/u.test(key) && URL.canParse(field)) {
        const url = new URL(field);
        if (url.password || url.username || url.search || url.hash) invalid("errors.config_endpoint_invalid");
      }
      validatePatch(field, next, scope, depth + 1);
    }
  }
}

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => {
    // A third-party plugin's config is opaque to the host schema. Only expose
    // its identity; arbitrary properties may contain unlabelled credentials.
    if (key === "config" && Object.hasOwn(value, "plugin_id") || secretNames.includes(key) || key.endsWith("_env") ||
        /(?:password|credential|authorization|private_key)/iu.test(key)) {
      return [key, field == null ? null : mask];
    }
    if (typeof field === "string" && URL.canParse(field)) {
      const url = new URL(field);
      if (url.password || url.username || url.search || url.hash) return [key, mask];
    }
    return [key, redact(field)];
  }));
}

export function getLayer(layers: Layers, scope: Scope, workspace: string): Fields {
  return scope === "workspace" ? layers.workspaces[workspace] ?? {} : layers[scope];
}

export function replaceLayer(layers: Layers, scope: Scope, workspace: string, layer: Fields): Layers {
  if (scope !== "workspace") return { ...layers, [scope]: layer };
  const workspaces = { ...layers.workspaces };
  if (Object.keys(layer).length) workspaces[workspace] = layer;
  else delete workspaces[workspace];
  return { ...layers, workspaces };
}

// Null in a patch removes a DB override. $inherit masks a workspace file
// override too. Arrays are whole values, so [] has independent meaning.
export function merge(base: Fields, patch: Fields, editing = false, parent = ""): Fields {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!validKey(key)) invalid();
    if (editing && value === null && !secretNames.includes(key) || !editing && inherited(value)) {
      delete out[key];
    } else if (parent === "model_chains" || key === "capability_cache" && object(value)) {
      // A chain definition is atomic; never inherit omitted fallbacks or retry limits.
      out[key] = value;
    } else if (object(value) && !inherited(value)) {
      const original = out[key];
      const nested = merge(object(original) && !inherited(original) ? original : {}, value, editing, key);
      if (editing && !Object.keys(nested).length) delete out[key];
      else out[key] = nested;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function destination(value: Fields): string {
  return digestStructured(["endpoint", "status_endpoint", "plugin_id", "binding", "repository_id", "app_id", "provider",
    "telegram_chat_id", "webhook_url", "webhook_url_env", "feishu_app"].map((name) => value[name] ?? null));
}

// Replacing the channel array can omit the deployment-owned Feishu binding. An
// admin may keep it on the very same webhook, but never name an env var, switch
// the tenant/application, or attach the credential to a different destination.
function preserveFeishuBindings(prior: Fields | undefined, row: Fields) {
  // The masked app identity may round-trip, but only the file can bind a
  // credential to a chat. Never inherit an app from a different plugin.
  if (row.feishu_app !== undefined || prior?.feishu_app !== undefined) {
    if (!prior || prior.plugin_id !== row.plugin_id || !object(prior.feishu_app)) denied();
    const { app_secret_env: _secret, ...visible } = prior.feishu_app;
    if (row !== prior && row.feishu_app !== undefined && digestStructured(row.feishu_app) !== digestStructured(visible)) denied();
    row.feishu_app = structuredClone(prior.feishu_app);
  }
  const diagram = object(row.diagram) ? row.diagram : {};
  const upload = prior && object(prior.diagram) && prior.diagram.feishu_upload;
  if (!prior || !object(upload) || destination(prior) !== destination(row)) {
    if (diagram.feishu_upload !== undefined) denied();
    return;
  }
  if (prior === row) return;
  if (diagram.feishu_upload !== undefined) {
    const { app_secret_env: _secret, ...visible } = upload;
    if (digestStructured(diagram.feishu_upload) !== digestStructured(visible)) denied();
  }
  row.diagram = { ...diagram, feishu_upload: structuredClone(upload) };
}

function guardDestinations(before: unknown, after: unknown): void {
  if (Array.isArray(after)) {
    const previous = Array.isArray(before) ? before : [];
    for (const row of after) {
      if (!object(row)) continue;
      const id = row.id ? "id" : "provider";
      const prior = previous.find((item) => item?.[id] && item[id] === row[id]);
      if (prior) {
        for (const key of secretNames) {
          if (!Object.hasOwn(row, key)) {
            if (Object.hasOwn(prior, key)) row[key] = prior[key];
            else if (prior[key + "_env"]) row[key + "_env"] = prior[key + "_env"];
          }
        }
      }
      if (row.plugin_id === "@aicr/plugin-integration-feishu") preserveFeishuBindings(prior, row);
      guardDestinations(prior, row);
    }
    return;
  }
  if (!object(before) || !object(after)) return;
  for (const key of Object.keys(after)) {
    if (secretNames.includes(key) || key.endsWith("_env")) {
      if (key.endsWith("_env") && Object.hasOwn(after, key.slice(0, -4))) continue;
      if (after[key] && after[key] === before[key] && destination(before) !== destination(after)) {
        invalid("errors.config_credential_destination_changed");
      }
    } else guardDestinations(before[key], after[key]);
  }
}

export function editLayer(base: Fields, previous: Fields, patch: Fields, scope: Scope, admin: boolean): Fields {
  for (const name of Object.keys(patch)) if (!writable(scope, name, admin)) denied();
  validatePatch(patch, schema[scope], scope, 0);
  const next = merge(previous, structuredClone(patch), true);
  // Pin an imported cache to the actual account reference in this preview.
  // Never implicitly re-bind a previously imported cache on credential rotation.
  if (scope === "host" && object(patch.model_bindings) && object(next.model_bindings)) {
    const host = materialize(merge(base, next), schema.host, ["host", ""], new Map()) as Fields;
    for (const [alias, edit] of Object.entries(patch.model_bindings)) {
      if (!object(edit) || !object(edit.capability_cache)) continue;
      if (Object.hasOwn(edit.capability_cache, "api_key")) denied();
      const binding = next.model_bindings[alias];
      const actual = object(host.model_bindings) && host.model_bindings[alias];
      if (!object(binding) || !object(binding.capability_cache) || !object(actual)) invalid();
      if (actual.api_key_env) binding.capability_cache.api_key_env = actual.api_key_env;
    }
  }
  guardDestinations(merge(base, previous), merge(base, next));
  return next;
}

function deploymentKey(): Buffer {
  const raw = process.env.AICR_CONFIG_SECRETS_KEY?.trim() ?? "";
  const hex = /^[0-9a-f]{64}$/iu.test(raw);
  const key = hex ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32 || !hex && key.toString("base64") !== raw) invalid("errors.config_key_invalid");
  return key;
}

// Keep secrets outside serializable runtime snapshots. A random env reference
// from a different snapshot never resolves unless it is bound in this config.
function materialize(value: unknown, node: unknown, path: string[], credentials: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    const items = arrayItems(node);
    return value.map((row, i) => materialize(row, items, [...path, String(i)], credentials));
  }
  if (!object(value)) return value;
  const result: Fields = {};
  for (const [key, field] of Object.entries(value)) {
    if (secretProperty(node, key)) {
      if (field !== null) {
        if (typeof field !== "string") invalid();
        const id = prefix + createHmac("sha256", deploymentKey()).update(JSON.stringify([...path, key, field])).digest("hex");
        result[key + "_env"] = id;
        credentials.set(id, field);
      }
    } else if (!key.endsWith("_env") || !Object.hasOwn(value, key.slice(0, -4))) {
      result[key] = materialize(field, child(node, key), [...path, key], credentials);
    }
  }
  return result;
}

export function layerOf(config: PluginPlatformConfig, scope: Scope, workspace: string): Fields {
  const platform = config.plugin_platform;
  return scope === "workspace" ? platform.workspaces[workspace] ?? {} : platform[scope];
}

export function buildConfig(baseline: PluginPlatformConfig, layers: Layers): PluginPlatformConfig {
  const credentials = new Map<string, string>();
  const platform = baseline.plugin_platform;
  const apply = (scope: Scope, ws = "") => materialize(merge(layerOf(baseline, scope, ws), getLayer(layers, scope, ws)),
    schema[scope], [scope, ws], credentials);
  const names = new Set([...Object.keys(platform.workspaces), ...Object.keys(layers.workspaces)]);
  const workspaces = Object.fromEntries([...names].map((ws) => [ws, apply("workspace", ws)]));
  const input = { plugin_platform: { ...platform, host: apply("host"), defaults: apply("defaults"), workspaces } };
  try {
    const config = pluginPlatformConfigSchema.parse(input);
    for (const workspace of names.size ? names : ["default"]) resolveWorkspacePlatformConfig(config, workspace);
    refs.set(config, credentials);
    return config;
  } catch (error) {
    // Only return a validated field path. Zod messages can echo secrets.
    const path = error instanceof z.ZodError ? error.issues[0]?.path.map(String).join(".") :
      error instanceof Error ? /^errors\.(?:unsupported_reasoning_effort|model_output_limit) (.+)$/u.exec(error.message)?.[1] : undefined;
    if (path && /^[\w.[\]-]{1,256}$/u.test(path)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.config_validation_failed", { args: { field: path } });
    }
    return invalid("errors.config_validation_failed");
  }
}

function hasSecrets(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSecrets);
  if (!object(value)) return false;
  return Object.entries(value).some(([key, field]) => secretNames.includes(key) && typeof field === "string" || hasSecrets(field));
}

export function seal(meta: Fields, layers: Layers): { payload: Fields; digest: string } {
  const data = { ...meta, layers };
  const hash = digestStructured(data);
  if (!hasSecrets(layers)) return { payload: data, digest: hash };
  const key = deploymentKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(digestStructured(meta)));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(layers)), cipher.final()]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
  // Retries must identify the same operation even though each encryption uses a fresh IV.
  return { payload: { ...meta, sealed }, digest: createHmac("sha256", key).update(hash).digest("hex") };
}

export function open(payload: Fields, digest: string): Layers {
  const { sealed, layers, ...meta } = payload;
  try {
    let value = layers;
    if (typeof sealed === "string") {
      const bytes = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", deploymentKey(), bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(digestStructured(meta)));
      decipher.setAuthTag(bytes.subarray(12, 28));
      value = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
    }
    const hash = digestStructured({ ...meta, layers: value });
    const expected = sealed ? createHmac("sha256", deploymentKey()).update(hash).digest("hex") : hash;
    if (expected !== digest || !object(value) || !object(value.host) || !object(value.defaults) || !object(value.workspaces) ||
        Boolean(sealed) !== hasSecrets(value)) invalid();
    return value as Layers;
  } catch {
    throw createSdkError(ErrorCode.Conflict, "errors.config_revision_integrity_failed");
  }
}
