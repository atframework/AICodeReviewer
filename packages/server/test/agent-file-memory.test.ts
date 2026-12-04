import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createAgentFileMemory } from "../src/agent-file-memory.js";

it("recalls only eligible fixed-source hints, isolates scopes and keeps a replay from restoring a revoked entry", async () => {
  const parent = resolve("build/tmp/agent-memory");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "fixture-"));
  try {
    const memory = createAgentFileMemory(directory);
    const entry = { scope: "a", revision: "r2", sourceRunId: randomUUID(), subject: "请求 timeout 毫秒",
      conclusion: "The retry timeout uses milliseconds.", citations: [{ path: "config.ts", start_line: 2, end_line: 2 }],
      expires: Date.now() + 30_000 };
    await Promise.all(Array.from({ length: 12 }, () => memory.remember(entry)));
    await memory.remember({ ...entry, sourceRunId: randomUUID(), expires: Date.now() - 1000 });
    const [hit] = await memory.search("a", "r2", "timeout 毫秒");
    expect(hit).toMatchObject({ source_run_id: entry.sourceRunId, hint: entry.conclusion });
    expect(await memory.search("b", "r2", "timeout 毫秒")).toEqual([]);
    expect(await memory.search("a", "r3", "timeout 毫秒")).toEqual([]);
    expect(await memory.search("a", "r2", "ranking")).toEqual([]);
    await memory.revoke("a", hit!.id);
    await memory.remember(entry);
    expect(await memory.search("a", "r2", "timeout 毫秒")).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
