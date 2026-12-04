import { decodeBedrockFrame, encodeBedrockFrame, type ConverseStreamOutput } from "@aicr/llm";
import { createAssistantMessageEventStream, parseStreamingJson, type Api, type AssistantMessage,
  type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { streamSimple as captureBedrockWire } from "@earendil-works/pi-ai/api/bedrock-converse-stream";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function makeWireRequest(model: Model<"bedrock-converse-stream">, context: TranscriptContext, options?: SimpleStreamOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const preview = captureBedrockWire(model, context, { ...options, onPayload: async (payload, current) => {
      resolve(await options?.onPayload?.(payload, current) ?? payload);
      // Pi builds the official request, then the isolated worker hands it to the host broker.
      throw new Error("Bedrock request transferred to the host broker.");
    } });
    void preview.result().then(() => reject(new Error("Pi did not produce a Bedrock request.")), reject);
  });
}

async function* responseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ConverseStreamOutput> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.startsWith("data: ")) yield decodeBedrockFrame(line.slice(6)) as ConverseStreamOutput;
        newline = pending.indexOf("\n");
      }
    }
    if (pending.length || decoder.decode().length) throw new Error("Truncated Bedrock event frame.");
  } finally {
    reader.releaseLock();
  }
}

export function streamBuiltinBedrock(path: string, selected: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", api: "bedrock-converse-stream", provider: selected.provider,
    model: selected.id, content: [], stopReason: "pending", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...zeroCost } } };
  const indices = new Map<number, number>();
  const args = new Map<number, string>();
  const opaque = new Map<number, Uint8Array[]>();
  function append(index: number, block: AssistantMessage["content"][number]) {
    const contentIndex = message.content.push(block) - 1;
    indices.set(index, contentIndex);
    const type = block.type === "toolCall" ? "toolcall_start" : block.type === "thinking" ? "thinking_start" : "text_start";
    stream.push({ type, contentIndex, partial: message });
    return contentIndex;
  }

  async function run(): Promise<void> {
    if (selected.api !== "bedrock-converse-stream") throw new Error("Invalid Bedrock model registration.");
    const body = await makeWireRequest(selected as Model<"bedrock-converse-stream">, context, options);
    const response = await fetch(path, { method: "POST", body: encodeBedrockFrame(body),
      ...(options?.signal ? { signal: options.signal } : {}) });
    if (!response.ok || !response.body) throw new Error("Bedrock transport did not return a stream.");
    stream.push({ type: "start", partial: message });
    for await (const event of responseEvents(response.body)) {
      if (event.contentBlockStart?.start?.toolUse && event.contentBlockStart.contentBlockIndex !== undefined) {
        const tool = event.contentBlockStart.start.toolUse;
        if (!tool.toolUseId || !tool.name) throw new Error("Incomplete Bedrock tool start.");
        append(event.contentBlockStart.contentBlockIndex, { type: "toolCall", id: tool.toolUseId, name: tool.name, arguments: {} });
      }
      if (event.contentBlockDelta?.delta && event.contentBlockDelta.contentBlockIndex !== undefined) {
        const { contentBlockIndex: index, delta } = event.contentBlockDelta;
        if (delta.text !== undefined) {
          const contentIndex = indices.get(index) ?? append(index, { type: "text", text: "" });
          const block = message.content[contentIndex];
          if (block?.type !== "text") throw new Error("Invalid Bedrock text block.");
          block.text += delta.text;
          stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: message });
        } else if (delta.reasoningContent) {
          const contentIndex = indices.get(index) ?? append(index, { type: "thinking", thinking: "" });
          const block = message.content[contentIndex];
          if (block?.type !== "thinking") throw new Error("Invalid Bedrock reasoning block.");
          const { text, signature, redactedContent } = delta.reasoningContent;
          if (signature) block.thinkingSignature = (block.thinkingSignature ?? "") + signature;
          if (redactedContent) {
            const chunks = opaque.get(index) ?? [];
            chunks.push(redactedContent);
            opaque.set(index, chunks);
          }
          if (text) {
            block.thinking += text;
            stream.push({ type: "thinking_delta", contentIndex, delta: text, partial: message });
          }
        } else if (delta.toolUse?.input !== undefined) {
          const contentIndex = indices.get(index);
          const block = contentIndex === undefined ? undefined : message.content[contentIndex];
          if (contentIndex === undefined || block?.type !== "toolCall") throw new Error("Invalid Bedrock tool delta.");
          const json = (args.get(index) ?? "") + delta.toolUse.input;
          args.set(index, json);
          block.arguments = parseStreamingJson(json);
          stream.push({ type: "toolcall_delta", contentIndex, delta: delta.toolUse.input, partial: message });
        }
      }
      if (event.contentBlockStop?.contentBlockIndex !== undefined) {
        const index = event.contentBlockStop.contentBlockIndex;
        const contentIndex = indices.get(index);
        if (contentIndex === undefined) continue;
        const block = message.content[contentIndex];
        if (block?.type === "text") stream.push({ type: "text_end", contentIndex, content: block.text, partial: message });
        if (block?.type === "thinking") {
          const chunks = opaque.get(index);
          if (chunks) {
            block.thinking = "";
            block.redacted = true;
            block.thinkingSignature = Buffer.concat(chunks).toString("base64");
          }
          stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: message });
        }
        if (block?.type === "toolCall") {
          block.arguments = parseStreamingJson(args.get(index) ?? "{}");
          stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
        }
      }
      if (event.messageStop?.stopReason) {
        const reason = event.messageStop.stopReason;
        if (reason === "guardrail_intervened" || reason === "content_filtered") throw new Error("Bedrock stopped the response on content policy.");
        message.rawStopReason = reason;
        message.stopReason = reason === "tool_use" ? "toolUse" : reason === "max_tokens" || reason === "model_context_window_exceeded" ? "length" : "stop";
      }
      if (event.metadata?.usage) {
        const usage = event.metadata.usage;
        message.usage.input = usage.inputTokens ?? 0;
        message.usage.output = usage.outputTokens ?? 0;
        message.usage.cacheRead = usage.cacheReadInputTokens ?? 0;
        message.usage.cacheWrite = usage.cacheWriteInputTokens ?? 0;
        message.usage.totalTokens = Math.max(usage.totalTokens ?? 0,
          message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite);
      }
    }
    const reason = message.stopReason;
    if (reason !== "stop" && reason !== "toolUse" && reason !== "length") throw new Error("Bedrock stream ended without a terminal message.");
    stream.push({ type: "done", reason, message });
    stream.end(message);
  }
  void run().catch(error => {
    message.stopReason = options?.signal?.aborted ? "aborted" : "error";
    message.errorMessage = error instanceof Error ? error.message : "Bedrock stream failed.";
    stream.push({ type: "error", reason: message.stopReason, error: message });
    stream.end(message);
  });
  return stream;
}
