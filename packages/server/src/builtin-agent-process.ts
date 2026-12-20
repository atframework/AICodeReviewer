import { ReviewBudgetExceeded } from "./review-recovery.js";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { isPlainObject, loadSystemPromptTemplateSync } from "@aicr/core";
import {
  BUILTIN_AGENT_PROTOCOL_VERSION, BUILTIN_STAGE_PROTOCOL_VERSION, BUILTIN_WORKER_CONTAINER_PATH, builtinCompactionThreshold, createBuiltinFrameReader, encodeBuiltinFrame,
  isBuiltinSessionCheckpoint, type BuiltinFrame, type BuiltinStartFrame, type AgentCompactionOptions, type BuiltinSessionCheckpoint, type AgentWebSearchOptions,
  type BuiltinPiPackage, type BuiltinLensInput, type BuiltinStageInstructions,
} from "@aicr/agents";
import { isBuiltinControlText, type BuiltinControlAction, type BuiltinControlDisposition } from "@aicr/agents";
import {
  createBuiltinModelUsageReader, estimateCost, extractModelPricing, forwardBuiltinBedrockRequest, forwardBuiltinChatRequest,
  forwardBuiltinCopilotRequest, resolveCopilotModel, vertexModelId,
  LlmBudgetExceededError, LlmProviderError, type ChatCompletionUsage, type ModelSpec,
} from "@aicr/llm";
import type { AicrOutputToolDefinition } from "@aicr/mcp-output";
import type { SandboxBackend, SandboxSpawnOptions, SandboxSpawnResult } from "@aicr/sandbox";
import { DEFAULT_TIMEOUT_MS } from "@aicr/sandbox";
import type { ReviewModelRequestJournal, ReviewModelRequestReceipt } from "@aicr/store";
import { createBuiltinSearchBroker } from "./builtin-search.js";

const MIN_MODEL_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODEL_RESPONSE_BYTES = 64 * 1024 * 1024;
// Streaming providers repeat metadata around the generated text and tool calls.
const MODEL_RESPONSE_BYTES_PER_TOKEN = 512;
const MAX_MODEL_ERROR_BYTES = 64 * 1024;
type BuiltinHostTool = Omit<AicrOutputToolDefinition, "name"> & {
  readonly name: AicrOutputToolDefinition["name"] | "aicr.get_step_evidence" | "aicr.submit_plan";
};

export class BuiltinPackageStartupError extends Error {}
class BuiltinModelResponseLimitError extends Error {}
class BuiltinModelReadError extends Error {}

