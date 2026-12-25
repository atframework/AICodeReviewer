import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { createPiAgentEngine } from "@aicr/plugin-engine-pi";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { AgentEvent, Checkpoint, Session, SessionSpec } from "@aicr/plugin-sdk/agent";
import { CONTEXT_SUMMARY_PURPOSE } from "@aicr/plugin-sdk/context";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { BuiltinTool, type ToolDescriptor, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { TimelineStore } from "../src/index.js";

it.each(["commit", "empty", "refuse", "overflow", "second_overflow", "takeover_before_overflow", "takeover_after_overflow", "input_during_overflow"] as const)("checks and persists the Pi compaction candidate before another request (%s)", async (mode) => {
  const call = createTestCall();
  const spec: SessionSpec = {
    runId: `compact-${mode}`, nodeId: "primary", role: "reviewer", generation: call.scope.generation,
    resourceSnapshotId: "pinned", resourceManifestDigest: "resource", modelBinding: "fixture",
    skillCatalogDigest: "skill", toolCatalogDigest: "tools", limits: { currency: "USD" },
  };
  const active = "Inspect the marked ranges in the pinned revision.";
  const takeover = mode === "takeover_before_overflow" || mode === "takeover_after_overflow";
  const hasInput = mode === "input_during_overflow";
  const recoversOverflow = mode === "overflow" || mode === "second_overflow" || takeover || hasInput;
  const correction = "Prioritize the first verified range.";
  let correctionPending = false;
  const events: AgentEvent[] = [];
  const requests: ModelRequest[] = [];
  const artifacts = new Map<string, string>();
  let toolCalls = 0;
  let normalCalls = 0;
  let approved: Checkpoint | undefined;
  let acceptedCompaction: Checkpoint | undefined;
  let requestsAtRefusal: number | undefined;
  let workerStopped = false;
  const denied = new Error("host refused to publish the compaction checkpoint");
  const crashed = new Error("worker stopped after persisting the checkpoint");
  const descriptor: ToolDescriptor = {
    name: "read_range", version: "1", description: "Read a range in the pinned fixture", inputSchema: { type: "object" },
    effects: "read", capabilities: [], maxResultBytes: 8_000, idempotent: true,
  };
  const provider: ToolProvider = {
    async list() { return { items: [descriptor], snapshot: "tools", truncated: false }; },
    async resolve() {
      return {
        async describe() { return descriptor; },
        async *invoke() {
          const summary = `RAW-RANGE-${++toolCalls} ${"fixture source line\n".repeat(recoversOverflow ? 275 : 220)}`;
          yield { kind: "result", toolCallId: `range-${toolCalls}`, summary, contentRef: "fixture" } as const;
        },
        async cancel() { throw new Error("No pending call expected"); },
      };
    },
    async dispose() {},
  };
  const newEngine = () => createPiAgentEngine({
    modelProvider: {
      async complete(request) {
        requests.push(request);
        if (request.purpose === CONTEXT_SUMMARY_PURPOSE) {
          expect(request.tools).toEqual([]);
          if (hasInput) correctionPending = true;
          return { requestId: `summary-${requests.length}`, content: mode === "empty" ? " " : "Both pinned ranges were read.", toolCalls: [], finishReason: "stop" };
        }
        normalCalls++;
        if (recoversOverflow && (normalCalls === 3 || ((mode === "second_overflow" || mode === "takeover_after_overflow") && normalCalls === 4))) {
          throw createSdkError(ErrorCode.ContextOverflow, "errors.test_context_overflow");
        }
        return normalCalls <= 2
          ? { requestId: `read-${normalCalls}`, content: "", toolCalls: [{ id: `range-${normalCalls}`, name: descriptor.name, args: {} }], finishReason: "tool_calls" }
          : { requestId: `answered-${normalCalls}`, content: "Review finished.", toolCalls: [], finishReason: "stop" };
      },
    },
    toolProvider: provider, systemPrompt: "Review only the pinned fixture.", contextWindow: 32_768,
    maxOutputTokens: 1_024, triggerTokens: recoversOverflow ? 4_600 : 800,
    checkpointStore: {
      async savePrivateArtifact(_run, digest, content) { artifacts.set(digest, content); },
      async readPrivateArtifact(_run, digest) { return artifacts.get(digest); },
    },
    ...(hasInput ? {
      async nextInput() {
        return correctionPending ? { operationId: "during-compaction", kind: "steer" as const, text: correction } : undefined;
      },
      async closeInput() { return !correctionPending; },
    } : {}),
    async recordBoundary(checkpoint) {
      const saved = JSON.parse(artifacts.get(checkpoint.digest)!) as { entries: { id: string; type: string }[] };
      const compacted = saved.entries.find(({ id }) => id === checkpoint.leaf)?.type === "compaction";
      if (compacted) {
        if (mode === "refuse") {
          requestsAtRefusal = requests.length;
          throw denied;
        }
        acceptedCompaction ??= checkpoint;
      }
      approved = checkpoint;
      if (checkpoint.consumedInputIds?.includes("during-compaction")) correctionPending = false;
      if (!workerStopped && ((mode === "takeover_before_overflow" && !compacted && checkpoint.confirmedCallIds.includes("read-2")) ||
          (mode === "takeover_after_overflow" && compacted))) {
        workerStopped = true;
        throw crashed;
      }
    },
  });
  const turnFor = (session: Session, prompt?: string) => ({ session, turn: {
    runId: spec.runId, nodeId: spec.nodeId, attemptId: session.attemptId, leaf: session.leaf, turn: prompt === active ? 1 : 2,
    inputRefs: prompt === undefined ? [] : [prompt], pendingToolIds: [], lastReceiptIds: [], remaining: { currency: "USD" }, snapshot: "pinned",
  } });
  const first = newEngine();
  const session = await first.open(spec, call);
  try {
    const run = (async () => { for await (const step of first.run(turnFor(session, active), call)) events.push(step); })();
    if (takeover) {
      await expect(run).rejects.toBe(crashed);
      expect(toolCalls).toBe(2);
      const second = newEngine();
      const resumed = await second.resume(approved!, call);
      const resumedEvents: AgentEvent[] = [];
      try {
        const continuation = (async () => { for await (const step of second.run(turnFor(resumed), call)) resumedEvents.push(step); })();
        if (mode === "takeover_after_overflow") {
          await expect(continuation).rejects.toMatchObject({ code: ErrorCode.ContextOverflow });
          expect(resumedEvents.map(({ type }) => type)).toContain("context.overflow_retry_exhausted");
          expect(resumedEvents.map(({ type }) => type)).not.toContain("context.compaction_started");
        } else {
          await continuation;
          expect(resumedEvents.map(({ type }) => type)).toContain("context.compaction_committed");
        }
        expect(normalCalls).toBe(4);
        expect(toolCalls).toBe(2);
      } finally {
        await second.close(resumed, call);
      }
      return;
    }
    if (mode === "refuse") await expect(run).rejects.toBe(denied);
    else if (mode === "second_overflow") await expect(run).rejects.toMatchObject({ code: ErrorCode.ContextOverflow });
    else await run;
    if (mode === "refuse") expect(requests.length).toBe(requestsAtRefusal);
    else {
      expect(normalCalls).toBe(recoversOverflow ? 4 : 3);
      expect(toolCalls).toBe(2);
    }
    expect(events.map(({ type }) => type)).toContain("context.compaction_started");
    expect(requests.some(({ purpose }) => purpose === CONTEXT_SUMMARY_PURPOSE)).toBe(true);
    if (mode === "empty" || mode === "refuse") {
      expect(acceptedCompaction).toBeUndefined();
      expect(approved?.confirmedCallIds.filter((id) => id.startsWith("read-"))).toEqual(Array.from({ length: toolCalls }, (_, i) => `read-${i + 1}`));
      expect(events.map(({ type }) => type)).not.toContain("context.compaction_committed");
      if (mode === "empty") expect(events.map(({ type }) => type)).toContain("context.compaction_rejected");
    } else {
      expect(acceptedCompaction).toBeDefined();
      const event = events.find(({ type }) => type === "context.compaction_committed");
      expect(event?.leaf).toBe(acceptedCompaction?.leaf);
      if (recoversOverflow) {
        expect(events.filter(({ type }) => type === "context.compaction_committed")).toHaveLength(1);
        expect(events.find(({ type }) => type === "context.compaction_started")?.payload).toMatchObject({ reason: "overflow" });
      }
      if (hasInput) {
        const firstRetry = requests.filter(({ purpose }) => purpose !== CONTEXT_SUMMARY_PURPOSE)[3];
        expect(firstRetry?.messages.filter(({ role, content }) => role === "user" && content.includes(correction))).toHaveLength(1);
        expect(approved?.consumedInputIds).toEqual(["during-compaction"]);
        return;
      }
      const second = newEngine();
      const resumed = await second.resume(acceptedCompaction!, call);
      try {
        for await (const _ of second.run(turnFor(resumed), call)) { /* Continue after the approved compaction. */ }
        expect(normalCalls).toBe(recoversOverflow ? 5 : 4);
        const next = requests.findLast(({ purpose }) => purpose !== CONTEXT_SUMMARY_PURPOSE);
        expect(JSON.stringify(next?.messages)).toContain(active);
        expect(JSON.stringify(next?.messages)).toContain("Both pinned ranges were read.");
        expect(JSON.stringify(next?.messages)).not.toContain("RAW-RANGE-1");
        expect(toolCalls).toBe(2);
      } finally {
        await second.close(resumed, call);
      }
    }
  } finally {
    await first.close(session, call);
  }
});

it("uses the real Pi tool loop and resumes a private checkpoint in a new engine", async () => {
  const tmp = resolve("build/tmp");
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, "p17-pi-"));
  const dbPath = join(dir, "review.sqlite");
  const a = createSqliteStorageBundle({ dbPath });
  const b = createSqliteStorageBundle({ dbPath });
  const blobConfig = { rootDir: join(dir, "content") };
  const fsA = createFilesystemBlobStore(blobConfig);
  const fsB = createFilesystemBlobStore(blobConfig);
  const stateA = new TimelineStore({ stateStore: a.stateStore, blobStore: fsA.blobStore });
  let now = Date.now();
  const stateB = new TimelineStore({
    stateStore: b.stateStore, blobStore: fsB.blobStore, now: () => now,
    onDestroyRunScope: (scope) => fsB.keyService.revokeAndDestroyScopeKey(scope),
  });
  const call = createTestCall({ scope: createTestScope() });
  const workspaceUid = (call.scope.workspaceUid ?? call.scope.workspaceId) as NonNullable<typeof call.scope.workspaceUid>;
  const spec: SessionSpec = {
    runId: "persisted-pi", nodeId: "primary", role: "reviewer", generation: call.scope.generation,
    resourceSnapshotId: "snap", resourceManifestDigest: "resource", modelBinding: "fixture",
    skillCatalogDigest: "skill", toolCatalogDigest: "tools", limits: { currency: "USD" },
  };
  const requests: ModelRequest[] = [];
  let toolExecutions = 0;
  const descriptor: ToolDescriptor = {
    name: "pinned_read", version: "1.0.0", description: "Read the fixture",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    effects: "read", capabilities: [], maxResultBytes: 100, idempotent: true,
  };
  const toolProvider: ToolProvider = {
    async list() { return { items: [descriptor], snapshot: "tools", truncated: false }; },
    async resolve() {
      return {
        async describe() { return descriptor; },
        async *invoke() {
          toolExecutions++;
          yield { kind: "result", toolCallId: "t-1", summary: "authenticated fixture", contentRef: "fixture", seq: 1 } as const;
        },
        async cancel() { throw new Error("No tool cancellation expected"); },
      };
    },
    async dispose() {},
  };
  const modelProvider = {
    async complete(request: ModelRequest) {
      requests.push(request);
      const turn = requests.length;
      if (turn === 1) return {
        requestId: "req-1", content: "", finishReason: "tool_calls" as const,
        toolCalls: [{ id: "t-1", name: "pinned_read", args: {} }],
      };
      return { requestId: `req-${turn}`, content: "Complete", finishReason: "stop" as const, toolCalls: [] };
    },
  };
  const createEngine = (checkpointStore: TimelineStore, recordBoundary?: (checkpoint: Checkpoint) => Promise<void>) => createPiAgentEngine({
    checkpointStore, modelProvider, toolProvider, systemPrompt: "Review the authorized fixture.", autoCompact: false,
    ...(recordBoundary ? { recordBoundary } : {}),
  });
  const turnFor = (session: Session, input?: string) => ({
    session,
    turn: {
      runId: spec.runId, nodeId: spec.nodeId, attemptId: session.attemptId, leaf: session.leaf, turn: input ? 1 : 2,
      inputRefs: input ? [input] : [], pendingToolIds: [], lastReceiptIds: [], remaining: { currency: "USD" }, snapshot: "snap",
    },
  });

  try {
    await stateA.initRun({ runId: spec.runId, workspaceUid }, call);
    const crash = new Error("simulated worker crash after tool settlement");
    let checkpoint: Checkpoint | undefined;
    const first = createEngine(stateA, async (saved) => {
      checkpoint = saved;
      throw crash;
    });
    const session = await first.open(spec, call);
    const events = [];
    await expect((async () => {
      for await (const event of first.run(turnFor(session, "Start review."), call)) events.push(event);
    })()).rejects.toBe(crash);
    expect(events.filter((event) => event.type === "tool.completed")).toHaveLength(1);
    expect(checkpoint?.confirmedCallIds).toEqual(["req-1"]);
    expect(requests).toHaveLength(1);
    await first.close(session, call);

    const meta = await b.stateStore.read<{ privateVersions: Record<string, string> }>({ collection: "timeline_run_meta", key: spec.runId }, call);
    const privateVersion = meta!.value.privateVersions[checkpoint!.digest]!;
    await expect(stateB.readContent({ runId: spec.runId, workspaceUid, actor: "viewer", bodyRef: privateVersion }, call)).rejects.toMatchObject({ code: ErrorCode.NotFound });

    const second = createEngine(stateB);
    const resumed = await second.resume(checkpoint!, call);
    for await (const _ of second.run(turnFor(resumed), call)) { /* Drain the session. */ }
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages).toContainEqual({ role: "tool", content: "authenticated fixture", toolCallId: "t-1" });
    expect(requests[1]?.messages.filter(({ role }) => role === "user")).toHaveLength(1);
    expect(toolExecutions).toBe(1);
    await second.close(resumed, call);

    await stateB.markAnalysisFinished(spec.runId, call);
    now += 7 * 86_400_000;
    await expect(second.resume(checkpoint!, call)).rejects.toMatchObject({ code: ErrorCode.Expired });
    await stateB.purgeExpired(call);
    expect(await fsB.blobStore.head(privateVersion, call)).toBeNull();
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stops model sends after cancellation without interrupting another Pi session", async () => {
  const cancel = new AbortController();
  const aborted = createTestCall({ signal: cancel.signal });
  const other = createTestCall();
  const requests: string[] = [];
  const descriptor: ToolDescriptor = {
    name: "cancel_fixture", version: "1.0.0", description: "Trigger the controlled cancellation",
    inputSchema: { type: "object", properties: {} },
    effects: "read", capabilities: [], maxResultBytes: 50, idempotent: true,
  };
  const engine = createPiAgentEngine({
    autoCompact: false,
    modelProvider: {
      async complete(request) {
        const target = request.messages.find(({ role }) => role === "user")?.content ?? "";
        requests.push(target);
        return target === "cancel"
          ? { requestId: "cancel", content: "", finishReason: "tool_calls", toolCalls: [{ id: "cancel-tool", name: descriptor.name, args: {} }] }
          : { requestId: "other", content: "ok", finishReason: "stop", toolCalls: [] };
      },
    },
    toolProvider: {
      async list() { return { items: [descriptor], snapshot: "catalog", truncated: false }; },
      async resolve() {
        return {
          async describe() { return descriptor; },
          async *invoke() {
            cancel.abort(new Error("cancelled by test"));
            yield { kind: "result", toolCallId: "cancel-tool", summary: "cancelled", contentRef: "cancelled", seq: 1 } as const;
          },
          async cancel() { throw new Error("No pending tool is left"); },
        };
      },
      async dispose() {},
    },
  });
  async function run(runId: string, call: ReturnType<typeof createTestCall>) {
    const session = await engine.open({
      runId, nodeId: "primary", role: "reviewer", generation: call.scope.generation,
      resourceSnapshotId: "snap", resourceManifestDigest: "resource", modelBinding: "fixture",
      skillCatalogDigest: "skill", toolCatalogDigest: "catalog", limits: { currency: "USD" },
    }, call);
    try {
      for await (const _ of engine.run({
        session,
        turn: {
          runId, nodeId: "primary", attemptId: session.attemptId, leaf: session.leaf, turn: 1,
          inputRefs: [runId], pendingToolIds: [], lastReceiptIds: [], remaining: { currency: "USD" }, snapshot: "snap",
        },
      }, call)) { /* Drain the session. */ }
    } finally {
      await engine.close(session, call);
    }
  }
  const [stopped, finished] = await Promise.allSettled([run("cancel", aborted), run("continue", other)]);
  expect(stopped.status).toBe("rejected");
  expect(finished.status).toBe("fulfilled");
  expect(requests.sort()).toEqual(["cancel", "continue"]);
});

