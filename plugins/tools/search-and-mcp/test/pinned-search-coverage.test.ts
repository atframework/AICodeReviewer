import { createTestCall } from "@aicr/plugin-sdk/testing";
import { expect, it } from "vitest";

import { createPinnedCodeSearchTool } from "../src/index.js";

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
