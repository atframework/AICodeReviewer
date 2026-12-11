import { register } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

register(new URL("./aicr-source-hooks.mts", import.meta.url));

const mode = process.argv[2];
const directory = process.argv[3]!;
const requestIds = process.argv.slice(4);
const { basename, join } = await import("node:path");
const { appConfigSchema, createQueueWorker, createRedisQueue, createSqliteQueue, ExecutionConcurrency } = await import("@aicr/core");
const { closeStoreDb, createStoreDb, findImReviewRequest } = await import("@aicr/store");
const { executeImReviewDispatch, ManualReviewService } = await import("../../src/im/manual-review-service.js");

const namespace = "im-handoff-fixture";
const store = createStoreDb(join(directory, "requests.db"));
const redisUrl = process.env.AICR_IM_HANDOFF_REDIS_URL;
const queue = redisUrl
  ? await createRedisQueue({ connection: { url: redisUrl }, keyPrefix: basename(directory), lockDurationMs: 1000 })
  : await createSqliteQueue({ path: join(directory, "queue.db") });
const config = appConfigSchema.parse({ triggers: [{ name: "git-main", kind: "github" }], workspaces: { instances: { ws: {} } } });
const permits = new ExecutionConcurrency(() => ({ global: 1, workspace: 1 }));
const executions: Array<{ id: string; at: "start" | "finish"; permitOccupied: boolean }> = [];
const services = new ManualReviewService({
  store, namespace, leaseMs: mode === "prepare" ? 500 : 5_000,
  getConfig(id) {
    if (id !== "pinned-fixture") throw new Error("Unexpected config version.");
    return config;
  },
  createAdapter: () => ({ kind: "github", describeSource: async () => ({ author_username: "fixture-author" }) }) as never,
  canScan: () => permits.available,
  blockedWorkspaceIds: () => permits.blockedWorkspaceIds(),
  async dispatch(handoff) {
    await queue.enqueue({ kind: "im_review", requestId: handoff.requestId, configSnapshotId: handoff.configSnapshotId,
      dispatchSeq: handoff.dispatchSeq }, { id: handoff.jobId, workspaceId: handoff.workspaceId, triggerName: handoff.triggerName, maxAttempts: 1 });
    if (mode === "prepare") return;
    if (!handoff.permitHeld) throw new Error("Queue wake did not transfer its admission permit.");
    await executeImReviewDispatch(handoff, permits);
  },
  async executeReview({ request }) {
    const id = request.requestId;
    executions.push({ id, at: "start", permitOccupied: !permits.available && permits.blockedWorkspaceIds().includes(request.workspaceId) });
    await delay(redisUrl ? 1400 : 60);
    executions.push({ id, at: "finish", permitOccupied: !permits.available });
    return { state: "succeeded" };
  },
});

if (mode === "prepare") {
  for (const _id of requestIds) if (await services.scan() !== 1) throw new Error("A due request was not prepared.");
  if (redisUrl && !(await queue.dequeue("interrupted-worker"))) throw new Error("A Redis job was not claimed.");
  // Exit before fenced execution. The durable request lease and Redis claim survive this process.
  process.exit(71);
}

const worker = createQueueWorker(async job => {
  const wake = job.data as { requestId: string; configSnapshotId: string };
  await services.wake(wake);
}, { queue, concurrency: 2, pollIntervalMs: 15, executionConcurrency: permits });
worker.start();
try {
  const cutoff = Date.now() + 8_000;
  for (;;) {
    const states = await Promise.all(requestIds.map(id => findImReviewRequest(store, namespace, id)));
    const queued = await queue.getStats();
    if (states.every(state => state?.state === "succeeded") && queued.completed === 3) break;
    if (Date.now() >= cutoff) throw new Error("The second worker did not finish the prepared requests.");
    await delay(25);
  }
  process.stdout.write(`${JSON.stringify(executions)}\n`);
} finally {
  await worker.stop();
  await services.stop();
  await queue.close();
  await closeStoreDb(store);
}
