import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRedisQueue, createSqliteQueue } from "@aicr/core";
import { acceptImDelivery, closeStoreDb, createStoreDb, findImReviewRequest, imReviewJobId } from "@aicr/store";
import { describe, expect, it, vi } from "vitest";

describe.each(["sqlite", "redis"] as const)("IM queue handoff (%s)", backend => {
it.skipIf(backend === "redis" && !process.env.AICR_REDIS_TEST_URL)("recovers a durable handoff with one local execution permit", async () => {
  const parent = resolve("build/tmp/im-handoff-process");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "handoff-"));
  const store = createStoreDb(join(directory, "requests.db"));
  const redisUrl = backend === "redis" ? process.env.AICR_REDIS_TEST_URL : undefined;
  const keyPrefix = basename(directory);
  const queue = redisUrl ? await createRedisQueue({ connection: { url: redisUrl }, keyPrefix, lockDurationMs: 1000 })
    : await createSqliteQueue({ path: join(directory, "queue.db") });
  const namespace = "im-handoff-fixture";
  const ids = [randomUUID(), randomUUID()];
  const childEntry = fileURLToPath(new URL("fixtures/im-review-queue-child.mts", import.meta.url));
  const run = (mode: string) => promisify(execFile)(process.execPath, ["--import", "tsx", childEntry, mode, directory, ...ids],
    { timeout: 15_000, windowsHide: true, env: { ...process.env, AICR_IM_HANDOFF_REDIS_URL: redisUrl } });
  const read = (requestId: string) => findImReviewRequest(store, namespace, requestId);
  try {
    for (const [index, requestId] of ids.entries()) {
      const now = new Date(Date.now() + index);
      const repoRef = "example/fixture-" + index;
      await acceptImDelivery(store, {
        now, delivery: { namespace, connectionIdentity: "fixture", deliveryKind: "message", deliveryKey: requestId, payloadDigest: "fixture" },
        command: {
          request: { requestId, runId: randomUUID(), workspaceId: "ws", sourceTrigger: "git-main", repoRef,
            requestedRevision: String(index + 1).repeat(40), requestedBy: { type: "wecom_userid", id: "fixture" }, conversation: "{}",
            bindingId: "fixture", configSnapshotId: "pinned-fixture", configFileDigest: "fixture", configVersionJson: "{}" },
          activeTarget: { workspaceInstance: "ws", sourceIdentity: repoRef },
        },
      });
    }
    await expect(run("prepare")).rejects.toMatchObject({ code: 71 });
    const queued = await Promise.all(ids.map(read));
    for (const record of queued) expect(record).toMatchObject({ state: "queued", dispatchSeq: 1, configSnapshotId: "pinned-fixture" });
    await vi.waitFor(() => {
      expect(queued.every(row => row?.leaseUntil && row.leaseUntil.getTime() <= Date.now())).toBe(true);
    }, { timeout: 2_000 });

    const firstJob = (await queue.getJob(imReviewJobId(ids[0]!, 1)))!;
    expect(firstJob).toMatchObject({ attempt: 0, status: redisUrl ? "running" : "queued" });
    const options = { workspaceId: "ws", triggerName: "git-main", maxAttempts: 1 };
    expect(await queue.enqueue(firstJob.data, { ...options, id: firstJob.id })).toMatchObject({ id: firstJob.id, attempt: 0 });
    const secondJob = (await queue.getJob(imReviewJobId(ids[1]!, 1)))!;
    await queue.enqueue(secondJob.data, { ...options, id: "duplicate-wake" });

    const { stdout } = await run("recover");
    const events = JSON.parse(stdout.trim().split(/\r?\n/u).at(-1)!) as { id: string; at: string; permitOccupied: boolean }[];
    const started = events.filter(event => event.at === "start").map(event => event.id);
    expect([...started].sort()).toEqual([...ids].sort());
    expect(events).toEqual(started.flatMap(id => [
      { id, at: "start", permitOccupied: true }, { id, at: "finish", permitOccupied: true },
    ]));
    for (const [index, requestId] of ids.entries()) {
      const settled = (await read(requestId))!;
      expect(settled).toMatchObject({ state: "succeeded", dispatchSeq: 1, configSnapshotId: "pinned-fixture" });
      expect(settled.fence).toBeGreaterThan(queued[index]!.fence);
      expect(JSON.parse(settled.attemptsByPhaseJson)).toMatchObject({ validating: 1, analysis: 1 });
      expect(await queue.getJob(imReviewJobId(requestId, 1))).toMatchObject({ status: "completed", attempt: 1 });
    }
    expect(await queue.getStats()).toMatchObject({ queued: 0, running: 0, completed: 3 });
  } finally {
    await queue.close();
    await closeStoreDb(store);
    if (redisUrl) {
      const { Queue } = createRequire(new URL("../../core/package.json", import.meta.url))("bullmq") as {
        Queue: new (name: string, options: { prefix: string; connection: { url: string } }) => {
          obliterate(input: { force: boolean }): Promise<void>; close(): Promise<void>;
        };
      };
      const cleanup = new Queue("review-jobs", { prefix: keyPrefix, connection: { url: redisUrl } });
      try { await cleanup.obliterate({ force: true }); } finally { await cleanup.close(); }
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);
});
