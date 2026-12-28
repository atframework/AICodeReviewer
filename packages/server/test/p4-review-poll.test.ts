import { expect, it, vi } from "vitest";

import { digestStructured } from "@aicr/plugin-sdk";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createP4RevisionSource } from "@aicr/plugin-vcs-p4";
import { computeSourceEventKey, type SubmitReviewInput, type SubmitReviewResult } from "@aicr/review";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { pollActivations, pollKey, pollP4, pollWarning, recoveredP4Run, type P4PollState } from "../src/bootstrap/p4-polling.js";
import { workspacePolls } from "../src/bootstrap/workspace-usage.js";

function fixture(start?: number) {
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  const store = db.stateStore;
  const system = createTestCall();
  let time = Date.now();
  const changes = [20, 24, 25];
  const stream = "//depot/main";
  const binding = {
    depot_prefix: stream, user: "service", port: "127.0.0.1:1", stream_name: stream,
    polling: { interval_seconds: 60, ...(start !== undefined && { start_after: start }) },
  };
  const run = vi.fn(async (args: readonly string[]) => {
    expect(args).toContain("submitted");
    const path = args.at(-1)!;
    if (!args.includes("-r")) return Buffer.from(String(changes.at(-1) ?? ""));
    const from = Number(/@(\d+),#head/u.exec(path)?.[1]);
    expect(from).toBeGreaterThan(0);
    return Buffer.from(changes.filter((c) => c >= from).slice(0, 21).join("\n"));
  });
  const vcs = createP4RevisionSource({ repositories: { project: {
    streamName: stream, depotPrefix: stream, viewMappings: [],
  } }, runCommand: run });
  const submitReview = vi.fn(async ({ workspaceUid, intent }: SubmitReviewInput) => {
    const runId = "run-" + intent.targetId;
    const entry = { runId, createdAt: time, intent, workspaceUid, revisions: { kind: "p4", headRevision: intent.headRef } };
    await store.commit({ preconditions: [], mutations: [
      { op: "put", collection: "admission_source_event", key: computeSourceEventKey(workspaceUid, intent), expectedVersion: null, value: { runId } },
      { op: "put", collection: "review_run", key: runId, expectedVersion: null, value: entry },
    ] }, system);
    return { runId, deduplicated: false, run: entry } as SubmitReviewResult;
  });
  const record = vi.fn(async () => {});
  const request = { binding, workspace: "main", repo: "project", vcs, store, pipeline: { submitReview },
    active: () => true, now: () => time, record };
  return { db, store, system, changes, request, record, run, submitReview,
    state: async () => (await store.read<P4PollState>(pollKey("main", "project", binding), system))?.value,
    poll: async (advance = 60_000) => { time += advance; await pollP4(request, system); },
  };
}

it("keeps the missing-first-poll alert across unrelated reloads and gives new bindings their own grace period", async () => {
  const f = fixture();
  const config = (workspaces: Record<string, unknown>) => parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: {}, defaults: {}, workspaces,
  } }));
  const ws = { p4_repositories: { project: f.request.binding } };
  const at = f.request.now();
  try {
    const first = pollActivations(config({ main: ws }), at);
    const next = config({ main: ws, extra: ws });
    const active = pollActivations(next, at + 180_000, first);
    const reasons = async (times: ReadonlyMap<string, number>) =>
      (await workspacePolls(f.store, next, ["main", "extra"], at + 181_000, f.system, times)).map(row => row.poll.reason);
    expect(await reasons(active)).toEqual(["errors.p4_poll_stale", undefined]);
    const removed = pollActivations(config({ extra: ws }), at + 180_001, active);
    expect(await reasons(pollActivations(next, at + 180_002, removed))).toEqual([undefined, undefined]);
  } finally { await f.db.close(); }
});

