import {
  createSdkError, digestStructured, ErrorCode, SdkError, type Call, type InstanceId, type WorkspaceId, type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { readSourceAdmission, type ReviewPipeline, type ReviewRunRecord } from "@aicr/review";
import type { PluginPlatformConfig } from "@aicr/runtime";

import type { IngressEventReport } from "../http/plugin-http-router.js";
import type { configureRevisionSources } from "./revision-sources.js";

type Binding = NonNullable<PluginPlatformConfig["plugin_platform"]["workspaces"][string]["p4_repositories"]>[string];
type Sources = Pick<ReturnType<typeof configureRevisionSources>, "submittedChanges">;

export function outsideP4View(error: unknown) {
  return error instanceof SdkError && error.messageKey === "errors.vcs_p4_outside_view";
}

export interface P4PollState {
  at: number;
  lastSuccess?: number;
  waitingSince?: number;
  heldThrough?: number;
  latest?: number;
  cursor?: number;
  reason?: string;
  discovered: number;
  reviewed: number;
  filtered: number;
  cycles: number;
  history: { change: number; status: "baseline" | "existing" | "accepted" | "outside_view"; runId?: string }[];
}

export function pollWarning(state: P4PollState | undefined, interval: number, now: number, configuredAt: number): string | undefined {
  if (!interval) return;
  if (state?.reason) return state.reason;
  // A missing first checkpoint can also mean the worker never ran.
  if (now - (state?.at ?? configuredAt) > (interval * 2 + 60) * 1000) return "errors.p4_poll_stale";
  if (state?.waitingSince !== undefined && now - state.waitingSince >= interval * 3_000) return "errors.p4_poll_stalled";
}

export function pollKey(workspace: string, repo: string, binding: Binding) {
  const { polling: _polling, ...source } = binding;
  return { collection: "p4_review_poll", key: digestStructured([workspace, repo, source]) };
}

/** Keep the first-check grace period for each continuously enabled source. */
export function pollActivations(config: PluginPlatformConfig | undefined, at: number, previous?: ReadonlyMap<string, number>) {
  const active = new Map<string, number>();
  for (const [workspace, ws] of Object.entries(config?.plugin_platform.workspaces ?? {})) {
    for (const [repo, binding] of Object.entries(ws.p4_repositories ?? {})) {
      if (!binding.polling) continue;
      const { key } = pollKey(workspace, repo, binding);
      active.set(key, previous?.get(key) ?? at);
    }
  }
  return active;
}

async function priorAdmission(store: StateStore, intent: ReviewIntent, call: Call) {
  const prior = await readSourceAdmission(store, intent.workspaceId as WorkspaceUid, intent, call);
  if (!prior) return;
  const run = await store.read<ReviewRunRecord>({ collection: "review_run", key: prior.value.runId }, call);
  if (!run || run.value.workspaceUid !== intent.workspaceId || run.value.intent.repositoryId !== intent.repositoryId ||
      run.value.revisions.headRevision !== intent.headRef || run.value.revisions.kind !== "p4") {
    throw createSdkError(ErrorCode.Conflict, "errors.p4_poll_identity_conflict");
  }
  return run.value;
}

// If a late change-commit hook follows a recovered submission, its raw envelope
// differs from the poller's. Only the identical, already pinned CL is a receipt.
export async function recoveredP4Run(store: StateStore, intent: ReviewIntent, call: Call) {
  if (intent.sourceInstanceId !== "p4-hook" || intent.action !== "review" || intent.operationId || intent.baseRef ||
      intent.headRef !== "@" + intent.targetId) return;
  const prior = await priorAdmission(store, intent, call);
  if (prior?.intent.operator?.domain === "p4-poll") return prior.runId;
}

export async function pollP4(input: {
  store: StateStore; vcs: Sources; pipeline: Pick<ReviewPipeline, "submitReview">;
  workspace: string; repo: string; binding: Binding; now: () => number;
  active: () => boolean; record: (event: IngressEventReport) => Promise<void>;
}, system: Call) {
  const { store, workspace, repo, binding, vcs, now } = input;
  const polling = binding.polling;
  if (!polling || !input.active()) return;
  const workspaceId = workspace as WorkspaceId;
  const workspaceUid = workspace as WorkspaceUid;
  const instanceId = "p4-hook" as InstanceId;
  const signal = AbortSignal.any([system.signal, AbortSignal.timeout(30_000)]);
  const call = { ...system, signal, scope: { ...system.scope, signal, workspaceId, workspaceUid, instanceId } };
  const ref = pollKey(workspace, repo, binding);
  const row = await store.read<P4PollState>(ref, call);
  const at = now();
  if (row && at >= row.value.at && at - row.value.at < polling.interval_seconds * 1000) return;
  const state: P4PollState = row ? { ...row.value, at, history: [...row.value.history] }
    : { at, cycles: 0, history: [], discovered: 0, reviewed: 0, filtered: 0 };
  state.cycles++;
  delete state.reason;
  try {
    const [latest] = await vcs.submittedChanges(repo, undefined, 1, call);
    state.latest = latest ?? 0;
    if (state.cursor === undefined) {
      // Initial deployment follows the current head unless an operator specified
      // a bounded historical starting point. Config reloads never rewind a cursor.
      state.cursor = polling.start_after ?? state.latest;
      if (polling.start_after === undefined && latest) state.history.push({ change: latest, status: "baseline" });
    }
    if (state.cursor > state.latest) throw createSdkError(ErrorCode.Conflict, "errors.p4_poll_cursor_ahead");
    const changes = state.latest > state.cursor ? await vcs.submittedChanges(repo, state.cursor, 21, call) : [];
    if (state.latest > state.cursor && !changes.length) throw createSdkError(ErrorCode.Conflict, "errors.p4_poll_range_missing");
    // Large backlogs require an explicit upper CL, never a cursor reset.
    if (changes.length > 20) state.heldThrough ??= state.latest;
    for (const change of changes.slice(0, 4)) {
      if (change > state.latest) break;
      if (state.heldThrough !== undefined &&
          (!polling.catch_up_through || polling.catch_up_through > state.latest || change > polling.catch_up_through)) {
        throw createSdkError(ErrorCode.Denied, "errors.p4_poll_backlog_limit");
      }
      const head = "@" + change;
      const principal = { domain: "p4-poll", externalId: instanceId, authStrength: "token" as const,
        scopes: ["review:create", "workspace:" + workspace] };
      const intent: ReviewIntent = {
        workspaceId, repositoryId: repo, sourceInstanceId: instanceId, sourceEventId: "p4:" + change + ":committed",
        targetKind: "commit", targetId: String(change), action: "review", headRef: head,
        operator: principal, payloadDigest: digestStructured([workspace, repo, head]),
      };
      let run = await priorAdmission(store, intent, call);
      let status: "accepted" | "existing" = "existing";
      if (!run) {
        if (!input.active()) return;
        const accepted = await input.pipeline.submitReview({ workspaceUid, principal, intent, targetRef: { head }, ingress: call })
          .catch((error: unknown) => { if (!outsideP4View(error)) throw error; });
        run = accepted?.run;
        if (accepted && !accepted.deduplicated) status = "accepted";
      }
      const result: P4PollState["history"][number] = run ? { change, status, runId: run.runId } : { change, status: "outside_view" };
      // Admission and the Admin event are separate writes. After losing a
      // checkpoint, repair the same event without resubmitting the review.
      if (run?.intent.operator?.domain === "p4-poll") await input.record({
        at: run.createdAt, workspaceId, instanceId, contributionId: "p4" as IngressEventReport["contributionId"],
        method: "POLL", path: "p4 changes", repositoryId: repo, eventType: "commit:review", runId: run.runId,
        status: "accepted", httpStatus: 202, durationMs: now() - at,
      });
      state.discovered++;
      if (result.runId) state.reviewed++;
      else state.filtered++;
      state.history = [result, ...state.history].slice(0, 64);
      state.cursor = change;
      if (state.heldThrough !== undefined && change >= state.heldThrough) {
        delete state.heldThrough;
        break;
      }
    }
    state.lastSuccess = now();
  } catch (error) {
    state.reason = error instanceof SdkError ? error.messageKey : "errors.p4_poll_failed";
  }
  if ((state.latest ?? 0) > (state.cursor ?? 0) && row?.value.cursor === state.cursor) state.waitingSince ??= at;
  else delete state.waitingSince;
  if (!input.active()) return;
  // Once admission commits its source key, a restart before this checkpoint
  // reuses that receipt. Competing workers cannot overwrite a newer cursor.
  await store.commit({
    preconditions: [{ ...ref, expectedVersion: row?.version ?? null }],
    mutations: [{ ...ref, op: "put", value: state }],
  }, system);
}
