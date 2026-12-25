import { randomUUID } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

import type { SearchSnapshotKey, SearchSnapshotLeases } from "./types.js";

const COLLECTION = "tgrep_snapshot_leases";
const LEASE_MS = 60 * 60_000;

interface SnapshotReaders {
  readonly readers: Readonly<Record<string, number>>;
  readonly sealed?: boolean;
}

const empty: SnapshotReaders = { readers: {} };
const keyFor = (key: SearchSnapshotKey) => digestStructured([key.root, key.snapshot]);

/** A sealed snapshot cannot acquire readers while its directory is retired. */
export function createSearchSnapshotLeases(store: StateStore, makeCall: () => Call, now: () => number = Date.now): SearchSnapshotLeases {
  async function change<T>(key: string, mutate: (value: SnapshotReaders, at: number) => {
    readonly result: T; readonly write?: SnapshotReaders; readonly delete?: boolean;
  }): Promise<T> {
    const call = makeCall();
    const ref = { collection: COLLECTION, key };
    for (let attempt = 1; ; attempt++) {
      const row = await store.read<SnapshotReaders>(ref, call);
      const at = now();
      const current = row?.value ?? empty;
      const active = Object.fromEntries(Object.entries(current.readers).filter(([, expiry]) => expiry > at));
      const next = mutate({ ...current, readers: active }, at);
      if (!next.write && (!next.delete || !row)) return next.result;
      try {
        await store.commit({
          preconditions: [{ ...ref, expectedVersion: row?.version ?? null }],
          mutations: [next.write ? { ...ref, op: "put", value: next.write } : { ...ref, op: "delete" }],
        }, call);
        return next.result;
      } catch (error) {
        if (attempt >= 8 || !(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
  }

  return {
    async acquire(snapshot) {
      const key = keyFor(snapshot);
      const id = randomUUID();
      await change(key, (value, at) => {
        if (value.sealed) throw createSdkError(ErrorCode.Expired, "errors.tgrep_snapshot_retiring");
        return { result: undefined, write: { readers: { ...value.readers, [id]: at + LEASE_MS } } };
      });
      return {
        renew: () => change(key, (value, at) => value.readers[id] && !value.sealed
          ? { result: true, write: { readers: { ...value.readers, [id]: at + LEASE_MS } } } : { result: false }),
        release: () => change(key, (value) => {
          if (!value.readers[id] || value.sealed) return { result: undefined };
          const { [id]: _released, ...readers } = value.readers;
          return Object.keys(readers).length ? { result: undefined, write: { readers } } : { result: undefined, delete: true };
        }),
      };
    },
    async retire(snapshot, move) {
      const key = keyFor(snapshot);
      const sealed = await change(key, (value) => {
        if (Object.keys(value.readers).length) return { result: false };
        return value.sealed ? { result: true } : { result: true, write: { readers: {}, sealed: true } };
      });
      if (!sealed) return false;
      const moved = move();
      await change(key, (value) => ({ result: undefined, delete: value.sealed === true }));
      return moved;
    },
    async prune() {
      const { items } = await store.scan<SnapshotReaders>({ collection: COLLECTION, limit: 1024 }, makeCall());
      for (const { key } of items) await change(key, (value) => ({
        result: undefined, delete: !value.sealed && !Object.keys(value.readers).length,
      }));
    },
  };
}
