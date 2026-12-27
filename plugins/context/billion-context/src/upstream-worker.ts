import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRuntime } from "billion-context-pi";
import { SIDECAR_SCHEMA_VERSION, sidecarProducer, type BcpBlockV1 } from "billion-context-pi/contract";

import type { BillionContextCandidate, BillionContextWorkerInput } from "./upstream.js";

if (!process.permission || process.permission.has("net") || process.permission.has("child") || process.permission.has("fs.write", process.cwd())) {
  throw new Error("The context worker requires a read-only process without network or subprocess access.");
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BillionContextWorkerInput;
if (input.operation === "search") {
  const runtime = createRuntime({ autoUpdate: false, delegate: false, debug: false });
  const found: BcpBlockV1[] = runtime.core.search(input.query, { blocks: input.blocks });
  process.stdout.write(JSON.stringify(found.slice(0, 8).map(({ blockId }) => Number(blockId.slice(1)) - 1)));
} else {
  await compact(input);
}

async function compact(input: BillionContextCandidate): Promise<void> {
  const cwd = process.cwd();
  const header = SessionManager.inMemory(cwd).getHeader()!;
  const manager = SessionManager.inMemory(cwd, undefined, [
    header, ...input.messages.map((entry, index) => ({ ...entry, parentId: input.messages[index - 1]?.id ?? null })),
  ]);
  // The host separately preserves the real active request. This private boundary
  // lets ACP evaluate an older tool batch within a single long user turn.
  manager.appendMessage({ role: "user", content: "Protected context boundary.", timestamp: Date.now() });
  // The kernel gets a read-only session view. Interactive and model-execution
  // callbacks from the full Pi extension context are deliberately unavailable.
  const context = {
    sessionManager: manager, cwd, hasUI: false, getSystemPrompt: () => "", getContextUsage: () => undefined,
    model: { id: "aicr", provider: "aicr", api: "openai-completions", input: ["text"],
      contextWindow: input.contextWindow, maxTokens: input.contextWindow, baseUrl: "http://127.0.0.1" },
  } as unknown as ExtensionContext;
  const runtime = createRuntime({ autoUpdate: false, delegate: false, debug: false, modelContextLimit: input.contextWindow });
  const session = await runtime.stateFor(context);
  const config = runtime.configFor(context);
  const turn = runtime.core.processTurn({ state: session.state, messages: session.coreMessages, config });
  const startId = input.cutIds[0];
  const endId = input.cutIds.at(-1);
  const existing = Object.entries(turn.state.messageRefs.byRef) as [string, string][];
  const startRef = existing.find(([, id]) => id === startId)?.[0];
  const endRef = existing.find(([, id]) => id === endId)?.[0];
  if (!startRef || !endRef) {
    process.stdout.write(JSON.stringify("range_rejected"));
    return;
  }
  // ACP's default character limit can reject a complete, budgeted reply.
  // Allow this exact summary. Pi still checks the rebuilt window and savings.
  const applied = runtime.core.applyCompression({
    ranges: [{ startRef, endRef, summary: input.summary, summaryMaxChars: input.summary.length }],
    state: turn.state, messages: turn.messages, config,
  });
  if (applied.result.blocksCreated !== 1) {
    // Do not forward arbitrary kernel diagnostics across the isolation boundary.
    const length = input.summary.trim().length;
    process.stdout.write(JSON.stringify(!length || length < config.compress.minSummaryLength
      ? "summary_length" : "range_rejected"));
    return;
  }
  const blocks: BcpBlockV1[] = applied.state.blocks;
  process.stdout.write(JSON.stringify({ schemaVersion: SIDECAR_SCHEMA_VERSION, producer: sidecarProducer(), blocks }));
}
