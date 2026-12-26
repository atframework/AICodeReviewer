import { loadBundledModelCatalog, type BundledModelCatalogEntry } from "@aicr/plugin-model-providers";
import { digestStructured } from "@aicr/plugin-sdk";
import type { PluginPlatformConfig } from "@aicr/runtime";

type Binding = NonNullable<PluginPlatformConfig["plugin_platform"]["host"]["model_bindings"]>[string];

function endpoint(value: string) {
  return URL.parse(value)?.href.replace(/\/+$/u, "");
}

function positive(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Only the exact deployed endpoint can supply implicit defaults. A model ID
 * alone can describe several plans with different limits on different hosts. */
export function resolveModelCapabilities(binding: Binding, now = Date.now(),
  catalog: ReadonlyMap<string, BundledModelCatalogEntry> = loadBundledModelCatalog()) {
  const url = endpoint(binding.endpoint);
  const cache = binding.capability_cache;
  const fresh = cache && cache.fetched_at <= now && cache.expires_at > now &&
    cache.provider === binding.provider && cache.model === binding.model && endpoint(cache.endpoint) === url &&
    cache.vertex_project === binding.vertex_project && cache.vertex_location === binding.vertex_location &&
    cache.aws_region === binding.aws_region && cache.api_key_env === binding.api_key_env && cache.api_version === binding.api_version ? cache : undefined;
  const matches = [...catalog.values()].filter((entry) => entry.modelId === binding.model &&
    entry.endpoint && endpoint(entry.endpoint) === url &&
    (!binding.catalog_provider || binding.catalog_provider === entry.providerId));
  const bundled = matches.length === 1 ? matches[0] : undefined;
  let conflict = false;
  const limit = (explicit?: number, online?: number, local?: number) => {
    const known = positive(online) ?? positive(local);
    if (!known) return explicit;
    if (explicit && explicit > known) conflict = true;
    return Math.min(known, explicit ?? known);
  };
  const window = limit(binding.context_window_tokens, fresh?.context_window_tokens, bundled?.contextWindow);
  const maxInput = limit(binding.max_input_tokens, fresh?.max_input_tokens, bundled?.maxInputTokens);
  const maxOutput = limit(binding.max_output_tokens, fresh?.max_output_tokens, bundled?.maxOutputTokens);
  const source = fresh ? "online_cache" : bundled ? "bundled" :
    window || maxInput || maxOutput ? "binding" : "unknown";
  return {
    capabilitySource: source,
    capabilityVersion: digestStructured([binding.provider, url, binding.model, binding.api_version,
      binding.api_key_env, binding.vertex_project, binding.vertex_location, binding.aws_region, fresh?.version, bundled?.catalogId, window, maxInput, maxOutput]),
    ...(fresh ? { capabilityFetchedAt: fresh.fetched_at, capabilityExpiresAt: fresh.expires_at } : {}),
    ...(conflict ? { capabilityConflict: true } : {}),
    ...(window ? { contextWindow: window } : {}),
    ...(maxInput ? { maxInputTokens: maxInput } : {}),
    ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
  };
}