it("establishes the initial P4 head, respects the interval and checkpoints non-contiguous submissions oldest first", async () => {
  const f = fixture();
  try {
    await f.poll();
    expect(await f.state()).toMatchObject({ cursor: 25, cycles: 1, reviewed: 0 });
    f.changes.push(30, 40, 50, 55, 60);
    await f.poll(1);
    expect(f.run).toHaveBeenCalledTimes(1);
    await f.poll();
    expect(await f.state()).toMatchObject({ cursor: 55, latest: 60, cycles: 2, reviewed: 4 });
    await f.poll();
    expect(f.submitReview.mock.calls.map(([input]) => input.intent.headRef)).toEqual(["@30", "@40", "@50", "@55", "@60"]);
    expect(await f.state()).toMatchObject({ cursor: 60, reviewed: 5 });
    const at = f.request.now();
    expect(pollWarning(await f.state(), 60, at + 181_000, at)).toBe("errors.p4_poll_stale");
    expect(pollWarning(undefined, 60, at + 181_000, at)).toBe("errors.p4_poll_stale");
    expect(pollWarning(undefined, 60, at + 1_000, at)).toBeUndefined();
    expect(pollWarning(undefined, 0, at + 181_000, at)).toBeUndefined();
    f.changes.pop();
    await f.poll();
    expect(await f.state()).toMatchObject({ reason: "errors.p4_poll_cursor_ahead", cursor: 60 });
  } finally { await f.db.close(); }
});

it("resumes after partial admission, and neither a lost poll checkpoint nor a late hook submits the same CL twice", async () => {
  const f = fixture(19);
  try {
    f.record.mockRejectedValueOnce(new Error("interrupted after admission"));
    await f.poll();
    expect(await f.state()).toMatchObject({ cursor: 19, reason: "errors.p4_poll_failed" });
    await f.poll();
    expect(f.submitReview).toHaveBeenCalledTimes(3);
    expect(f.record).toHaveBeenCalledTimes(4);
    expect(f.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ runId: "run-20", at: f.request.now() - 60_000 }));
    expect(await f.state()).toMatchObject({ cursor: 25, reviewed: 3, discovered: 3 });
    const intent = f.submitReview.mock.calls[0]![0].intent;
    expect(await recoveredP4Run(f.store, { ...intent, payloadDigest: "new-hook" }, f.system)).toBe("run-20");
    expect(await recoveredP4Run(f.store, { ...intent, repositoryId: "other" }, f.system)).toBeUndefined();
    const legacy = { ...intent, sourceEventId: "pre-upgrade" };
    await f.store.commit({ preconditions: [], mutations: [{ collection: "admission_source_event", op: "put",
      key: digestStructured([intent.workspaceId, intent.sourceInstanceId, legacy.sourceEventId]), value: { runId: "run-20" } }] }, f.system);
    expect(await recoveredP4Run(f.store, legacy, f.system)).toBe("run-20");
    expect(await recoveredP4Run(f.store, { ...legacy, repositoryId: "other" }, f.system)).toBeUndefined();
    f.changes.push(27, 28);
    f.submitReview.mockRejectedValueOnce(new Error("queue unavailable"));
    await f.poll();
    expect((await f.state())?.cursor).toBe(25);
    await f.poll();
    expect(await f.state()).toMatchObject({ cursor: 28, reviewed: 5 });
  } finally { await f.db.close(); }
});

it("protects the watermark against invalid CLI output, unbounded backfill and withdrawn authorization", async () => {
  const f = fixture(19);
  try {
    f.run.mockResolvedValueOnce(Buffer.from("25")).mockResolvedValueOnce(Buffer.from("25\n24"));
    await f.poll();
    expect(await f.state()).toMatchObject({ reason: "errors.vcs_p4_invalid_changes", cursor: 19 });
    f.changes.push(...Array.from({ length: 24 }, (_, i) => 26 + i));
    await f.poll();
    expect(await f.state()).toMatchObject({ reason: "errors.p4_poll_backlog_limit", cursor: 19 });
    expect(f.submitReview).not.toHaveBeenCalled();
    expect((await f.state())?.cycles).toBe(2);
    Object.assign(f.request.binding.polling, { catch_up_through: 24 });
    await f.poll();
    expect(await f.state()).toMatchObject({ cursor: 24, reviewed: 2 });
    expect(f.submitReview.mock.calls.map(([entry]) => entry.intent.targetId)).toEqual(["20", "24"]);
    f.request.active = () => false;
    await f.poll();
    expect(f.submitReview).toHaveBeenCalledTimes(2);
    expect((await f.state())?.cycles).toBe(3);
  } finally { await f.db.close(); }
});
