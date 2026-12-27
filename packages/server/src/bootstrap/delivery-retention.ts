import type { Call } from "@aicr/plugin-sdk";
import type { StateMutation, StatePrecondition, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { DELIVERY_MEDIA, type DeliveryRecord } from "@aicr/review";
import { expirePreparedEgress, type TimelineRunMeta } from "@aicr/runtime";

/** Delivery receipts outlive the detail view. Frozen bodies and completed media
 * do not. A concurrent worker changing the delivery invalidates the whole batch
 * for that row and leaves the timeline unmarked for the next sweep. */
export async function purgeDeliveryDetails(
  store: StateStore, meta: TimelineRunMeta, guard: StatePrecondition, call: Call,
) {
  const prefix = meta.runId + ":";
  for (const collection of ["review_delivery", DELIVERY_MEDIA]) {
    let cursor: string | undefined;
    do {
      const page = await store.scan<DeliveryRecord>({ collection, prefix, limit: 50, ...(cursor && { cursor }) }, call);
      cursor = page.next;
      for (const { value: delivery, key, version } of page.items) {
        if (delivery.workspaceUid !== meta.workspaceUid || delivery.runId !== meta.runId) continue;
        const owner = { collection, key, expectedVersion: version };
        const mutations: StateMutation[] = [];
        const { intent, state, presentation: panel } = delivery;
        const cleanup = intent?.targetObject === "rpt-" + meta.runId
          ? await expirePreparedEgress(store, meta.workspaceUid, intent, state === "unknown", call) : undefined;
        if (cleanup) mutations.push(cleanup);
        if (panel?.scope && panel.round && panel.digest) {
          const index = { collection: "review_diagram_confirmed", key: panel.scope + ":" + panel.round };
          const prior = await store.read<{ runId: string; digest: string; round: number }>(index, call);
          // A round which omitted the image points to the original confirmed run.
          if (prior?.value.runId === (panel.originalRunId ?? meta.runId) &&
              prior.value.round === panel.round && prior.value.digest === panel.digest) {
            mutations.push({ ...index, op: "delete", expectedVersion: prior.version });
          }
        }
        if (collection === DELIVERY_MEDIA && state !== "unknown") {
          mutations.push({ ...owner, op: "delete" });
        } else if (state === "pending" && cleanup && intent) {
          // A queued but never dispatched payload cannot be reconstructed after its cutoff.
          mutations.push({ ...owner, op: "put", value: { ...delivery, intent: { ...intent, lastState: "rejected" },
            state: "rejected", reasonCode: "details_expired" } });
        }
        if (mutations.length) await store.commit({ preconditions: [guard, owner], mutations }, call);
      }
    } while (cursor);
  }
}
