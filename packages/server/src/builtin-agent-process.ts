import { once } from "node:events";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import {
  BUILTIN_AGENT_PROTOCOL_VERSION, BUILTIN_WORKER_CONTAINER_PATH, builtinCompactionThreshold, createBuiltinFrameReader, encodeBuiltinFrame,
  isBuiltinSessionCheckpoint, type BuiltinFrame, type BuiltinStartFrame, type AgentCompactionOptions, type BuiltinSessionCheckpoint, type AgentWebSearchOptions,
  type BuiltinPiPackage, type BuiltinLensInput,
} from "@aicr/agents";
import {
  createBuiltinModelUsageReader, estimateCost, extractModelPricing, forwardBuiltinChatRequest,
  LlmBudgetExceededError, LlmProviderError, type ChatCompletionUsage, type ModelSpec,
} from "@aicr/llm";
import type { AicrOutputToolDefinition } from "@aicr/mcp-output";
import type { SandboxBackend, SandboxSpawnOptions, SandboxSpawnResult } from "@aicr/sandbox";
import { DEFAULT_TIMEOUT_MS } from "@aicr/sandbox";
import { createBuiltinSearchBroker } from "./builtin-search.js";

const MAX_MODEL_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODEL_ERROR_BYTES = 64 * 1024;
export class BuiltinPackageStartupError extends Error {}

