import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { closeStoreDb, createStoreDb, type StoreDb } from "../src/database.js";
import { createReviewApiGitArtifactStore } from "../src/review-api-git-artifacts.js";
import { createReviewApiRequestStore } from "../src/review-api-requests.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

function pauseFirstKeyRead(store: StoreDb) {
  if (store.kind !== "sqlite") throw new Error("The read barrier requires SQLite.");
  const { promise: read, resolve: markRead } = Promise.withResolvers<void>();
  const { promise: gate, resolve: releaseRead } = Promise.withResolvers<void>();
  let pending = true;
  const sqlite = new Proxy(store.sqlite, {
    get(target, property, receiver) {
      if (property !== "prepare") return Reflect.get(target, property, receiver);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!pending || !sql.startsWith("SELECT * FROM review_api_requests")) return statement;
        pending = false;
        return new Proxy(statement, {
          get(inner, innerProperty, innerReceiver) {
            if (innerProperty !== "all") return Reflect.get(inner, innerProperty, innerReceiver);
            return (...values: unknown[]) => {
              const rows = statement.all(...values);
              markRead();
              return gate.then(() => rows);
            };
          },
        });
      };
    },
  });
  return { store: { ...store, sqlite }, read, release: releaseRead };
}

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
      const artifactIdentity = { namespace: input.namespace, requestId, workspaceId: input.definitionId };
      const artifacts = createReviewApiGitArtifactStore(primary);
      expect(await artifacts.save(artifactIdentity, holder.lease, "old-capsule")).toBe(true);
      expect(await artifacts.load(artifactIdentity, holder.lease)).toBeNull();
      expect(await b.reserve({ ...input, owner: "two", digest: "different-body" })).toEqual({ kind: "conflict" });

      await writeTestDeadline("lease_until", requestId);
      const next = await b.reserve({ ...input, owner: "replacement" });
      expect(next).toMatchObject({ kind: "reserved", request: { requestId }, lease: { fence: holder.lease.fence + 1 } });
      if (next.kind !== "reserved") throw new Error("Expected the replacement lease.");
      expect(await artifacts.save(artifactIdentity, holder.lease, "stale-capsule")).toBe(false);
      const replacementArtifacts = createReviewApiGitArtifactStore(secondary);
      expect(await replacementArtifacts.save(artifactIdentity, next.lease, "replacement-capsule")).toBe(true);
      expect(await replacementArtifacts.save({ ...artifactIdentity, workspaceId: "foreign" }, next.lease, "other-capsule")).toBe(false);
      const resolution = { vcs: "git", head: "a".repeat(40), base: "b".repeat(40), files: ["a.ts"] };
      const outcome = { kind: "accepted", resolution, snapshotId: "cfg-pinned", executionKey: "same-fixed-target" } as const;
      expect(await a.finishResolution(input.namespace, requestId, holder.lease, outcome)).toBeNull();
      const accepted = await b.finishResolution(input.namespace, requestId, next.lease, outcome);
      expect(accepted).toMatchObject({ state: "queued", requestId, resolution, snapshotId: "cfg-pinned", lease: null, acceptedAt: expect.any(Number) });

      await closeStoreDb(secondary);
      secondary = undefined;
      reopened = await open();
      const restart = createReviewApiRequestStore(reopened);
      expect(await restart.read(input.namespace, requestId)).toEqual(accepted);
      expect(await restart.ready(input.namespace)).toEqual([accepted]);
      expect(await restart.listActiveConfigSnapshotIds(input.namespace)).toEqual(["cfg-pinned"]);
      expect(await restart.listActiveConfigSnapshotIds("foreign-namespace")).toEqual([]);
      expect(await restart.reserve({ ...input, owner: "restarted", keyId: "rotated-key" })).toEqual({ kind: "existing", request: accepted });
      expect(await restart.read("foreign-namespace", requestId)).toBeNull();

      const alternative = await a.reserve({ ...input, owner: "resolver", idempotencyKey: "other-event-same-target" });
      if (alternative.kind !== "reserved") throw new Error("Expected a fresh reservation for the same fixed target.");
      const otherId = alternative.request.requestId;
      expect(await artifacts.save({ ...artifactIdentity, requestId: otherId }, alternative.lease, "other-valid-capsule")).toBe(true);
      await a.finishResolution(input.namespace, otherId, alternative.lease, outcome);
      const sameTargetClaims = await Promise.all([a.claimExecution(input.namespace, requestId, "one", 60_000),
        restart.claimExecution(input.namespace, otherId, "two", 60_000)]);
      expect(sameTargetClaims.filter(Boolean)).toHaveLength(1);
      const [originalLease, otherLease] = sameTargetClaims.map(claim => claim?.lease);
      if (originalLease) {
        expect(await artifacts.load(artifactIdentity, originalLease)).toBe("replacement-capsule");
        expect(await artifacts.load({ ...artifactIdentity, workspaceId: "foreign" }, originalLease)).toBeNull();
      }
      if (otherLease) {
        expect(await artifacts.load({ ...artifactIdentity, requestId: otherId }, otherLease)).toBe("other-valid-capsule");
        expect(await artifacts.load(artifactIdentity, otherLease)).toBeNull();
      }
      expect(await a.ready(input.namespace)).toEqual([]);
      expect(await a.cancelExecution(input.namespace, otherId, input.definitionId, input.principalId))
        .toMatchObject({ state: "cancelled" });
      if (sameTargetClaims[0]) await writeTestDeadline("lease_until", requestId);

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
      const publication = { output: { summaries: [], problems: [] }, receipts: [] };
      expect(await a.startPublishing(input.namespace, requestId, firstExecution.lease, publication))
        .toMatchObject({ state: "publishing", publication });
      expect(await restart.cancelExecution(input.namespace, requestId, input.definitionId, input.principalId))
        .toMatchObject({ state: "publishing", cancelRequestedAt: expect.any(Number) });

      await writeTestDeadline("lease_until", requestId);
      const recovery = await restart.claimExecution(input.namespace, requestId, "recovery", 60_000);
      expect(recovery).toMatchObject({ state: "publishing", runId: firstExecution.runId,
        executionAttempts: firstExecution.executionAttempts + 1, publication });
      if (!recovery?.lease) throw new Error("Expected the recovery lease.");
      expect(await a.completeExecution(input.namespace, requestId, firstExecution.lease, "succeeded", null)).toBeNull();
      expect(await a.savePublication(input.namespace, requestId, firstExecution.lease, {})).toBe(false);
      expect(await restart.savePublication(input.namespace, requestId, recovery.lease, { ...publication, receipts: ["recovered"] })).toBe(true);
      expect(await restart.completeExecution(input.namespace, requestId, recovery.lease, "publication_unknown", "receipt_unknown"))
        .toMatchObject({ state: "publication_unknown", lease: null, expiresAt: expect.any(Number) });
      expect(await restart.listActiveConfigSnapshotIds(input.namespace)).toEqual([]);

      const cancellable = await a.reserve({ ...input, owner: "resolver", idempotencyKey: "cancellable" });
      if (cancellable.kind !== "reserved") throw new Error("Expected a cancellable request.");
      await a.finishResolution(input.namespace, cancellable.request.requestId, cancellable.lease, outcome);
      expect(await a.deferQueuedExecution(input.namespace, cancellable.request.requestId, Date.now() + 60_000)).toBe(true);
      expect(await a.claimExecution(input.namespace, cancellable.request.requestId, "executor", 60_000)).toBeNull();
      await writeTestDeadline("next_attempt_at", cancellable.request.requestId);
      const beforePublish = await a.claimExecution(input.namespace, cancellable.request.requestId, "executor", 60_000);
      if (!beforePublish?.lease) throw new Error("Expected an execution lease before cancellation.");
      expect(await restart.cancelExecution(input.namespace, beforePublish.requestId, input.definitionId, input.principalId))
        .toMatchObject({ state: "cancelled", lease: null });
      expect(await a.renewExecution(input.namespace, beforePublish.requestId, beforePublish.lease, 60_000)).toBeNull();
      expect(await a.startPublishing(input.namespace, beforePublish.requestId, beforePublish.lease, publication)).toBeNull();
      await writeTestDeadline("expires_at", requestId);
      expect(await a.pruneExpired("foreign-namespace")).toBe(0);
      expect(await restart.pruneExpired(input.namespace, 1)).toBe(1);
      expect(await a.read(input.namespace, beforePublish.requestId)).toMatchObject({ state: "cancelled" });
    } finally {
      if (reopened) await closeStoreDb(reopened);
      if (secondary) await closeStoreDb(secondary);
      await closeStoreDb(primary);
    }
  });
});

