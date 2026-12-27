import { SessionManager, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { BillionContextTool, createBillionContextRecallTools } from "../src/recall.js";
import { prepareBillionContextCandidate, supportsBillionContextIsolation } from "../src/upstream.js";

it.skipIf(!supportsBillionContextIsolation())("validates an exact ACP cut in a separate read-only process", async () => {
  const manager = SessionManager.inMemory();
  const timestamp = Date.now();
  const user = (content: string) => manager.appendMessage({ role: "user", content, timestamp });
  const assistant = () => manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "Completed a read of the pinned fixture near the old checkpoint. ".repeat(270) }],
    api: "openai-completions", provider: "fixture", model: "fixture", stopReason: "stop", timestamp,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const old = [user("Summarize the previous code review evidence."), assistant(), user("Read the next evidence range."), assistant()];
  for (let index = 0; index < 3; index++) {
    user(`Keep recent check ${index + 1} intact.`);
    assistant();
  }
  const current = user("Keep this active request intact.");
  const input = {
    messages: manager.getBranch().filter((entry): entry is SessionMessageEntry => entry.type === "message"),
    cutIds: old, summary: "Relevant source evidence in the completed range was reviewed in the pinned fixture.",
    contextWindow: 128_000,
  };
  const signal = AbortSignal.timeout(20_000);
  const sidecar = await prepareBillionContextCandidate(input, signal);
  expect(sidecar).toMatchObject({ schemaVersion: 1, producer: "billion-context-pi@0.1.83", blocks: [{
    directMessageIds: old, summary: input.summary, active: true,
  }] });
  expect(sidecar.blocks[0]!.effectiveMessageIds).not.toContain(current);
  // A completed summary can exceed ACP's 20,000-character default even
  // when the source range is longer and the model has ample room.
  const summary = "Verified evidence. ".repeat(1_060) + "Final citation retained.";
  const long = await prepareBillionContextCandidate({ ...input, summary }, signal);
  expect(long.blocks[0]).toMatchObject({ summary, directMessageIds: old, effectiveMessageIds: old });
  const firstKept = manager.getBranch()[old.length]!.id;
  const leaf = manager.appendCompaction(input.summary, firstKept, 10_000, { billionContext: sidecar }, true);
  let revoked = false;
  const authorize = async () => {
    if (revoked) throw createSdkError(ErrorCode.Denied, "errors.fixture_scope_revoked");
  };
  const provider = createBillionContextRecallTools(() => manager.getBranch(), authorize);
  const call = createTestCall({ signal });
  const invoke = async (toolId: string, args: object) => {
    const tool = await provider.resolve({ toolId, version: "1" }, call);
    for await (const event of tool.invoke(args, call)) {
      if (event.kind === "result") return JSON.parse(event.summary) as { blockId?: string; text?: string; nextOffset?: number };
    }
  };
  const blockId = `${leaf}/${sidecar.blocks[0]!.blockId}`;
  expect(await invoke(BillionContextTool.Search, { query: "pinned fixture evidence" })).toMatchObject([{ blockId, summary: input.summary }]);
  const restored = await invoke(BillionContextTool.Decompress, { blockId });
  expect(restored).toMatchObject({ blockId, nextOffset: expect.any(Number), text: expect.stringContaining("Completed a read of the pinned fixture") });
  expect(restored?.text).not.toContain("Keep this active request intact.");
  manager.branch(firstKept);
  await expect(invoke(BillionContextTool.Decompress, { blockId })).rejects.toMatchObject({ code: ErrorCode.NotFound });
  manager.branch(leaf);
  manager.appendContextEdit(old[1]!, null);
  expect(await invoke(BillionContextTool.Search, { query: "pinned fixture evidence" })).toEqual([]);
  await expect(invoke(BillionContextTool.Decompress, { blockId })).rejects.toMatchObject({ code: ErrorCode.NotFound });
  manager.branch(leaf);
  revoked = true;
  await expect(invoke(BillionContextTool.Decompress, { blockId })).rejects.toMatchObject({ code: ErrorCode.Denied });
  await expect(prepareBillionContextCandidate({ ...input, cutIds: [old[0]!, "absent"] }, signal)).rejects.toMatchObject({
    messageKey: "errors.billion_context_invalid_cut",
  });
}, 25_000);

it.skipIf(!supportsBillionContextIsolation()).each([1, 2])("validates batches of %i, then recalls and revokes whole Pi entries", async (count) => {
  const manager = SessionManager.inMemory();
  const timestamp = Date.now();
  const user = (content: string) => manager.appendMessage({ role: "user", content, timestamp });
  const request = user("Read both files.");
  const calls = ["one#part", "two"].map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { id } }));
  const cutIds = [request];
  for (let i = 0; i < calls.length; i += count) {
    const batch = calls.slice(i, i + count);
    cutIds.push(manager.appendMessage({
      role: "assistant", content: batch, api: "openai-completions", provider: "fixture", model: "fixture",
      stopReason: "toolUse", timestamp, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }));
    for (const { id, name } of batch) cutIds.push(manager.appendMessage({
      role: "toolResult", toolCallId: id, toolName: name, isError: false, timestamp,
      content: [{ type: "text", text: `Pinned evidence from ${id}. `.repeat(600) }],
    }));
  }
  const firstKept = user("Retain new instructions.");
  for (let i = 0; i < 6; i++) user(`Protected tail ${i}. `.repeat(500));
  const messages = manager.getBranch().filter((entry): entry is SessionMessageEntry => entry.type === "message");
  const input = { messages, cutIds, contextWindow: 128_000, summary: "Both files were read together and the pinned evidence was checked." };
  const signal = AbortSignal.timeout(20_000);
  const sidecar = await prepareBillionContextCandidate(input, signal);
  expect(sidecar.blocks[0]).toMatchObject({ directMessageIds: cutIds, effectiveMessageIds: cutIds });
  // A later cut can begin with the retained assistant batch itself.
  const next = await prepareBillionContextCandidate({ ...input, messages: messages.slice(1), cutIds: cutIds.slice(1) }, signal);
  expect(next.blocks[0]).toMatchObject({ directMessageIds: cutIds.slice(1), effectiveMessageIds: cutIds.slice(1) });
  await expect(prepareBillionContextCandidate({ ...input, cutIds: cutIds.slice(0, -1) }, signal))
    .rejects.toMatchObject({ messageKey: "errors.billion_context_invalid_cut" });
  await expect(prepareBillionContextCandidate({ ...input, summary: "tiny" }, signal))
    .rejects.toMatchObject({ messageKey: "errors.billion_context_summary_length" });
  const leaf = manager.appendCompaction(input.summary, firstKept, 10_000, { billionContext: sidecar }, true);
  const call = createTestCall({ signal });
  const provider = createBillionContextRecallTools(() => manager.getBranch(), async () => {});
  const tool = await provider.resolve({ toolId: BillionContextTool.Decompress, version: "1" }, call);
  const read = () => Array.fromAsync(tool.invoke({ blockId: `${leaf}/${sidecar.blocks[0]!.blockId}` }, call));
  expect(JSON.stringify(await read())).toContain("Pinned evidence from one#part.");
  manager.appendContextEdit(cutIds[1]!, null);
  await expect(read()).rejects.toMatchObject({ code: ErrorCode.NotFound });
}, 25_000);