async function streamModelResponse(body: ReadableStream<Uint8Array>, write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_MODEL_RESPONSE_BYTES) throw new Error("Model response exceeds the built-in agent transport limit.");
      await write(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readModelErrorBody(body: ReadableStream<Uint8Array> | null): Promise<string | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < MAX_MODEL_ERROR_BYTES) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value.subarray(0, MAX_MODEL_ERROR_BYTES - bytes);
      chunks.push(chunk);
      bytes += chunk.byteLength;
    }
  } catch {
    // Preserve the status and any partial body; diagnostics must not hide the provider failure.
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

export async function runBuiltinAgentProcess(input: {
  readonly sandbox: SandboxBackend;
  readonly spawn: SandboxSpawnOptions;
  readonly task: string;
  readonly model: ModelSpec;
  readonly compaction?: AgentCompactionOptions;
  readonly checkpoint?: BuiltinSessionCheckpoint;
  readonly webSearch?: AgentWebSearchOptions;
  readonly delegateEvidence?: boolean;
  readonly lens?: BuiltinLensInput;
  readonly packages?: readonly BuiltinPiPackage[];
  readonly beforeRequest?: (model: ModelSpec) => Promise<void>;
  readonly onRequestCost?: (cost: number) => void;
  readonly tools: readonly AicrOutputToolDefinition[];
}): Promise<{ result: SandboxSpawnResult; content: string; requestCount: number; checkpoint: BuiltinSessionCheckpoint; usage?: ChatCompletionUsage }> {
  const { sandbox, spawn, model, tools } = input;
  if (sandbox.kind === "k8s_pod" || sandbox.kind === "firecracker") {
    throw new TypeError(`Built-in agent requires a managed duplex worker channel for ${sandbox.kind}.`);
  }
  if (input.packages?.length && sandbox.kind !== "docker" && sandbox.kind !== "podman" && sandbox.kind !== "docker_socket") {
    throw new TypeError("Catalog packages require an isolated Docker or Podman worker.");
  }
  if (!(model.providerKind === "openai_compatible" || model.providerKind === "ollama" ||
    model.providerKind === "azure_openai" || model.providerKind === "anthropic" || model.providerKind === "google_ai_studio")) {
    throw new TypeError(`Built-in agent model transport does not yet support ${model.providerKind}.`);
  }
  if (!model.contextWindow || !model.maxOutputTokens) {
    throw new TypeError(`Built-in agent requires context_window and max_output_tokens for ${model.providerId}/${model.modelId}.`);
  }
  if (model.httpProxy) throw new TypeError("Built-in agent does not yet support an explicit model proxy.");
  const abort = new AbortController();
  const deadline = AbortSignal.timeout(spawn.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = AbortSignal.any([abort.signal, deadline, ...(spawn.signal ? [spawn.signal] : [])]);
  const search = createBuiltinSearchBroker(input.webSearch, signal);
  const thinkingLevel = model.thinking?.enabled === false || model.thinkingLevel === "off" ? "off"
    : model.reasoningEffort ?? model.defaultReasoningEffort ?? model.thinkingLevel;
  const stdin = new PassThrough();
  const events: string[] = [];
  const handlers = new Map<string, AicrOutputToolDefinition>(tools.map(tool => [tool.name, tool]));
  const start: BuiltinStartFrame = {
    type: "start", version: BUILTIN_AGENT_PROTOCOL_VERSION, task: input.task,
    providerId: model.providerId, modelId: model.modelId, contextWindow: model.contextWindow,
    api: model.providerKind === "anthropic" ? "anthropic-messages"
      : model.providerKind === "google_ai_studio" ? "google-generative-ai" : "openai-completions",
    maxTokens: model.maxOutputTokens, reasoning: model.supportsReasoning === true,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    supportsVision: model.supportsVision === true,
    compaction: { auto: input.compaction?.auto ?? true, triggerTokens: builtinCompactionThreshold(model.contextWindow, input.compaction) },
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ...(search ? { search: { providers: search.providers } } : {}),
    ...(input.delegateEvidence && !input.checkpoint ? { delegateEvidence: true } : {}),
    ...(input.lens ? { lens: input.lens } : {}),
    ...(input.packages?.length ? { packages: input.packages } : {}),
    ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
  };
  const send = (frame: BuiltinFrame): boolean => {
    if (stdin.destroyed || stdin.writableEnded || signal.aborted) return true;
    return stdin.write(encodeBuiltinFrame(frame));
  };
  let requestCount = 0;
  let lastRequest = 0;
  let content: string | undefined;
  let checkpoint: BuiltinSessionCheckpoint | undefined;
  let failure: Error | undefined;
  let modelFailure: LlmProviderError | LlmBudgetExceededError | undefined;
  let priorRequest = Promise.resolve();
  const usage: Partial<Record<keyof ChatCompletionUsage, number>> = {};
  const reader = createBuiltinFrameReader(frame => {
    if (content !== undefined || failure) throw new Error("Built-in agent emitted a frame after termination.");
    if (frame.type === "event") {
      const line = `${JSON.stringify(frame.event)}\n`;
      events.push(line);
      spawn.onStdout?.(line);
      return;
    }
    if (frame.type === "settled" && typeof frame.content === "string" && isBuiltinSessionCheckpoint(frame.checkpoint)) {
      content = frame.content;
      checkpoint = frame.checkpoint;
      stdin.end();
      return;
    }
    if (frame.type === "failed" && typeof frame.message === "string") {
      failure = frame.code === "package_start_failed" && lastRequest === 0 && input.packages?.length
        ? new BuiltinPackageStartupError("The isolated worker could not load the optional package set before any request.")
        : new Error(frame.message);
      stdin.end();
      return;
    }
    if ((frame.type !== "tool-request" && frame.type !== "model-request" && frame.type !== "search-request") || frame.id !== lastRequest + 1) {
      throw new Error("Invalid built-in agent request sequence.");
    }
    const id = ++lastRequest;
    const reply = async (): Promise<void> => {
      signal.throwIfAborted();
      if (frame.type === "search-request") {
        if (!search) throw new Error("Search is unavailable.");
        send({ type: "search-reply", id, ...await search.request(frame) });
        return;
      }
      if (frame.type === "tool-request") {
        const tool = typeof frame.name === "string" ? handlers.get(frame.name) : undefined;
        if (!tool) throw new Error("Unknown built-in agent tool.");
        const result = await tool.call(frame.input);
        send({ type: "tool-reply", id, result });
        return;
      }
      if (typeof frame.body !== "string") throw new Error("Invalid built-in model request body.");
      await input.beforeRequest?.(model);
      signal.throwIfAborted();
      requestCount++;
      const response = await forwardBuiltinChatRequest(model, frame.body, signal);
      if (!response.ok) {
        const responseBody = await readModelErrorBody(response.body);
        modelFailure = new LlmProviderError(`Built-in agent provider returned ${response.status}.`, {
          status: response.status,
          ...(responseBody !== undefined ? { responseBody } : {}),
          ...(response.headers.get("retry-after") ? { retryAfter: response.headers.get("retry-after")! } : {}),
        });
        throw modelFailure;
      }
      if (!response.body) throw new Error("Model response has no body.");
      const accounting = createBuiltinModelUsageReader(model.providerKind);
      send({ type: "model-head", id, status: response.status,
        contentType: response.headers.get("content-type") ?? "text/event-stream" });
      try {
        await streamModelResponse(response.body, async chunk => {
          signal.throwIfAborted();
          accounting.push(chunk);
          if (!send({ type: "model-data", id, data: Buffer.from(chunk).toString("base64") })) {
            await once(stdin, "drain", { signal });
          }
        });
      } catch {
        send({ type: "model-error", id });
        return;
      }
      const bill = accounting.finish();
      if (bill) {
        for (const key of Object.keys(bill) as Array<keyof ChatCompletionUsage>) {
          const count = bill[key];
          if (count !== undefined && Number.isSafeInteger(count) && count >= 0) usage[key] = (usage[key] ?? 0) + count;
        }
        const cost = estimateCost(bill, extractModelPricing(model));
        if (cost > 0) input.onRequestCost?.(cost);
      }
      send({ type: "model-end", id });
    };
    const onRequestError = (error: unknown) => {
      if (frame.type === "model-request" && (error instanceof LlmBudgetExceededError || error instanceof LlmProviderError)) {
        modelFailure = error;
      }
      send({ type: "reply-error", id,
        message: frame.type === "tool-request" ? "The requested AICR tool could not complete."
          : frame.type === "search-request" ? "The configured search request failed." : "The configured model request failed." });
    };
    if (frame.type === "model-request") priorRequest = priorRequest.then(reply).catch(onRequestError);
    else void reply().catch(onRequestError);
  });
  try {
    send(start);
    const result = await sandbox.spawn({
      ...spawn, signal, stdinStream: stdin, replaceEnv: true, captureStdout: false,
      command: sandbox.kind === "native" ? spawn.command : ["node", BUILTIN_WORKER_CONTAINER_PATH],
      ...(sandbox.kind === "native" ? { env: { ...spawn.env, PATH: dirname(process.execPath),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } } : {}),
      onStdout(chunk) {
        try { reader.push(chunk); }
        catch (error) { failure = error instanceof Error ? error : new Error("Invalid built-in agent output."); abort.abort(failure); }
      },
    });
    spawn.signal?.throwIfAborted();
    reader.finish();
    if (result.timedOut || deadline.aborted) throw new Error(`Built-in agent timed out after ${result.durationMs}ms.`);
    if (modelFailure) throw modelFailure;
    if (failure) throw failure;
    if (result.exitCode !== 0 || content === undefined || checkpoint === undefined) {
      throw new Error(`Built-in agent worker did not settle successfully (exit ${result.exitCode ?? "unknown"}).`);
    }
    await priorRequest;
    if (deadline.aborted) throw new Error(`Built-in agent timed out after ${result.durationMs}ms.`);
    return { result: { ...result, stdout: events.join(""), stderr: "" }, content, requestCount, checkpoint,
      ...(Object.keys(usage).length ? { usage } : {}) };
  } finally {
    abort.abort();
    stdin.destroy();
  }
}
