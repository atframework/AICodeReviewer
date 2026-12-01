import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb, type StoreDb } from "../src/database.js";
import { createReviewApiRequestStore } from "../src/review-api-requests.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("review API request storage (%s)", (kind) => {
  it.skipIf(kind === "postgres" && !pgUrl)("holds one reservation, fences stale writers, and reopens the accepted request", async () => {
    const fixture = resolve("build/tmp/review-api-request-store-tests");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "database-"));
    const schema = `aicr_review_${randomUUID().replaceAll("-", "")}`;
    const open = (): Promise<StoreDb> => Promise.resolve(kind === "sqlite" ? createStoreDb(join(directory, "review.sqlite")) :
      createStoreDb({ kind: "postgres", url: pgUrl!, schema }));
    const primary = await open();
    let secondary: StoreDb | undefined;
    let reopened: StoreDb | undefined;
    try {
      secondary = await open();
      const writeTestDeadline = async (field: "lease_until" | "expires_at" | "next_attempt_at", requestId: string) => {
        const prefix = `UPDATE review_api_requests SET ${field} = 0 WHERE request_id =`;
        if (primary.kind === "sqlite") primary.sqlite.prepare(`${prefix} ?`).run(requestId);
        else await primary.pool.query(`${prefix} $1`, [requestId]);
      };
      const a = createReviewApiRequestStore(primary);
      const b = createReviewApiRequestStore(secondary);
      const input = { namespace: "fixture", definitionId: "payments", principalId: "payments-ci", idempotencyKey: "build-42",
        digest: "test-canonical-digest", keyId: "early-key", input: { target: { kind: "branch", name: "main" } }, leaseMs: 60_000 };
      const reservations = await Promise.all([a.reserve({ ...input, owner: "one" }), b.reserve({ ...input, owner: "two" })]);
      expect(reservations.map(result => result.kind).sort()).toEqual(["busy", "reserved"]);
      const holder = reservations.find(result => result.kind === "reserved")!;
      const requestId = holder.request.requestId;
      expect(await b.reserve({ ...input, owner: "two", digest: "different-body" })).toEqual({ kind: "conflict" });

      await writeTestDeadline("lease_until", requestId);
      const next = await b.reserve({ ...input, owner: "replacement" });
      expect(next).toMatchObject({ kind: "reserved", request: { requestId }, lease: { fence: holder.lease.fence + 1 } });
      if (next.kind !== "reserved") throw new Error("Expected the replacement lease.");
      const resolution = { vcs: "git", head: "a".repeat(40), base: "b".repeat(40), files: ["a.ts"] };
      const outcome = { kind: "accepted", resolution, snapshotId: "cfg-pinned" } as const;
      expect(await a.finishResolution(input.namespace, requestId, holder.lease, outcome)).toBeNull();
      const accepted = await b.finishResolution(input.namespace, requestId, next.lease, outcome);
      expect(accepted).toMatchObject({ state: "queued", requestId, resolution, snapshotId: "cfg-pinned", lease: null, acceptedAt: expect.any(Number) });

      await closeStoreDb(secondary);
      secondary = undefined;
      reopened = await open();
      const restart = createReviewApiRequestStore(reopened);
      expect(await restart.read(input.namespace, requestId)).toEqual(accepted);
      expect(await restart.ready(input.namespace)).toEqual([accepted]);
      expect(await restart.reserve({ ...input, owner: "restarted", keyId: "rotated-key" })).toEqual({ kind: "existing", request: accepted });
      expect(await restart.read("foreign-namespace", requestId)).toBeNull();

      const retryInput = { ...input, owner: "temporary", idempotencyKey: "retryable" };
      const retry = await restart.reserve(retryInput);
      if (retry.kind !== "reserved") throw new Error("Expected a fresh lease.");
      expect(await restart.finishResolution(input.namespace, retry.request.requestId, retry.lease, { kind: "retry", backoffMs: 60_000 }))
        .toMatchObject({ state: "resolving", lease: null });
      expect(await a.reserve(retryInput)).toEqual({ kind: "busy" });
      await writeTestDeadline("next_attempt_at", retry.request.requestId);
      const reject = await a.reserve(retryInput);
      if (reject.kind !== "reserved") throw new Error("Expected a lease after backoff.");
      const rejected = await a.finishResolution(input.namespace, reject.request.requestId, reject.lease,
        { kind: "rejected", status: 404, errorCode: "target_not_found", retainMs: 60_000 });
      expect(rejected).toMatchObject({ state: "rejected", rejectionStatus: 404, acceptedAt: null });
      await writeTestDeadline("expires_at", reject.request.requestId);
      expect(await restart.read(input.namespace, reject.request.requestId)).toBeNull();
      const reused = await restart.reserve(retryInput);
      expect(reused.kind).toBe("reserved");
      if (reused.kind === "reserved") expect(reused.request.requestId).not.toBe(reject.request.requestId);

      const claims = await Promise.all([a.claimExecution(input.namespace, requestId, "executor-a", 60_000),
        restart.claimExecution(input.namespace, requestId, "executor-b", 60_000)]);
      const firstExecution = claims.find(claim => claim !== null);
      expect(claims.filter(Boolean)).toHaveLength(1);
      if (!firstExecution?.lease) throw new Error("Expected one execution lease.");
      expect(await a.ready(input.namespace)).toEqual([]);
      expect(await restart.cancelExecution(input.namespace, requestId, input.definitionId, "foreign-principal")).toBeNull();
      expect(await a.startPublishing(input.namespace, requestId, firstExecution.lease)).toMatchObject({ state: "publishing" });
      expect(await restart.cancelExecution(input.namespace, requestId, input.definitionId, input.principalId))
        .toMatchObject({ state: "publishing", cancelRequestedAt: expect.any(Number) });

      await writeTestDeadline("lease_until", requestId);
      const recovery = await restart.claimExecution(input.namespace, requestId, "recovery", 60_000);
      expect(recovery).toMatchObject({ state: "publishing", runId: firstExecution.runId, executionAttempts: 2 });
      if (!recovery?.lease) throw new Error("Expected the recovery lease.");
      expect(await a.completeExecution(input.namespace, requestId, firstExecution.lease, "succeeded", null)).toBeNull();
      expect(await restart.completeExecution(input.namespace, requestId, recovery.lease, "publication_unknown", "receipt_unknown"))
        .toMatchObject({ state: "publication_unknown", lease: null, expiresAt: expect.any(Number) });

      const cancellable = await a.reserve({ ...input, owner: "resolver", idempotencyKey: "cancellable" });
      if (cancellable.kind !== "reserved") throw new Error("Expected a cancellable request.");
      await a.finishResolution(input.namespace, cancellable.request.requestId, cancellable.lease, outcome);
      const beforePublish = await a.claimExecution(input.namespace, cancellable.request.requestId, "executor", 60_000);
      if (!beforePublish?.lease) throw new Error("Expected an execution lease before cancellation.");
      expect(await restart.cancelExecution(input.namespace, beforePublish.requestId, input.definitionId, input.principalId))
        .toMatchObject({ state: "cancelled", lease: null });
      expect(await a.renewExecution(input.namespace, beforePublish.requestId, beforePublish.lease, 60_000)).toBeNull();
      expect(await a.startPublishing(input.namespace, beforePublish.requestId, beforePublish.lease)).toBeNull();
    } finally {
      if (reopened) await closeStoreDb(reopened);
      if (secondary) await closeStoreDb(secondary);
      await closeStoreDb(primary);
    }
  });
});
