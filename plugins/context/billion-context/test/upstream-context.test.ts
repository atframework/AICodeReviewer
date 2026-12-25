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
    messageKey: "errors.billion_context_worker_failed",
  });
}, 25_000);
