import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { ErrorCode, type BindingId } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { DELIVERY_MEDIA, DIAGRAM_ASSETS, REVIEW_DETAIL_COLLECTIONS } from "@aicr/review";
import { createRestrictedEgress, TimelineStore } from "@aicr/runtime";

import { purgeDeliveryDetails } from "../src/bootstrap/delivery-retention.js";

for (const backend of ["sqlite", "postgres"]) {
  it.skipIf(backend === "postgres" && !process.env["AICR_PG_TEST_URL"])(
    "expires bodies, attachments and round references but permits only reconciliation across a restart on " + backend, async () => {
      const parent = resolve("build/tmp/hook-limits");
      mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, "delivery-retention-"));
      const db = backend === "postgres" ? createPostgresStorageBundle({
        connectionString: process.env["AICR_PG_TEST_URL"]!, namespace: "expiry-" + randomUUID(),
      }) : createSqliteStorageBundle({ dbPath: join(dir, "state.sqlite") });
      try {
        if ("ensureSchema" in db) await db.ensureSchema();
        const store = db.stateStore;
        let now = Date.now();
        const clock = () => now;
        const { blobStore } = createFilesystemBlobStore({ rootDir: join(dir, "blobs"), now: clock });
        const runId = "review-" + randomUUID();
        const workspaceUid = "notify";
        const resultRef = "rpt-" + runId;
        const call = createTestCall({ scope: createTestScope({ workspaceId: workspaceUid, workspaceUid }) });
        const timeline = () => new TimelineStore({
          stateStore: store, blobStore, now: clock, detailCollections: REVIEW_DETAIL_COLLECTIONS,
          onPurgeRun: (meta, condition, current) => purgeDeliveryDetails(store, meta, condition, current),
        });
        await timeline().initRun({ runId, workspaceUid, retentionDays: 1, expiresBy: now + 100 }, call);
        const requests: string[] = [];
        const id = "team" as BindingId;
        const makeEgress = () => createRestrictedEgress({
          stateStore: store, now: clock, checkAuthorized() {}, resolveCredential: async () => ({}),
          renderPayload: async () => "sensitive payload", dnsLookup: async () => ({ address: "203.0.113.44" }),
          destinations: new Map([[id, { id, url: "https://example.invalid/notify", allowedMethods: ["POST"],
            statusUrlTemplate: "https://example.invalid/status/{{intentId}}" }]]),
          fetchImpl: async (url, init) => {
            requests.push(init?.method + " " + String(url));
            return Response.json({ state: "confirmed" });
          },
        });
        const egress = makeEgress();
        const frozen = async (name: string, state: string, media = false, owner = workspaceUid) => {
          const intent = await egress.prepare({ resultRef, method: "POST", destination: id, credential: id, template: id }, call);
          const deliveryId = runId + ":" + name;
          const key = { collection: media ? DELIVERY_MEDIA : "review_delivery", key: deliveryId + (media ? ":image" : "") };
          const value = { runId, deliveryId, workspaceUid: owner, state, intent,
            ...(name === "sent" && { presentation: { scope: "scope", round: 4, digest: "png", originalRunId: "origin" } }) };
          await store.commit({ preconditions: [], mutations: [{ ...key, op: "put", value }] }, call);
          return { key, value, lookup: { collection: "prepared_egress", key: intent.id } };
        };
        const sent = await frozen("sent", "confirmed");
        const pending = await frozen("pending", "pending");
        const media = await frozen("sent", "confirmed", true);
        const uncertain = await frozen("uncertain", "unknown");
        const uncertainMedia = await frozen("other", "unknown", true);
        const unrelated = await frozen("another", "confirmed", false, "outside");
        const current = { collection: "review_diagram_confirmed", key: "scope:4" };
        const previous = { ...current, key: "scope:3" };
        const png = { collection: DIAGRAM_ASSETS, key: sent.key.key + ":png" };
        const queued = { collection: "review_delivery", key: runId + ":queued" };
        await store.commit({ preconditions: [], mutations: [
          { ...queued, op: "put", value: { runId, workspaceUid, deliveryId: queued.key, state: "pending" } },
          { ...current, op: "put", value: { round: 4, digest: "png", runId: "origin" } },
          { ...previous, op: "put", value: { round: 3, digest: "png", runId: "origin" } },
          { ...png, op: "put", value: { png: "opaque" } },
        ] }, call);
        expect((await timeline().purgeExpired(call)).purgedRunIds).toEqual([]);
        expect(await store.read(sent.lookup, call)).not.toBeNull();
        now += 100;
        const sweeps = await Promise.all([timeline().purgeExpired(call), timeline().purgeExpired(call)]);
        expect(sweeps.flatMap((sweep) => sweep.purgedRunIds)).toEqual([runId]);
        expect((await timeline().purgeExpired(call)).purgedRunIds).toEqual([]);
        for (const key of [sent.lookup, media.lookup, media.key, pending.lookup, current, png]) {
          expect(await store.read(key, call)).toBeNull();
        }
        for (const key of [sent.key, previous, unrelated.lookup]) expect(await store.read(key, call)).not.toBeNull();
        expect((await store.read(pending.key, call))?.value).toMatchObject({ state: "rejected", reasonCode: "details_expired" });
        expect((await store.read(queued, call))?.value).toEqual({ runId, workspaceUid, deliveryId: queued.key,
          state: "rejected", reasonCode: "details_expired" });
        const restored = makeEgress();
        for (const item of [uncertain, uncertainMedia]) {
          expect((await store.read(item.key, call))?.value).toMatchObject({ state: "unknown" });
          expect((await store.read(item.lookup, call))?.value).not.toHaveProperty("serializedBody");
          const input = { intentId: item.value.intent.id, digest: item.value.intent.digest };
          await expect(restored.dispatch(input, call)).rejects.toMatchObject({ code: ErrorCode.Expired });
          await expect(restored.status!(input, call)).resolves.toMatchObject({ state: "confirmed" });
        }
        expect(requests).toEqual([uncertain, uncertainMedia].map((row) =>
          "GET https://example.invalid/status/" + row.value.intent.id));
      } finally {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
}
