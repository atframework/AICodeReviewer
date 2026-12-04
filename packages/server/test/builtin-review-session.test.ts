import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { BuiltinPiPackage } from "@aicr/agents";
import { appConfigSchema, createConfigSecretSealing, createMemoryConfigStore } from "@aicr/core";
import { closeStoreDb, createReviewApiRequestStore, createReviewApiSessionCheckpointStore, createStoreDb } from "@aicr/store";
import { describe, expect, it } from "vitest";

import { createBuiltinReviewSessionRecovery } from "../src/builtin-review-session.js";
import { createPiPackageService } from "../src/pi-package-service.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("API review worker session (%s)", backend => {
  it.skipIf(backend === "postgres" && !pgUrl)("resumes the fenced committed prefix with the old key and protects its binding", async () => {
    const fixture = resolve("build/tmp/builtin-review-session");
    await mkdir(fixture, { recursive: true });
    const directory = await mkdtemp(join(fixture, "takeover-"));
    const schema = `aicr_session_${randomUUID().replaceAll("-", "")}`;
    const open = () => backend === "postgres" ? createStoreDb({ kind: "postgres", url: pgUrl!, schema })
      : Promise.resolve(createStoreDb(join(directory, "session.sqlite")));
    const database = await open();
    try {
      const requests = createReviewApiRequestStore(database);
      const checkpointStore = createReviewApiSessionCheckpointStore(database);
      const reserved = await requests.reserve({ namespace: "namespace", definitionId: "scope", principalId: "fixture",
        idempotencyKey: "first", keyId: "key", digest: "a".repeat(64), input: {}, owner: "submitter", leaseMs: 10_000 });
      if (reserved.kind !== "reserved") throw new Error("The request could not be reserved.");
      const requestId = reserved.request.requestId;
      await requests.finishResolution("namespace", requestId, reserved.lease, { kind: "accepted", resolution: {}, snapshotId: "snapshot" });
      const before = await requests.claimExecution("namespace", requestId, "old-worker", 10_000);
      if (!before?.lease || !before.runId) throw new Error("The review needs its first execution lease.");
      const identity = { namespace: "namespace", requestId, workspaceId: "scope", runId: before.runId, snapshotId: "snapshot" };
      const oldKey = Buffer.alloc(32, 3);
      const newKey = Buffer.alloc(32, 5);
      const validGrant = async () => {};
      const save = createBuiltinReviewSessionRecovery({ store: checkpointStore, sealing: createConfigSecretSealing(oldKey),
        identity, lease: before.lease, sourceBinding: "fixed-vcs-binding", checkCurrentGrant: validGrant });
      const oldSession = join(directory, "first");
      await mkdir(oldSession);
      const session = { file: "2026-12-03T18-00-00-000Z_a1b2c3d4-1234-4234-8234-123456789012.jsonl", leafId: "abcd1234" };
      const prefix = [
        { type: "session", version: 3, id: "a1b2c3d4-1234-4234-8234-123456789012", cwd: "first", timestamp: "2026-12-03T18:00:00.000Z" },
        { type: "message", id: session.leafId, parentId: null, message: { role: "assistant", content: "prior-turn" } },
      ].map(value => JSON.stringify(value)).join("\n") + "\n";
      const capture = { nextAgentFollowUp: 1, prompt: "continue", metrics: { requestCount: 1, usage: { totalTokens: 13 } },
        fetchedContext: [{ path: "scope.txt", content: "private context" }], collector: { contextRequests: [] },
        packages: [{ id: "a7".repeat(32), name: "@fixture/pi-review", version: "1.2.3",
          platform: `${process.platform}-${process.arch}-node${process.versions.modules}`,
          resources: { extensions: ["dist/index.js"] } }] };
      await writeFile(join(oldSession, session.file), prefix + "{uncommitted-tail");
      expect(await save.save(oldSession, "same-model-prompt", session, capture)).toBe(true);
      expect(await checkpointStore.recover(identity, before.lease)).toBeNull();
      if (database.kind === "sqlite") database.sqlite.prepare("UPDATE review_api_requests SET lease_until=0 WHERE request_id=?").run(requestId);
      else await database.pool.query("UPDATE review_api_requests SET lease_until=0 WHERE request_id=$1", [requestId]);
      const peer = await open();
      try {
        const peerRequests = createReviewApiRequestStore(peer);
        const after = await peerRequests.claimExecution("namespace", requestId, "new-worker", 10_000);
        if (!after?.lease) throw new Error("The review needs a replacement lease.");
        expect(after.lease.fence).toBe(before.lease.fence + 1);
        const peerStore = createReviewApiSessionCheckpointStore(peer);
        expect(await peerStore.recover({ ...identity, workspaceId: "out-of-scope" }, after.lease)).toBeNull();
        expect((await peerStore.recover(identity, after.lease))?.capsule).not.toContain("private context");
        await expect(save.save(oldSession, "same-model-prompt", session, capture)).rejects.toThrow("lost its execution lease");
        const options = { store: peerStore, sealing: createConfigSecretSealing(newKey, [oldKey]),
          identity, lease: after.lease, sourceBinding: "fixed-vcs-binding", checkCurrentGrant: validGrant };
        const target = join(directory, "second");
        const openCheckpoint = createBuiltinReviewSessionRecovery(options);
        await expect(openCheckpoint.restore(target, "wrong-model-prompt")).rejects.toThrow("does not match the active model and prompt");
        const revoked = createBuiltinReviewSessionRecovery({ ...options, checkCurrentGrant: async () => { throw new Error("revoked"); } });
        await expect(revoked.restore(target, "same-model-prompt")).rejects.toThrow("revoked");
        const root = join(directory, "artifacts");
        const retained = capture.packages[0]!;
        const configStore = createMemoryConfigStore();
        let enabled = true;
        const packageService = createPiPackageService({ root, store: configStore, namespace: "fixture",
          async readConfig() { return appConfigSchema.parse({ agent: {
            packages: { [retained.name]: { source: `npm:${retained.name}` } },
            plugins: { [retained.name]: { enabled, phases: ["complex_review"] } },
          } }); }, async fetcher() { throw new Error("No fetch on restored artifact."); } });
        try {
          const binding = async (pinned?: readonly BuiltinPiPackage[]) => {
            expect(pinned).toEqual(capture.packages);
            expect(await packageService.restorePinned(pinned ?? [])).toEqual([{ ...retained, root: join(root, retained.id) }]);
            return "same-model-prompt";
          };
          await expect(openCheckpoint.restore(target, binding)).rejects.toThrow("unavailable on this host");
          await expect(readFile(join(target, session.file))).rejects.toHaveProperty("code", "ENOENT");
          await mkdir(join(root, retained.id), { recursive: true });
          await writeFile(join(root, retained.id, "verified.json"), JSON.stringify(retained));
          enabled = false;
          await expect(openCheckpoint.restore(target, binding)).rejects.toThrow("no longer allowed");
          await expect(readFile(join(target, session.file))).rejects.toHaveProperty("code", "ENOENT");
          enabled = true;
          expect(await openCheckpoint.restore(target, binding)).toEqual({ ...capture, session });
        } finally {
          await packageService.close();
          await configStore.close();
        }
        expect(await readFile(join(target, session.file), "utf8")).toBe(prefix);
        await peerRequests.startPublishing("namespace", requestId, after.lease, {});
        await expect(openCheckpoint.save(target, "same-model-prompt", session, capture)).rejects.toThrow("lost its execution lease");
      } finally {
        await closeStoreDb(peer);
      }
    } finally {
      if (database.kind === "postgres") await database.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(database);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
