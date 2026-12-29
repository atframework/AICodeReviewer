import { createTestCall } from "@aicr/plugin-sdk/testing";
import { expect, it, vi } from "vitest";

import { createPinnedCodeSearchTool } from "../src/index.js";

it("stops a pending source page after the last P4 search cancels", async () => {
  const stopped = vi.fn();
  const tool = createPinnedCodeSearchTool({
    revisions: { kind: "p4", repositoryId: "project", headRevision: "@12", viewDigest: "view" },
    source: {
      listTree: (_, call) => new Promise((_, reject) => {
        call.signal.addEventListener("abort", () => { stopped(); reject(call.signal.reason); }, { once: true });
      }),
      readMany: async () => [],
    },
    readBody: () => undefined,
  });
  const call = createTestCall();
  const a = new AbortController();
  const b = new AbortController();
  const start = (signal: AbortSignal) => tool.invoke({ query: "value" }, { ...call, signal })[Symbol.asyncIterator]().next();
  const first = start(a.signal);
  const second = start(b.signal);
  a.abort();
  await expect(first).rejects.toThrow();
  expect(stopped).not.toHaveBeenCalled();
  b.abort();
  await expect(second).rejects.toThrow();
  expect(stopped).toHaveBeenCalledOnce();
});

it.each([["p4", "@12"], ["git", "a".repeat(40)]] as const)(
  "shares only pending immutable %s pages within a permission scope and scans each query independently", async (kind, headRevision) => {
  const body = Buffer.from("red\nblue\nred");
  let reads = 0;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const listed = vi.fn();
  const tool = createPinnedCodeSearchTool({
    revisions: { kind, repositoryId: "project", headRevision, viewDigest: "view" },
    source: {
      async listTree({ pin }, call) {
        listed();
        await gate;
        call.signal.throwIfAborted();
        return { snapshot: pin.version, truncated: false, items: [{ path: "a", type: "file", objectId: "pinned" }] };
      },
      async readMany() {
        reads++;
        return [{ path: "a", state: "ok", value: { id: "id", kind: "file", path: "a", revision: headRevision,
          digest: "digest", scope: "fixture", byteLength: body.length, mediaType: "text/plain" } }];
      },
    },
    readBody: () => body,
  });
  const call = createTestCall();
  const cancel = new AbortController();
  const search = async (query: string, base = call, cursor?: string, maxHits = 2) => {
    for await (const event of tool.invoke({ query, cursor, maxHits }, { ...base, callId: query })) {
      if (event.kind === "result") return JSON.parse(event.summary) as unknown;
    }
  };
  const cancelled = search("gone", { ...call, signal: cancel.signal });
  const pending = [search("red", call, undefined, 1), search("blue"), search("red", { ...call, fence: call.fence + 1 }), search("red", call, "1")];
  cancel.abort();
  resume();
  await expect(cancelled).rejects.toThrow();
  const results = await Promise.all(pending);
  expect(results).toMatchObject([{ hits: [{ line: 1 }] }, { hits: [{ line: 2 }] },
    { hits: [{ line: 1 }, { line: 3 }] }, { hits: [{ line: 1 }, { line: 3 }] }]);
  expect(listed).toHaveBeenCalledTimes(3);
  expect(reads).toBe(3);
  await search("red");
  expect(reads).toBe(4);
});

it("marks an incomplete pinned search and accepts the next page without conflating a missing read with zero matches", async () => {
  const revision = "fixture-revision";
  const descriptor = createPinnedCodeSearchTool({
    revisions: { kind: "git", repositoryId: "project", headRevision: revision, viewDigest: "fixed-view" },
    source: {
      async listTree({ cursor, pin }) {
        expect(pin.version).toBe(revision);
        return cursor === "1" ? { items: [{ path: "found.ts", type: "file", objectId: "2" }], snapshot: revision, truncated: false }
          : { items: [{ path: "unread.ts", type: "file", objectId: "1" }], snapshot: revision, truncated: true, next: "1" };
      },
      async readMany({ items }) {
        return items.map(({ path }) => path === "unread.ts" ? { path, state: "unavailable", reasonCode: "read_failed" }
          : { path, state: "ok", value: { id: "verified-body", kind: "file", path, revision, digest: "fixture", scope: "fixture", byteLength: 22, mediaType: "text/plain" } });
      },
    },
    readBody: (ref) => ref === "verified-body" ? Buffer.from("Confirmed source line.") : undefined,
  });
  const call = createTestCall();
  async function search(args: object) {
    for await (const event of descriptor.invoke(args, call)) {
      if (event.kind === "result") return JSON.parse(event.summary) as unknown;
    }
  }
  expect(await search({ query: "confirmed" })).toMatchObject({ hits: [], truncated: true, nextCursor: "1", fileReadGaps: 1, filesExamined: 0 });
  expect(await search({ query: "confirmed", cursor: "1" })).toMatchObject({ revision, hits: [{ path: "found.ts", line: 1 }], truncated: false, fileReadGaps: 0, filesExamined: 1 });
});
