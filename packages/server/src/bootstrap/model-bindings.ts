import { createOpenAiCompatibleProvider } from "@aicr/plugin-model-openai-compatible";
import { createModelProviderForKind } from "@aicr/plugin-model-providers";
import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ModelProvider, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import type { PluginPlatformConfig } from "@aicr/runtime";

export interface ModelEndpointOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly inputPerMTokMicros?: number;
  readonly outputPerMTokMicros?: number;
  readonly cacheReadPerMTokMicros?: number;
}

const noRedirect: typeof fetch = (target, options) => fetch(target, { ...options, redirect: "manual" });
const PROVIDER_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u;

function providerRequest(request: ModelRequest, modelRef: string) {
  const originals = new Map<string, string>();
  const wireName = (name: string) => {
    const wire = PROVIDER_TOOL_NAME.test(name) ? name : `tool_${digestStructured(name).slice(0, 32)}`;
    if (originals.has(wire) && originals.get(wire) !== name) {
      throw createSdkError(ErrorCode.Conflict, "errors.model_provider_tool_name_collision");
    }
    originals.set(wire, name);
    return wire;
  };
  const messages = request.messages.map((message) => message.toolCalls?.length
    ? { ...message, toolCalls: message.toolCalls.map((tool) => ({ ...tool, name: wireName(tool.name) })) } : message);
  const exposed = new Map<string, string>();
  const tools = request.tools?.map((tool) => {
    const name = wireName(tool.name);
    exposed.set(name, tool.name);
    return name === tool.name ? tool : { ...tool, name, description: `[${tool.name}] ${tool.description}` };
  });
  return {
    request: { ...request, modelRef, messages, ...(tools ? { tools } : {}) },
    toolName(wire: string) {
      const original = exposed.get(wire);
      if (!original) throw createSdkError(ErrorCode.InvalidContract, "errors.model_provider_unknown_tool");
      return original;
    },
  };
}

export function configureModelBindings(config: PluginPlatformConfig | undefined, endpoint?: ModelEndpointOptions) {
  const safeEndpoint: ModelEndpointOptions = endpoint ?? { baseUrl: "http://127.0.0.1:0", apiKey: "unconfigured" };
  const fallbackPrice = {
    inputPerMTokMicros: safeEndpoint.inputPerMTokMicros ?? 2_000_000,
    outputPerMTokMicros: safeEndpoint.outputPerMTokMicros ?? 6_000_000,
  };
  const fallback = createOpenAiCompatibleProvider({
    ...safeEndpoint, ...fallbackPrice, cacheReadPerMTokMicros: safeEndpoint.cacheReadPerMTokMicros ?? 500_000, fetchImpl: noRedirect,
  });
  const configured = config?.plugin_platform.host.model_bindings;
  const entries = new Map(Object.entries(configured ?? {}).map(([alias, binding]) => {
    const baseUrl = new URL(binding.endpoint).href.replace(/\/+$/u, "");
    const apiKey = binding.api_key_env ? process.env[binding.api_key_env]?.trim() : undefined;
    const pricing = {
      inputPerMTokMicros: binding.input_per_mtok_micros,
      outputPerMTokMicros: binding.output_per_mtok_micros,
      ...(binding.cache_read_per_mtok_micros !== undefined ? { cacheReadPerMTokMicros: binding.cache_read_per_mtok_micros } : {}),
      ...(binding.cache_write_per_mtok_micros !== undefined ? { cacheWritePerMTokMicros: binding.cache_write_per_mtok_micros } : {}),
    };
    return [alias, {
      workspaces: new Set(binding.workspaces), model: binding.model,
      digest: digestStructured({ ...binding, endpoint: baseUrl, workspaces: [...new Set(binding.workspaces)].sort() }),
      // Aliases on the same gateway share cooldown unless explicitly assigned a pool.
      pool: digestStructured(new URL(baseUrl).origin),
      credentialMissing: binding.api_key_env !== undefined && !apiKey,
      budgetPrice: {
        inputPerMTokMicros: Math.max(pricing.inputPerMTokMicros, pricing.cacheReadPerMTokMicros ?? 0, pricing.cacheWritePerMTokMicros ?? 0),
        outputPerMTokMicros: pricing.outputPerMTokMicros,
      },
      provider: createModelProviderForKind({
        kind: binding.provider, baseUrl, fetchImpl: noRedirect, ...pricing,
        ...(apiKey ? { apiKey } : {}),
        ...(binding.api_version ? { apiVersion: binding.api_version } : {}),
        ...(binding.vertex_project ? { vertexProject: binding.vertex_project } : {}),
        ...(binding.vertex_location ? { vertexLocation: binding.vertex_location } : {}),
        ...(binding.aws_region ? { awsRegion: binding.aws_region } : {}),
      }),
    }] as const;
  }));

  function bindingFor(workspace: string, alias: string) {
    const binding = entries.get(alias);
    if (!binding?.workspaces.has(workspace)) throw createSdkError(ErrorCode.Denied, "errors.review_model_binding_denied");
    if (binding.credentialMissing) throw createSdkError(ErrorCode.Denied, "errors.model_binding_credential_missing");
    return binding;
  }

  const workspaceBindings = (workspace: string) => [...entries]
    .filter(([, binding]) => binding.workspaces.has(workspace))
    .sort(([left], [right]) => left.localeCompare(right));
  const revision = (workspace: string) => configured === undefined ? undefined
    : digestStructured(workspaceBindings(workspace).map(([alias, binding]) => [alias, binding.digest]));
  const choose = (alias: string, call: Call) => configured === undefined
    ? { provider: fallback, model: alias } : bindingFor(call.scope.workspaceId, alias);
  const modelProvider: ModelProvider = {
    ...fallback,
    capabilities(alias, call) {
      const { provider, model } = choose(alias, call);
      return provider.capabilities(model, call);
    },
    validate(request, call) {
      const { provider, model } = choose(request.modelRef, call);
      return provider.validate(configured === undefined ? request : providerRequest(request, model).request, call);
    },
    async *stream(request, call) {
      call.signal.throwIfAborted();
      const { provider, model } = choose(request.modelRef, call);
      if (configured === undefined) {
        yield* provider.stream(request, call);
        return;
      }
      const wire = providerRequest(request, model);
      for await (const frame of provider.stream(wire.request, call)) {
        yield frame.kind === "tool_call" ? { ...frame, toolName: wire.toolName(frame.toolName ?? "") } : frame;
      }
    },
    async complete(request, call) {
      call.signal.throwIfAborted();
      const { provider, model } = choose(request.modelRef, call);
      if (configured === undefined) return provider.complete(request, call);
      const wire = providerRequest(request, model);
      const reply = await provider.complete(wire.request, call);
      return { ...reply, modelRef: request.modelRef, toolCalls: reply.toolCalls.map((tool) => ({ ...tool, name: wire.toolName(tool.name) })) };
    },
  };

  return {
    modelProvider,
    modelPrice: (workspace: string, alias: string) =>
      configured === undefined ? fallbackPrice : bindingFor(workspace, alias).budgetPrice,
    pools: (workspace: string) => Object.fromEntries(workspaceBindings(workspace).map(([alias, binding]) => [alias, binding.pool])),
    pin(workspace: string, aliases: readonly string[]) {
      if (configured !== undefined) for (const alias of aliases) bindingFor(workspace, alias);
      return revision(workspace);
    },
    assertRevision(workspace: string, saved: string | undefined) {
      if (saved !== revision(workspace)) throw createSdkError(ErrorCode.Denied, "errors.review_model_bindings_changed");
    },
  };
}
