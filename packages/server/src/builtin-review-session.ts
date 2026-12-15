import { isBuiltinSessionCheckpoint, type BuiltinPiPackage, type BuiltinSessionCheckpoint } from "@aicr/agents";
import { contentHashOf, piPackageNameSchema, type ConfigSecretSealing } from "@aicr/core";
import { reviewCommitsSchema, reviewContextSchema, type AicrOutputState } from "@aicr/mcp-output";
import { MAX_REVIEW_API_SESSION_CAPSULE_BYTES, type createReviewApiSessionCheckpointStore, type ReviewApiRequestLease } from "@aicr/store";
import { z } from "zod";

import { readBuiltinSessionFile, writeBuiltinSessionFile } from "./builtin-session-files.js";
import type { ReviewRunMetrics } from "./review-orchestrator.js";

const count = z.int().nonnegative().optional();
const contextRequest = z.object({ path: z.string(), reason: z.string(),
  range: z.object({ start_line: z.int().positive().optional(), end_line: z.int().positive().optional() }).optional() });
const checkpointSchema = z.object({
  version: z.literal(1),
  binding: z.string(),
  session: z.object({ file: z.string(), leafId: z.string() }).refine(isBuiltinSessionCheckpoint),
  sessionJsonl: z.string(),
  nextAgentFollowUp: z.int().min(1).max(2),
  prompt: z.string().min(1),
  packages: z.array(z.strictObject({
    id: z.string().regex(/^[0-9a-f]{64}$/u), name: piPackageNameSchema, version: z.string().min(1), platform: z.string().min(1),
    resources: z.strictObject({ extensions: z.array(z.string()), skills: z.array(z.string()),
      prompts: z.array(z.string()), themes: z.array(z.string()) }).partial(),
  })).optional(),
  metrics: z.object({
    usage: z.object({ promptTokens: count, completionTokens: count, totalTokens: count, cachedPromptTokens: count,
      cacheCreationTokens: count }).optional(),
    usageSource: z.enum(["agent_stdout", "llm_gateway", "mixed"]).optional(),
    estimatedCostUsd: z.number().nonnegative().optional(), requestCount: count, retryCount: count, fallbackCount: count,
  }),
  fetchedContext: z.array(z.object({ path: z.string().optional(), content: z.string().optional(), error: z.string().optional() })).max(64),
  sourceReads: z.array(z.strictObject({ path: z.string(), first: z.int().positive(), last: z.int().positive() })).max(256).optional(),
  collector: z.object({
    contextRequests: z.array(contextRequest).max(256),
    attributionRequests: z.array(contextRequest).max(256).optional(),
    reviewDataRequests: z.array(z.discriminatedUnion("name", [
      z.object({ name: z.literal("aicr.get_review_commits"), input: reviewCommitsSchema }),
      z.object({ name: z.literal("aicr.get_review_context"), input: reviewContextSchema }),
    ])).max(256).optional(),
  }),
}).strict();

type Store = ReturnType<typeof createReviewApiSessionCheckpointStore>;
type Identity = Parameters<Store["recover"]>[0];
type Capture = {
  readonly nextAgentFollowUp: number;
  readonly prompt: string;
  readonly sourceReads?: readonly { path: string; first: number; last: number }[];
  readonly metrics: ReviewRunMetrics;
  readonly fetchedContext: readonly { readonly path?: string; readonly content?: string; readonly error?: string }[];
  readonly collector: Pick<AicrOutputState, "contextRequests" | "attributionRequests" | "reviewDataRequests">;
  readonly packages?: readonly BuiltinPiPackage[];
};
type Recovery = Capture & { readonly session: BuiltinSessionCheckpoint };

export interface BuiltinReviewSessionRecovery {
  restore(directory: string, binding: string | ((packages?: readonly BuiltinPiPackage[]) => Promise<string>)): Promise<Recovery | null>;
  save(directory: string, binding: string, session: BuiltinSessionCheckpoint, capture: Capture): Promise<boolean>;
}

export function createBuiltinReviewSessionRecovery(options: {
  readonly store: Store;
  readonly sealing?: ConfigSecretSealing;
  readonly identity: Identity;
  readonly sourceBinding: string;
  readonly lease: ReviewApiRequestLease;
  readonly checkCurrentGrant: () => Promise<void>;
}): BuiltinReviewSessionRecovery {
  const { store, sealing, identity, sourceBinding, lease, checkCurrentGrant } = options;
  const field = (fence: number, sequence: number) => `review-api/session/v1/${contentHashOf([
    identity.namespace, identity.requestId, identity.workspaceId, identity.runId, identity.snapshotId, sourceBinding, fence, sequence,
  ])}`;
  let sequence = 0;
  return {
    async restore(directory, binding) {
      await checkCurrentGrant();
      const checkpoint = await store.recover(identity, lease);
      if (!checkpoint) return null;
      const { capsule, fence } = checkpoint;
      if (!sealing?.isSealed(capsule) || Buffer.byteLength(capsule) > MAX_REVIEW_API_SESSION_CAPSULE_BYTES) {
        throw new Error("Invalid sealed review session checkpoint.");
      }
      const plaintext = sealing.open(capsule, field(fence, checkpoint.sequence));
      const pending = checkpointSchema.safeParse(JSON.parse(plaintext));
      if (!pending.success) throw new Error("Invalid saved review session checkpoint.");
      const expected = typeof binding === "string" ? binding : await binding(pending.data.packages);
      if (pending.data.binding !== expected) throw new Error("The saved review session does not match the active model and prompt.");
      const { version: _version, binding: _binding, sessionJsonl, ...continuation } = pending.data;
      await checkCurrentGrant();
      await writeBuiltinSessionFile(directory, continuation.session, sessionJsonl);
      sequence = checkpoint.sequence;
      // Optional fields decoded from JSON are either missing or validated values.
      return continuation as Recovery;
    },
    async save(directory, binding, session, capture) {
      if (!sealing) return false;
      const sessionJsonl = await readBuiltinSessionFile(directory, session);
      if (!sessionJsonl) return false;
      const pending = checkpointSchema.safeParse({ ...capture, version: 1, binding, session, sessionJsonl });
      if (!pending.success) return false;
      const nextSequence = sequence + 1;
      const capsule = sealing.seal(JSON.stringify(pending.data), field(lease.fence, nextSequence));
      if (Buffer.byteLength(capsule) > MAX_REVIEW_API_SESSION_CAPSULE_BYTES) return false;
      await checkCurrentGrant();
      if (!await store.save(identity, lease, { fence: lease.fence, sequence: nextSequence, capsule })) {
        throw new Error("Review session checkpoint lost its execution lease.");
      }
      sequence = nextSequence;
      return true;
    },
  };
}
