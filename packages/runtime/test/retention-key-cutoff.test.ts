import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { ErrorCode, type WorkspaceUid } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import { PluginDataManager, type PurgeJobRecord } from "../src/retention/plugin-data-manager.js";

const now = () => 1_800_000_000_000;
const workspaceUid = "cutoff" as WorkspaceUid;
const call = () => createTestCall({ scope: createTestScope({ workspaceUid }) });

async function uninstall(manager: PluginDataManager) {
  const { ownershipKey } = await manager.registerDataset({
    workspaceUid, pluginId: "fixture", instanceId: "local", installationId: "first",
    datasetId: "data", kind: "durable", schemaVersion: 1, storageLocations: [],
  }, call());
  return manager.uninstallDataset({ ownershipKey, retentionDays: 1, backendIds: ["local"] }, call());
}

const pg = process.env["AICR_PG_TEST_URL"];
for (const backend of ["sqlite", "postgres"] as const) {
  it.skipIf(backend === "postgres" && !pg)("T85: accepts the same cutoff confirmed by the sweep on " + backend, async () => {
    const db = backend === "sqlite" ? createSqliteStorageBundle({ dbPath: ":memory:", now })
      : createPostgresStorageBundle({ connectionString: pg!, namespace: "cutoff-" + randomUUID(), now });
    try {
      if ("ensureSchema" in db) await db.ensureSchema();
      const store = db.stateStore;
      const cutoffs: number[] = [];
      const worker = new PluginDataManager({ store, now, onShortenKeyExpiry: (_, at) => { cutoffs.push(at); } });
      const caller = new PluginDataManager({ store, now, async onShortenKeyExpiry(_, at) {
        cutoffs.push(at);
        // Commit the sweep's receipt before the uninstall writes its own.
        await worker.runUnattendedPurgeSweep([], call());
      } });
      const { purgeJob } = await uninstall(caller);
      expect(cutoffs).toEqual([now() + 86_400_000, now() + 86_400_000]);
      expect(purgeJob.keyCutoffPending).toBeUndefined();
      const row = await store.read<PurgeJobRecord>({ collection: "purge_job", key: purgeJob.jobId }, call());
      expect(row).toMatchObject({ version: 2, value: purgeJob });
    } finally { await db.close(); }
  });
}

it.each(["jobId", "workspaceUid", "ownershipKey", "installationId", "revocationSeq", "purgeAt", "keyCutoffPending"])(
  "T85: preserves a cutoff conflict with a different %s", async (field) => {
    const db = createSqliteStorageBundle({ dbPath: ":memory:", now });
    try {
      const store = db.stateStore;
      const manager = new PluginDataManager({ store, now, async onShortenKeyExpiry() {
        const collection = "purge_job";
        const [row] = (await store.scan<PurgeJobRecord>({ collection }, call())).items;
        const { keyCutoffPending: _pending, ...receipt } = row!.value;
        const different = field === "keyCutoffPending" ? true : field === "revocationSeq" ? receipt.revocationSeq + 1
          : field === "purgeAt" ? receipt.purgeAt + 1 : "other";
        await store.commit({
          preconditions: [{ collection, key: row!.key, expectedVersion: row!.version }],
          mutations: [{ collection, key: row!.key, op: "put", value: { ...receipt, [field]: different } }],
        }, call());
      } });
      await expect(uninstall(manager)).rejects.toMatchObject({ code: ErrorCode.Conflict });
    } finally { await db.close(); }
  },
);