async function streamModelResponse(body: ReadableStream<Uint8Array>, limit: number, write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch(cause => { throw new BuiltinModelReadError("Could not read the upstream response.", { cause }); });
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new BuiltinModelResponseLimitError("Model response exceeds the built-in agent transport limit.");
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

export type BuiltinSessionControl = (action: BuiltinControlAction, text: string) => Promise<BuiltinControlDisposition>;

const REVIEW_PROGRESS_DEADLINE_HINT = loadSystemPromptTemplateSync(fileURLToPath(
  new URL("../../../prompts/system/review-progress-deadline.system.md", import.meta.url),
));
const REVIEW_PROGRESS_STALLED_HINT = loadSystemPromptTemplateSync(fileURLToPath(
  new URL("../../../prompts/system/review-progress-stalled.system.md", import.meta.url),
));

/** Advisory only. A review may continue collecting evidence up to its existing deadline. */
export function reviewProgressHints(timeoutMs: number, startedAt: number) {
  let lastTurn = 0, lastEvidence = 0, stagnantTurns = 0;
  let warnedRepeated = false, warnedDeadline = false;
  return (turn: number, evidence: number | undefined, now: number) => {
    if (!turn || warnedDeadline) return;
    // Leave time for the summary tool, final response and delivery. Bound the influence of a slow first turn.
    const elapsed = now - startedAt;
    const reserve = Math.min(timeoutMs / 4, Math.max(5000, 3 * elapsed / turn));
    if (timeoutMs - elapsed <= reserve) {
      warnedDeadline = true;
      return REVIEW_PROGRESS_DEADLINE_HINT;
    }
    if (evidence === undefined || warnedRepeated || turn < lastTurn) return;
    if (evidence > lastEvidence) stagnantTurns = 0;
    else if (turn > lastTurn) stagnantTurns++;
    lastTurn = turn;
    lastEvidence = evidence;
    if (stagnantTurns < 3) return;
    warnedRepeated = true;
    return REVIEW_PROGRESS_STALLED_HINT;
  };
}

export async function runBuiltinAgentProcess(input: {
  readonly distinctReads?: () => number | undefined;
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
  readonly modelRequestJournal?: ReviewModelRequestJournal;
  readonly followUp?: boolean;
  readonly onRequestCost?: (cost: number) => void;
  readonly attachControls?: (control: BuiltinSessionControl) => () => void;
  readonly tools: readonly BuiltinHostTool[];
  readonly stage?: BuiltinStageInstructions;
}): Promise<{ result: SandboxSpawnResult; content: string; requestCount: number; checkpoint: BuiltinSessionCheckpoint; usage?: ChatCompletionUsage }> {
  const { sandbox, spawn, model, tools } = input;
  if (sandbox.kind === "k8s_pod" || sandbox.kind === "firecracker") {
    throw new TypeError(`Built-in agent requires a managed duplex worker channel for ${sandbox.kind}.`);
  }
  if (input.packages?.length && sandbox.kind !== "docker" && sandbox.kind !== "podman" && sandbox.kind !== "docker_socket") {
    throw new TypeError("Catalog packages require an isolated Docker or Podman worker.");
  }
  if (!(model.providerKind === "openai_compatible" || model.providerKind === "ollama" ||
    model.providerKind === "azure_openai" || model.providerKind === "anthropic" || model.providerKind === "google_ai_studio" ||
    model.providerKind === "vertex_ai" || model.providerKind === "bedrock" || model.providerKind === "copilot")) {
    throw new TypeError(`Built-in agent model transport does not yet support ${model.providerKind}.`);
  }
  if (!model.contextWindow || !model.maxOutputTokens) {
    throw new TypeError(`Built-in agent requires context_window and max_output_tokens for ${model.providerId}/${model.modelId}.`);
  }
  const responseByteLimit = Math.min(MAX_MODEL_RESPONSE_BYTES,
    Math.max(MIN_MODEL_RESPONSE_BYTES, model.maxOutputTokens * MODEL_RESPONSE_BYTES_PER_TOKEN));
  if (model.httpProxy && model.providerKind !== "bedrock") throw new TypeError("Built-in agent does not yet support an explicit model proxy.");
  const copilot = model.providerKind === "copilot" ? await resolveCopilotModel(model) : undefined;
  const abort = new AbortController();
  const timeoutMs = spawn.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const hint = input.distinctReads ? reviewProgressHints(timeoutMs, startedAt) : undefined;
  const signal = AbortSignal.any([abort.signal, deadline, ...(spawn.signal ? [spawn.signal] : [])]);
  const search = createBuiltinSearchBroker(input.webSearch, signal);
  const thinkingLevel = model.thinking?.enabled === false || model.thinkingLevel === "off" ? "off"
    : model.reasoningEffort ?? model.defaultReasoningEffort ?? model.thinkingLevel;
  const stdin = new PassThrough();
  const events: string[] = [];
  const handlers = new Map<string, BuiltinHostTool>(tools.map(tool => [tool.name, tool]));
  const start: BuiltinStartFrame = {
    type: "start", version: input.stage ? BUILTIN_STAGE_PROTOCOL_VERSION : BUILTIN_AGENT_PROTOCOL_VERSION, task: input.task,
    ...(input.stage ? { stage: input.stage } : {}),
    providerId: copilot ? "github-copilot" : model.providerId,
    modelId: model.providerKind === "vertex_ai" ? vertexModelId(model.modelId) : model.modelId,
    contextWindow: model.contextWindow,
    api: copilot?.api ?? (model.providerKind === "anthropic" ? "anthropic-messages"
      : model.providerKind === "google_ai_studio" || model.providerKind === "vertex_ai" ? "google-generative-ai"
      : model.providerKind === "bedrock" ? "bedrock-converse-stream" : "openai-completions"),
    ...(copilot ? { copilot: true } : {}),
    maxTokens: model.maxOutputTokens, reasoning: model.supportsReasoning === true,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    supportsVision: model.supportsVision ?? copilot?.input.includes("image") ?? false,
    compaction: { auto: input.compaction?.auto ?? true, prune: input.compaction?.prune ?? true,
      triggerTokens: builtinCompactionThreshold(model.contextWindow, input.compaction) },
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ...(search ? { search: { providers: search.providers } } : {}),
    ...(input.delegateEvidence && !input.checkpoint ? { delegateEvidence: true } : {}),
    ...(input.lens ? { lens: input.lens } : {}),
    ...(input.packages?.length ? { packages: input.packages } : {}),
    ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
    ...(input.attachControls ? { hostControls: true } : {}),
  };
  const send = (frame: BuiltinFrame): boolean => {
    if (stdin.destroyed || stdin.writableEnded || signal.aborted) return true;
    return stdin.write(encodeBuiltinFrame(frame));
  };
  let requestCount = 0;
  let failedRequest: { readonly fingerprint: string; readonly turn: number } | undefined;
  let lastRequest = 0;
  let content: string | undefined;
  let checkpoint: BuiltinSessionCheckpoint | undefined;
  let failure: Error | undefined;
  let workerExited = false;
  let modelFailure: LlmProviderError | LlmBudgetExceededError | undefined;
  let priorRequest = Promise.resolve();
  let compacting = false;
  let controlId = 0;
  const pendingControls = new Map<number, (disposition: BuiltinControlDisposition) => void>();
  const control: BuiltinSessionControl = async (action, text) => {
    if (!lastRequest || content !== undefined || failure || signal.aborted) return "closed";
    if (!isBuiltinControlText(text)) return "rejected";
    if (pendingControls.size >= 8) return "busy";
    const id = ++controlId;
    return new Promise(resolve => {
      const finish = (disposition: BuiltinControlDisposition) => {
        clearTimeout(timer);
        pendingControls.delete(id);
        resolve(disposition);
      };
      const timer = setTimeout(() => finish("unknown"), 5000);
      timer.unref();
      pendingControls.set(id, finish);
      send({ type: "session-control", id, action, text });
    });
  };
  const usage: Partial<Record<keyof ChatCompletionUsage, number>> = {};
  const interrupt = (fallback: NonNullable<ReviewModelRequestReceipt["interruptionReason"]>) => {
    if (spawn.signal?.aborted) return "host_cancel";
    if (deadline.aborted) return "deadline";
    if (workerExited || stdin.destroyed || stdin.writableEnded) return "worker_exit";
    return fallback;
  };
  const reader = createBuiltinFrameReader(frame => {
    if (frame.type === "session-control-reply") {
      const answer = frame.disposition;
      if (typeof frame.id === "number" && (answer === "queued" || answer === "handled" || answer === "rejected" || answer === "closed")) {
        pendingControls.get(frame.id)?.(answer);
      }
      return;
    }
    if (content !== undefined || failure) throw new Error("Built-in agent emitted a frame after termination.");
    if (frame.type === "event") {
      if (isPlainObject(frame.event)) {
        if (frame.event.type === "compaction_start") compacting = true;
        if (frame.event.type === "compaction_end") compacting = false;
      }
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
    const phase = frame.type === "model-request" && frame.subagent === true && start.delegateEvidence ? "subagent"
      : compacting ? "session_compaction" : input.followUp ? "follow_up" : "primary";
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
        const turn = requestCount;
        let result = await tool.call(frame.input);
        if (hint && isPlainObject(result) && typeof result.content === "string") {
          const reviewHint = hint(turn, input.distinctReads?.(), performance.now());
          if (reviewHint) result = { ...result, review_hint: reviewHint };
        }
        send({ type: "tool-reply", id, result });
        return;
      }
      if (typeof frame.body !== "string") throw new Error("Invalid built-in model request body.");
      await input.beforeRequest?.(model);
      signal.throwIfAborted();
      let commit: ((receipt: ReviewModelRequestReceipt) => Promise<void>) | undefined;
      const fingerprint = input.modelRequestJournal ? createHash("sha256").update(phase).update("\0").update(frame.body).digest("hex") : undefined;
      const retryOfTurn = fingerprint !== undefined && failedRequest?.fingerprint === fingerprint ? failedRequest.turn : undefined;
      let sentAt = 0;
      const stream: NonNullable<ReviewModelRequestReceipt["stream"]> = { elapsedMs: 0, remainingMs: 0, bytes: 0 };
      async function settle(receipt: ReviewModelRequestReceipt): Promise<void> {
        if (receipt.state === "interrupted") {
          const now = performance.now();
          stream.elapsedMs = Math.round(now - sentAt);
          stream.remainingMs = Math.max(0, Math.round(startedAt + timeoutMs - now));
          receipt = { ...receipt, stream };
        }
        try {
          await commit?.({ ...receipt, ...(retryOfTurn === undefined ? {} : { retryOfTurn }) });
          if (receipt.state !== "not_sent") {
            failedRequest = receipt.state !== "completed" && fingerprint !== undefined ? { fingerprint, turn: requestCount } : undefined;
          }
        } catch {
          failure = new Error("Could not commit the built-in model request receipt.");
          abort.abort(failure);
          throw failure;
        }
      }
      let dispatched = false;
      let response: Response;
      async function dispatch<T>(requestSignal: AbortSignal, operation: () => Promise<T>): Promise<T> {
        requestSignal.throwIfAborted();
        try {
          commit = await input.modelRequestJournal?.begin(requestCount + 1, phase, model);
        } catch (error) {
          failure = error instanceof ReviewBudgetExceeded ? error : new Error("Could not reserve the built-in model request receipt.");
          abort.abort(failure);
          throw failure;
        }
        requestSignal.throwIfAborted();
        sentAt = performance.now();
        const upstream = operation();
        dispatched = true;
        requestCount++;
        return upstream;
      }
      try {
        const sendHttp: typeof fetch = (endpoint, init) => dispatch(init?.signal ?? signal, () => fetch(endpoint, init));
        if (copilot) response = await forwardBuiltinCopilotRequest(model, copilot, frame.body, start.maxTokens, frame.copilot, signal, sendHttp);
        else if (model.providerKind === "bedrock") response = await forwardBuiltinBedrockRequest(model, frame.body, start.maxTokens, signal, dispatch);
        else response = await forwardBuiltinChatRequest(model, frame.body, signal, sendHttp);
      } catch (error) {
        if (commit) await settle(dispatched ? { state: "interrupted", interruptionReason: interrupt("upstream_connection") } : { state: "not_sent" });
        throw error;
      }
      stream.headersMs = Math.round(performance.now() - sentAt);
      if (!response.ok) {
        const retryAfter = response.headers.get("retry-after")?.trim();
        const delay = retryAfter && /^\d+$/u.test(retryAfter) ? Number(retryAfter)
          : retryAfter ? Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000)) : undefined;
        if (commit) await settle({ state: "rejected", status: response.status,
          ...(response.status === 429 && Number.isSafeInteger(delay) ? { retryAfterSeconds: delay! } : {}) });
        const responseBody = await readModelErrorBody(response.body);
        modelFailure = new LlmProviderError(`Built-in agent provider returned ${response.status}.`, {
          status: response.status,
          ...(responseBody !== undefined ? { responseBody } : {}),
          ...(retryAfter ? { retryAfter } : {}),
        });
        throw modelFailure;
      }
      if (!response.body) {
        if (commit) await settle({ state: "interrupted", status: response.status, interruptionReason: "missing_body" });
        throw new Error("Model response has no body.");
      }
      const accounting = createBuiltinModelUsageReader(model.providerKind);
      const contentType = response.headers.get("content-type") ?? "text/event-stream";
      send({ type: "model-head", id, status: response.status, contentType });
      let completed = false;
      let interruptionReason: ReviewModelRequestReceipt["interruptionReason"];
      try {
        await streamModelResponse(response.body, responseByteLimit, async chunk => {
          signal.throwIfAborted();
          if (chunk.length) {
            stream.lastByteMs = Math.round(performance.now() - sentAt);
            stream.firstByteMs ??= stream.lastByteMs;
            stream.bytes += chunk.length;
          }
          accounting.push(chunk);
          if (!send({ type: "model-data", id, data: Buffer.from(chunk).toString("base64") })) {
            await once(stdin, "drain", { signal });
          }
        });
        completed = true;
      } catch (error) {
        interruptionReason = error instanceof BuiltinModelResponseLimitError ? "response_limit" :
          interrupt(error instanceof BuiltinModelReadError ? "upstream_read" : "worker_transport");
        // The provider may have reported usage before an interrupted stream.
        if (!signal.aborted) {
          console.warn(JSON.stringify({ level: "warn", msg: "Built-in model response stream interrupted", phase,
            status: response.status, reason: interruptionReason,
            limitBytes: responseByteLimit }));
        }
      }
      const bill = accounting.finish();
      const pricing = extractModelPricing(model);
      const cost = bill ? estimateCost(bill, pricing) : undefined;
      if (commit) {
        const source = Object.keys(pricing).length === 0 ? "fallback"
          : pricing.costInputPerMTok === undefined || pricing.costOutputPerMTok === undefined ? "catalog_partial" : "catalog";
        await settle({ state: completed ? "completed" : "interrupted", status: response.status,
          ...(interruptionReason ? { interruptionReason } : {}),
          ...(contentType.toLowerCase().includes("text/event-stream") ? { terminalEvent: accounting.terminalObserved ? "observed" : "missing" } : {}),
          ...(bill && cost !== undefined ? { usage: bill, estimatedCostUsd: cost, pricing: source } : {}) });
      }
      if (!completed) {
        send({ type: "model-error", id });
        return;
      }
      if (bill) {
        for (const key of Object.keys(bill) as Array<keyof ChatCompletionUsage>) {
          const count = bill[key];
          if (count !== undefined && Number.isSafeInteger(count) && count >= 0) usage[key] = (usage[key] ?? 0) + count;
        }
        if (cost !== undefined && cost > 0) input.onRequestCost?.(cost);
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
  const detachControls = input.attachControls?.(control);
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
    workerExited = true;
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
    workerExited = true;
    abort.abort();
    detachControls?.();
    for (const finish of pendingControls.values()) finish("unknown");
    stdin.destroy();
    if (input.modelRequestJournal) await priorRequest;
  }
}