it("bounds tool batches before dispatch and preserves oversized results as paired errors", async () => {
  const call = createTestCall();
  const descriptor: ToolDescriptor = {
    name: "read_page", version: "1", description: "Read a fixture page", inputSchema: { type: "object" },
    effects: "read", capabilities: [], maxResultBytes: 256, idempotent: true,
  };
  const ranged: ToolDescriptor = { ...descriptor, name: BuiltinTool.FetchMoreContext, maxResultBytes: 512 };
  let largeSchema = false;
  let toolCalls = 0;
  const raw = JSON.stringify({ records: ["数据".repeat(200)] });
  const provider: ToolProvider = {
    async list() {
      const active = largeSchema ? { ...descriptor, inputSchema: { type: "object", title: "x".repeat(24_000) } } : descriptor;
      return { items: [active, ranged], snapshot: "bounded", truncated: false };
    },
    async resolve({ toolId }) {
      return {
        async describe() { return toolId === ranged.name ? ranged : descriptor; },
        async *invoke() {
          toolCalls++;
          const summary = toolId === ranged.name
            ? JSON.stringify({ path: "src/a.ts", revision: "fixture", startLine: 20, endLine: 99, content: "source line 数据\n".repeat(80) })
            : raw;
          yield { kind: "result", toolCallId: "page", summary, contentRef: "fixture" } as const;
        },
        async cancel() { throw new Error("No pending call"); },
      };
    },
    async dispose() {},
  };
  const requests: ModelRequest[] = [];
  const engine = createPiAgentEngine({
    systemPrompt: "Fixture system instructions.",
    autoCompact: false, contextWindow: 8_192, maxOutputTokens: 512,
    toolProvider: provider,
    modelProvider: {
      async complete(request) {
        requests.push(request);
        const input = request.messages.find(({ role }) => role === "user")!.content;
        if (request.messages.at(-1)?.role === "tool") {
          return { requestId: "answered", content: "Finished", toolCalls: [], finishReason: "stop" };
        }
        const tool = { id: "page", name: input === "ranged" ? ranged.name : descriptor.name, args: {} };
        return { requestId: "read", content: "", toolCalls: input === "duplicate" ? [tool, tool] : [tool], finishReason: "tool_calls" };
      },
    },
  });
  async function run(input: string) {
    const session = await engine.open({
      runId: "bounded", nodeId: "primary", role: "reviewer", generation: call.scope.generation,
      resourceSnapshotId: "snap", resourceManifestDigest: "resource", modelBinding: "fixture",
      skillCatalogDigest: "catalog", toolCatalogDigest: "bounded", limits: { currency: "USD" },
    }, call);
    try {
      for await (const _ of engine.run({
        session,
        turn: { runId: "bounded", nodeId: "primary", attemptId: session.attemptId, leaf: session.leaf, turn: 1,
          inputRefs: [input], pendingToolIds: [], lastReceiptIds: [], remaining: { currency: "USD" }, snapshot: "snap" },
      }, call)) { /* Drain the session. */ }
    } finally {
      await engine.close(session, call);
    }
  }
  await expect(run("X".repeat(27_000))).rejects.toMatchObject({ code: ErrorCode.ContextOverflow });
  expect(requests).toHaveLength(0);
  largeSchema = true;
  await expect(run("small user message")).rejects.toMatchObject({ code: ErrorCode.ContextOverflow });
  expect(requests).toHaveLength(0);
  largeSchema = false;
  await expect(run("duplicate")).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
  expect(toolCalls).toBe(0);
  await run("read");
  expect(toolCalls).toBe(1);
  const visible = requests.at(-1)?.messages;
  expect(visible?.find(({ role }) => role === "system")?.content).toContain("Fixture system instructions.");
  expect(visible?.at(-1)).toMatchObject({ role: "tool", toolCallId: "page", content: expect.stringContaining("tool_result_too_large") });
  expect(visible?.at(-1)?.content).not.toContain("数据");
  await run("ranged");
  const preview = requests.at(-1)?.messages.at(-1)?.content ?? "";
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(ranged.maxResultBytes);
  const parsed = JSON.parse(preview) as { startLine: number; endLine: number; nextLine: number; content: string };
  expect(parsed).toMatchObject({ path: "src/a.ts", revision: "fixture", startLine: 20, truncated: true });
  expect(parsed.nextLine).toBe(parsed.endLine + 1);
  expect(parsed.endLine - parsed.startLine + 1).toBe(parsed.content.trimEnd().split("\n").length);
  expect(parsed.content).toContain("source line 数据\n");
});

