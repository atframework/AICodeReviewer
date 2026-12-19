import type { BedrockRuntimeClient, BedrockRuntimeClientConfig, ConverseCommandInput, ConverseStreamCommandInput,
  ConverseStreamOutput, TokenUsage } from "@aws-sdk/client-bedrock-runtime";
import { isPlainObject } from "@aicr/core";

import { dispatchDirectModelRequest, LlmProviderError, normalizeFinishReason, type ChatCompletionClient, type ChatCompletionInput, type ChatCompletionUsage, type ModelSpec } from "./index.js";

type Credentials = BedrockRuntimeClientConfig["credentials"];
export type { ConverseStreamOutput };
const models = new WeakMap<ModelSpec, Promise<BedrockRuntimeClient>>();
const managedHeaders = new Set(["authorization", "host", "content-length", "proxy-authorization", "x-amz-date",
  "x-amz-security-token", "x-amz-content-sha256", "x-amzn-bedrock-bearer-token"]);

function credentials(model: ModelSpec): Credentials {
  const { awsAccessKey, awsAccessKeyEnv, awsSecretKey, awsSecretKeyEnv, awsSessionToken, awsSessionTokenEnv } = model;
  if (awsAccessKey === undefined && awsAccessKeyEnv === undefined && awsSecretKey === undefined && awsSecretKeyEnv === undefined &&
    awsSessionToken === undefined && awsSessionTokenEnv === undefined) return undefined;
  return async () => {
    const accessKeyId = awsAccessKey ?? (awsAccessKeyEnv ? process.env[awsAccessKeyEnv] : undefined);
    const secretAccessKey = awsSecretKey ?? (awsSecretKeyEnv ? process.env[awsSecretKeyEnv] : undefined);
    const sessionToken = awsSessionToken ?? (awsSessionTokenEnv ? process.env[awsSessionTokenEnv] : undefined);
    if (!accessKeyId || !secretAccessKey || (awsSessionTokenEnv && !sessionToken)) {
      throw new LlmProviderError("The configured AWS credential set for Bedrock is incomplete.");
    }
    return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  };
}

function endpointFor(model: ModelSpec, explicitAuth: boolean): string | undefined {
  if (!model.baseUrl) return undefined;
  const endpoint = new URL(model.baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") {
    throw new TypeError("Bedrock base URL must be an HTTPS origin or an HTTP loopback origin.");
  }
  if (endpoint.protocol === "http:" && !explicitAuth) {
    throw new TypeError("An HTTP loopback Bedrock endpoint requires explicit AWS credentials.");
  }
  return endpoint.origin;
}

