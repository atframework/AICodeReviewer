import { createHash } from "node:crypto";

import { z } from "zod";

import type { ConfigStore } from "@aicr/core";

const minuteMs = 60_000;
const ingressShards = 64;
const addressesPerShard = 64;
const attempts = 8;

const windowState = z.strictObject({
  minute: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  subjects: z.record(z.string().regex(/^[a-f0-9]{64}$/u), z.number().int().positive()),
});

const defaultLimits = { address: 240, principal: 60, workspace: 180 };

export interface ReviewApiRateLimiter {
  /** `null` admits the operation, otherwise the value is Retry-After seconds. */
  entrance(address: string): Promise<number | null>;
  workspace(workspace: string, principal: string): Promise<number | null>;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A shared, bounded window using the ConfigStore's existing atomic CAS. */
export function createReviewApiRateLimiter(
  store: ConfigStore,
  namespace: string,
  limits = defaultLimits,
): ReviewApiRateLimiter {
  const consume = async (key: string, subject: string, subjectLimit: number, totalLimit: number, subjectsLimit: number) => {
    const clock = await store.currentTime?.();
    const now = Math.floor(clock ?? Number.NaN);
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Review API rate limit backend clock is unavailable.");
    const minute = Math.floor(now / minuteMs);
    const retryAfter = Math.max(1, Math.ceil(((minute + 1) * minuteMs - now) / 1000));
    for (let attempt = 0; attempt < attempts; attempt++) {
      const record = await store.readRuntimeState(namespace, key);
      const saved = record === null ? undefined : windowState.parse(record.value);
      if (saved && saved.minute > minute) throw new Error("Review API rate limit backend clock moved backwards.");
      const state = saved?.minute === minute ? saved : { minute, total: 0, subjects: {} };
      const count = state.subjects[subject] ?? 0;
      if (state.total >= totalLimit || count >= subjectLimit ||
          (count === 0 && Object.keys(state.subjects).length >= subjectsLimit)) return retryAfter;
      const updated = await store.writeRuntimeState({ namespace, key, expectedVersion: record?.version ?? null,
        snapshotId: null, now, value: { minute, total: state.total + 1, subjects: { ...state.subjects, [subject]: count + 1 } } });
      if (updated !== null) return null;
    }
    throw new Error("Review API rate limit backend contention limit was reached.");
  };
  return {
    entrance(address) {
      const subject = digest(address);
      const shard = Number.parseInt(subject.slice(0, 2), 16) % ingressShards;
      return consume(`review-api-rate:ip:${shard}`, subject, limits.address, Number.POSITIVE_INFINITY, addressesPerShard);
    },
    async workspace(workspace, principal) {
      const subject = digest(principal);
      const shard = Number.parseInt(subject.slice(0, 2), 16) % ingressShards;
      const principalRetry = await consume(`review-api-rate:principal:${shard}`, subject, limits.principal, Number.POSITIVE_INFINITY, 1024);
      if (principalRetry !== null) return principalRetry;
      const workspaceKey = digest(workspace);
      return consume(`review-api-rate:workspace:${workspaceKey}`, workspaceKey, limits.workspace, limits.workspace, 1);
    },
  };
}