it("emits prefix cache observations with stablePrefixSegments cacheHint and first-diff diagnostics across turns (T08/P17)", async () => {
  const call = createTestCall();
  const observedEvents: { readonly type: string; readonly payload?: unknown }[] = [];
  const seenHints: ({ readonly stablePrefixSegments?: number } | undefined)[] = [];
  const descriptor: ToolDescriptor = {
    name: "probe_prefix", version: "1.0.0", description: "Probe tool", inputSchema: { type: "object" },
    effects: "read", capabilities: [], maxResultBytes: 512, idempotent: true,
  };
  let turn = 0;
  const engine = createPiAgentEngine({
    systemPrompt: "Stable system prefix.",
    autoCompact: false,
    recordEvent: async (ev) => { observedEvents.push({ type: ev.type, payload: ev.payload }); },
    toolProvider: {
      async list() { return { items: [descriptor], snapshot: "p", truncated: false }; },
      async resolve() {
        return {
          async describe() { return descriptor; },
          async *invoke() { yield { kind: "result", toolCallId: "tc-1", summary: "probe ok", contentRef: "r1" } as const; },
          async cancel() { throw new Error("unused"); },
        };
      },
      async dispose() {},
    },
    modelProvider: {
      async complete(request) {
        turn++;
        seenHints.push(request.cacheHint);
        if (turn === 1) {
          return {
            requestId: "req-prefix-1", content: "", finishReason: "tool_calls",
            toolCalls: [{ id: "tc-1", name: "probe_prefix", args: {} }],
            usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cacheReadTokens: 0, cacheWriteTokens: 800 },
          };
        }
        return {
          requestId: "req-prefix-2", content: "All checked.", finishReason: "stop", toolCalls: [],
          usage: { inputTokens: 1200, outputTokens: 40, totalTokens: 1240, cacheReadTokens: 800 },
        };
      },
    },
  });
  const session = await engine.open({
    runId: "prefix-run", nodeId: "primary", role: "reviewer", generation: call.scope.generation,
    resourceSnapshotId: "snap", resourceManifestDigest: "res", modelBinding: "fixture",
    skillCatalogDigest: "skill", toolCatalogDigest: "cat", limits: { currency: "USD" },
  }, call);
  try {
    for await (const _ of engine.run({
      session,
      turn: {
        runId: "prefix-run", nodeId: "primary", attemptId: session.attemptId, leaf: session.leaf, turn: 1,
        inputRefs: ["Inspect auth module"], pendingToolIds: [], lastReceiptIds: [], remaining: { currency: "USD" }, snapshot: "snap",
      },
    }, call)) { /* drain */ }
  } finally {
    await engine.close(session, call);
  }
  expect(seenHints).toEqual([{ stablePrefixSegments: 3 }, { stablePrefixSegments: 3 }]);
  const prefixEvents = observedEvents.filter((e) => e.type === "context.prefix_observed").map((e) => e.payload as Record<string, unknown>);
  expect(prefixEvents).toHaveLength(2);
  expect(prefixEvents[0]).toMatchObject({ requestId: "req-prefix-1", reasonCode: "initial", validForRatio: true, cacheReadTokens: 0 });
  expect(prefixEvents[1]).toMatchObject({
    requestId: "req-prefix-2",
    firstDiffSegmentId: "history",
    reasonCode: "dynamic_suffix_changed",
    validForRatio: true,
    cacheReadTokens: 800,
  });
});