async function createBedrockClient(model: ModelSpec): Promise<BedrockRuntimeClient> {
  const { BedrockRuntimeClient } = await import("@aws-sdk/client-bedrock-runtime");
  const explicit = credentials(model);
  const bearer = !explicit && !model.awsProfile
    ? model.apiKey ?? (model.apiKeyEnv ? process.env[model.apiKeyEnv] : process.env.AWS_BEARER_TOKEN_BEDROCK) : undefined;
  if (!explicit && !model.awsProfile && model.apiKeyEnv && !bearer) {
    throw new LlmProviderError("The configured Bedrock token environment variable is empty.");
  }
  const endpoint = endpointFor(model, Boolean(explicit || (bearer && (model.apiKey || model.apiKeyEnv))));
  const arnRegion = /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/u.exec(model.modelId)?.[1];
  const region = arnRegion ?? model.awsRegion;
  const config: BedrockRuntimeClientConfig = {
    maxAttempts: 1,
    ...(region ? { region } : {}),
    ...(model.awsProfile ? { profile: model.awsProfile } : {}),
    ...(explicit ? { credentials: explicit, authSchemePreference: ["sigv4"] } : {}),
    ...(bearer ? { token: { token: bearer }, authSchemePreference: ["httpBearerAuth"] } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
  if (model.httpProxy) {
    const [{ NodeHttpHandler }, { HttpsProxyAgent }] = await Promise.all([import("@smithy/node-http-handler"), import("https-proxy-agent")]);
    config.requestHandler = new NodeHttpHandler({ httpsAgent: new HttpsProxyAgent(model.httpProxy) });
  } else if (endpoint?.startsWith("http:")) {
    const { NodeHttpHandler } = await import("@smithy/node-http-handler");
    config.requestHandler = new NodeHttpHandler();
  }
  const headers = Object.entries(model.extraHeaders ?? {});
  if (headers.some(([name]) => managedHeaders.has(name.toLowerCase()))) {
    throw new TypeError("Bedrock request headers cannot override credentials or the destination.");
  }
  const client = new BedrockRuntimeClient(config);
  if (headers.length) client.middlewareStack.add(next => async args => {
    if (typeof args.request === "object" && args.request !== null && "headers" in args.request) {
      Object.assign(args.request.headers as object, Object.fromEntries(headers));
    }
    return next(args);
  }, { name: "aicrBedrockHeaders", step: "build" });
  return client;
}

function clientFor(model: ModelSpec): Promise<BedrockRuntimeClient> {
  const cached = models.get(model);
  if (cached) return cached;
  const client = createBedrockClient(model);
  models.set(model, client);
  return client;
}

function createRequest(input: ChatCompletionInput): ConverseCommandInput {
  const { model } = input;
  const system: NonNullable<ConverseCommandInput["system"]> = [];
  const messages: NonNullable<ConverseCommandInput["messages"]> = [];
  for (const message of input.messages) {
    if (message.role === "system") {
      system.push({ text: message.content });
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    const text = { text: message.content };
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content?.push(text);
    else messages.push({ role, content: [text] });
  }
  const allowOverrides = input.useModelRequestOverrides !== false;
  const overrides = allowOverrides ? { ...model.extraParams, ...model.extraBody } as Partial<ConverseCommandInput> : {};
  const schema = allowOverrides && model.responseFormat?.kind === "json_schema" ? model.responseFormat.schema : undefined;
  const inference = { ...overrides.inferenceConfig, ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}) };
  return { ...overrides, modelId: model.modelId, messages, system: system.length ? system : undefined,
    inferenceConfig: Object.keys(inference).length ? inference : undefined,
    ...(schema ? { outputConfig: { ...overrides.outputConfig,
      textFormat: { type: "json_schema", structure: { jsonSchema: { name: "response", schema: JSON.stringify(schema) } } } } } : {}),
  };
}

export function normalizeBedrockUsage(usage: TokenUsage | undefined): ChatCompletionUsage | undefined {
  if (!usage) return undefined;
  const valid = (value?: number) => value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = valid(usage.inputTokens);
  const output = valid(usage.outputTokens);
  const read = valid(usage.cacheReadInputTokens);
  const written = valid(usage.cacheWriteInputTokens);
  const prompt = input === undefined ? undefined : input + (read ?? 0) + (written ?? 0);
  const rawTotal = valid(usage.totalTokens);
  const total = prompt === undefined || output === undefined ? rawTotal : Math.max(rawTotal ?? 0, prompt + output);
  return { ...(prompt === undefined ? {} : { promptTokens: prompt }), ...(output === undefined ? {} : { completionTokens: output }),
    ...(read === undefined ? {} : { cachedPromptTokens: read }), ...(written === undefined ? {} : { cacheCreationTokens: written }),
    ...(total === undefined ? {} : { totalTokens: total }) };
}

function providerError(error: unknown): LlmProviderError {
  if (error instanceof LlmProviderError) return error;
  const metadata = error as { $metadata?: { httpStatusCode?: number };
    $response?: { headers?: { "retry-after"?: string } } } | undefined;
  const status = metadata?.$metadata?.httpStatusCode;
  const retryAfter = metadata?.$response?.headers?.["retry-after"];
  return new LlmProviderError(status === undefined ? "The host could not complete the Bedrock request."
    : `Amazon Bedrock returned ${status}.`, { ...(status === undefined ? {} : { status }), ...(retryAfter ? { retryAfter } : {}) });
}

export function encodeBedrockFrame(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
    const original = this[key];
    return original instanceof Uint8Array ? { aicrBedrockBytes: Buffer.from(original).toString("base64") } : item;
  });
}

export function decodeBedrockFrame(raw: string): unknown {
  return JSON.parse(raw, (_key, item: unknown) => isPlainObject(item) && Object.keys(item).length === 1 &&
    typeof item.aicrBedrockBytes === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(item.aicrBedrockBytes)
    ? Buffer.from(item.aicrBedrockBytes, "base64") : item) as unknown;
}