describe("review API request expired replacement races", () => {
  it.each([
    { label: "matching old and new digests", expiredDigest: "replacement-digest" },
    { label: "a different expired digest", expiredDigest: "expired-digest" },
  ])("re-reads the accepted replacement after a zero-row delete with $label", async ({ expiredDigest }) => {
    const fixture = resolve("build/tmp/review-api-request-race-tests");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "database-"));
    const primary = createStoreDb(join(directory, "review.sqlite"));
    let secondary: StoreDb | undefined;
    let releaseRead: (() => void) | undefined;
    let pendingA: Promise<unknown> | undefined;
    try {
      const input = { namespace: "fixture", definitionId: "payments", principalId: "payments-ci", idempotencyKey: "build-race",
        digest: "replacement-digest", keyId: "key", input: { target: { kind: "branch", name: "main" } }, leaseMs: 60_000 };
      const seed = createReviewApiRequestStore(primary);
      const expired = await seed.reserve({ ...input, owner: "expired", digest: expiredDigest });
      if (expired.kind !== "reserved") throw new Error("Expected the expired request seed.");
      const rejected = await seed.finishResolution(input.namespace, expired.request.requestId, expired.lease,
        { kind: "rejected", status: 422, errorCode: "seed_rejected", retainMs: 60_000 });
      expect(rejected).toMatchObject({ requestId: expired.request.requestId, state: "rejected" });
      primary.sqlite.prepare("UPDATE review_api_requests SET expires_at = 0 WHERE request_id = ?").run(expired.request.requestId);

      secondary = createStoreDb(join(directory, "review.sqlite"));
      const barrier = pauseFirstKeyRead(primary);
      releaseRead = barrier.release;
      const a = createReviewApiRequestStore(barrier.store);
      const b = createReviewApiRequestStore(secondary);
      pendingA = a.reserve({ ...input, owner: "A" });
      await barrier.read;

      const replacement = await b.reserve({ ...input, owner: "B" });
      if (replacement.kind !== "reserved") throw new Error("Expected B to replace the expired request.");
      expect(replacement.request.requestId).not.toBe(expired.request.requestId);
      const resolution = { vcs: "git", head: "a".repeat(40), base: "b".repeat(40), files: ["a.ts"] };
      const accepted = await b.finishResolution(input.namespace, replacement.request.requestId, replacement.lease,
        { kind: "accepted", resolution, snapshotId: "cfg-pinned" });
      expect(accepted).toMatchObject({ requestId: replacement.request.requestId, state: "queued" });

      barrier.release();
      releaseRead = undefined;
      const result = await pendingA;
      pendingA = undefined;
      expect(result).toEqual({ kind: "existing", request: accepted });
    } finally {
      releaseRead?.();
      await pendingA?.catch(() => undefined);
      if (secondary) await closeStoreDb(secondary);
      await closeStoreDb(primary);
    }
  });
});