export async function forwardBuiltinBedrockRequest(model: ModelSpec, serialized: string, maxTokens: number, signal: AbortSignal,
  dispatch: <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>): Promise<Response> {
  const parsed = decodeBedrockFrame(serialized);
  if (!isPlainObject(parsed) || parsed.modelId !== model.modelId || !Array.isArray(parsed.messages)) {
    throw new TypeError("Invalid built-in agent Bedrock request.");
  }
  const { inferenceConfig, system, messages, toolConfig, additionalModelRequestFields } = parsed as unknown as ConverseStreamCommandInput;
  const configured = { ...model.extraParams, ...model.extraBody } as Partial<ConverseStreamCommandInput>;
  const requested = inferenceConfig?.maxTokens ?? maxTokens;
  if (!Number.isSafeInteger(requested) || requested < 1) throw new TypeError("Invalid Bedrock output token limit.");
  const request: ConverseStreamCommandInput = { ...configured, modelId: model.modelId, system, messages, toolConfig,
    additionalModelRequestFields: configured.additionalModelRequestFields ?? additionalModelRequestFields,
    inferenceConfig: { ...configured.inferenceConfig, ...inferenceConfig, maxTokens: Math.min(requested, maxTokens) } };
  const requestSignal = model.timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(model.timeoutMs)]) : signal;
  const [{ ConverseStreamCommand }, client] = await Promise.all([import("@aws-sdk/client-bedrock-runtime"), clientFor(model)]);
  const explicit = credentials(model);
  if (typeof explicit === "function") await explicit();
  requestSignal.throwIfAborted();
  try {
    const output = await dispatch(requestSignal, () => client.send(new ConverseStreamCommand(request), { abortSignal: requestSignal }));
    if (!output.stream) throw new LlmProviderError("Amazon Bedrock returned an empty stream.");
    const events = output.stream[Symbol.asyncIterator]();
    const encoder = new TextEncoder();
    let stopped = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const item = await events.next();
        if (item.done) {
          if (stopped) controller.close();
          else controller.error(new LlmProviderError("Amazon Bedrock closed an incomplete stream."));
          return;
        }
        if (Object.keys(item.value).some(key => /Exception$/u.test(key))) {
          await events.return?.();
          controller.error(new LlmProviderError("Amazon Bedrock interrupted the stream."));
          return;
        }
        stopped ||= item.value.messageStop !== undefined;
        controller.enqueue(encoder.encode(`data: ${encodeBedrockFrame(item.value)}\n\n`));
      },
      async cancel() { await events.return?.(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  } catch (error) {
    requestSignal.throwIfAborted();
    const failure = providerError(error);
    if (failure.status === undefined) throw failure;
    return new Response(failure.message, { status: failure.status,
      ...(failure.retryAfter ? { headers: { "retry-after": failure.retryAfter } } : {}) });
  }
}

export function createBedrockChatClient(): ChatCompletionClient {
  return {
    async complete(input) {
      const limit = AbortSignal.timeout(input.model.timeoutMs ?? 60_000);
      const signal = input.signal ? AbortSignal.any([input.signal, limit]) : limit;
      signal.throwIfAborted();
      const [{ ConverseCommand }, client] = await Promise.all([import("@aws-sdk/client-bedrock-runtime"), clientFor(input.model)]);
      try {
        const explicit = credentials(input.model);
        if (typeof explicit === "function") await explicit();
        const command = new ConverseCommand(createRequest(input));
        const raw = await dispatchDirectModelRequest(input, () => client.send(command, { abortSignal: signal }));
        const parts = raw.output?.message?.content ?? [];
        const reasoning = parts.map(block => block.reasoningContent?.reasoningText?.text ?? "").join("");
        const usage = normalizeBedrockUsage(raw.usage);
        const finishReason = normalizeFinishReason(raw.stopReason);
        return { providerId: input.model.providerId, modelId: input.model.modelId,
          content: parts.map(block => block.text ?? "").join(""), ...(reasoning ? { reasoningContent: reasoning } : {}),
          ...(finishReason ? { finishReason } : {}), ...(usage ? { usage } : {}), raw };
      } catch (error) {
        signal.throwIfAborted();
        throw providerError(error);
      }
    },
  };
}
