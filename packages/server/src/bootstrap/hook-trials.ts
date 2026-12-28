import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type {
  HookTrialBatch, HookTrialConfig, HookTrialDetail, HookTrialEndReason, HookTrialReport, HookTrialView,
} from "@aicr/plugin-sdk/browser";
import { hookTrialConfigSchema } from "@aicr/plugin-sdk/contracts/hook-trials";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateCommit, StateMutation, StatePrecondition, StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { TimelineRunMeta } from "@aicr/runtime";

import { candidateRunner, capture, compareCandidate, gapDetail, type Capture, type HookTrialObservation } from "./hook-trials-policy.js";
import { comparable, earlier, factFor, trialReport, type TrialFact, type TrialRun } from "./hook-trials-report.js";

export type { HookTrialObservation } from "./hook-trials-policy.js";
export const HOOK_TRIAL_DETAILS = "review_hook_trial_detail";
const HEAD = "review_hook_trial_head";
const SAMPLES = "review_hook_trial_sample";
const REPORTS = "review_hook_trial_report";
const RETENTION = 60 * 86_400_000;
const TIMELINE = "timeline_run_meta";
const headKey = (workspace: string) => ({ collection: HEAD, key: digestStructured(workspace) });
const prefix = (workspace: string, batchId: string) => digestStructured(workspace) + ":" + batchId;
const reportKey = (workspace: string, batchId: string) => ({ collection: REPORTS, key: prefix(workspace, batchId) });
const sampleKey = (workspace: string, batchId: string, runId: string) =>
  ({ collection: SAMPLES, key: prefix(workspace, batchId) + ":" + digestStructured(runId) });

interface Active {
  readonly batch: HookTrialBatch;
  readonly rules: HookTrialConfig["rules"];
  readonly owner: Principal;
  readonly stop?: { reason: HookTrialEndReason; at: number };
}
interface Head {
  readonly workspace: string;
  readonly latest: string;
  readonly active?: Active;
}
interface Details {
  readonly workspace: string;
  readonly batchId: string;
  readonly runId: string;
  readonly entries: { detail: HookTrialDetail; fact: TrialFact }[];
}
interface Options {
  readonly store: StateStore;
  readonly now: () => number;
  readonly revision: (workspaceUid: string) => string;
  readonly authorized: (workspaceUid: string, owner: Principal, call: Call) => Promise<boolean>;
}

function workspaceOf(call: Call): string {
  if (!call.scope.workspaceUid) throw createSdkError(ErrorCode.Denied, "errors.hook_trial_workspace");
  return call.scope.workspaceUid;
}

function workerCall(workspace: string): Call {
  const deadlineMs = Date.now() + 10_000;
  const signal = AbortSignal.timeout(10_000);
  const id = randomUUID();
  return {
    scope: { workspaceId: workspace, workspaceUid: workspace, instanceId: "hook-trials", generation: "trial", signal, deadlineMs },
    callId: id, logicalCallId: id, operationId: id, attemptId: id, fence: 0, signal, deadlineMs, permissionHandle: "hook-trials",
  };
}

const actor = (owner: Principal) => owner.domain + ":" + owner.externalId;
const conflict = (err: unknown) => err instanceof SdkError && err.code === ErrorCode.Conflict;
const configOf = ({ batch, rules }: Active): HookTrialConfig => ({ ...batch, rules });
const policyDigest = ({ candidateVersion, operations, channels, rules }: HookTrialConfig) =>
  digestStructured([candidateVersion, operations, channels, rules]);
const visible = (meta: TimelineRunMeta | undefined, workspace: string, now: number) =>
  meta?.workspaceUid === workspace && meta.purgedAt === undefined && now < (meta.expiresAt ?? meta.expiresBy ?? Infinity);

async function retry<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await work(); }
    catch (err) {
      if (!conflict(err) || i >= 5) throw err;
      await delay(1 << i);
    }
  }
}

function inScope(item: Capture, batch: HookTrialBatch) {
  return batch.operations.includes(item.operation) &&
    (!item.channel || !batch.channels.length || batch.channels.includes(item.channel));
}

function progress(run: TrialRun, item: Capture, batch: HookTrialBatch) {
  const selected = batch.operations;
  if (item.operation === "result.validate") {
    if (!item.ok || selected.every((op) => op === "result.validate")) run.done = true;
  } else if (item.operation === "result.commit") {
    if (!item.ok || !selected.some((op) => op.startsWith("delivery."))) run.done = true;
    if (item.targetCount !== undefined) run.targetCount = item.targetCount;
  } else {
    // Uploads and follow-up images belong to one destination. A confirmed
    // upload or a message with an image queued is not the target's last step.
    const terminal = item.part !== "upload" && !item.pendingImage &&
      (item.operation === "delivery.prepare" ? !item.ok : !item.uncertain || !selected.includes("delivery.reconcile"));
    if (terminal && !run.finishedTargets.includes(item.target)) run.finishedTargets.push(item.target);
  }
  if (run.targetCount !== undefined && run.finishedTargets.length >= run.targetCount) run.done = true;
}

function publicBatch(report: HookTrialReport): HookTrialBatch {
  const { totals: _totals, rows: _rows, completed: _completed, partial: _partial, uncompared: _uncompared,
    final: _final, schemaVersion: _schemaVersion, ...batch } = report;
  return batch;
}

export function configureHookTrials({ store, now, revision, authorized }: Options) {
  // A non-selected run can never be sampled later. Only cache known local
  // admissions; another process always checks the persisted sample marker.
  const excluded = new Set<string>();
  function skip(runId: string) {
    if (excluded.size >= 2048) excluded.delete(excluded.values().next().value!);
    excluded.add(runId);
  }
  async function readHead(workspace: string, call: Call) {
    return store.read<Head>(headKey(workspace), call);
  }

  async function samples(batch: HookTrialBatch, call: Call) {
    return (await store.scan<TrialRun>({
      collection: SAMPLES, prefix: prefix(batch.workspaceUid, batch.batchId) + ":", limit: batch.maxReviews,
    }, call)).items;
  }

  async function ended(active: Active, call: Call): Promise<HookTrialEndReason | undefined> {
    const { batch, owner } = active;
    if (active.stop) return active.stop.reason;
    if (now() >= batch.deadlineAt) return "expired";
    if (batch.revision !== revision(batch.workspaceUid) || batch.candidateDigest !== policyDigest(configOf(active))) {
      return "version_changed";
    }
    if (!(await authorized(batch.workspaceUid, owner, call))) return "revoked";
    if (now() >= batch.deadlineAt) return "expired";
    if (batch.revision !== revision(batch.workspaceUid)) return "version_changed";
    return undefined;
  }

  // Closing the batch and deleting all its samples share one transaction.
  // The per-sample versions catch concurrent writes between scan and commit.
  async function close(workspace: string, batchId: string, call: Call, stoppedBy?: string) {
    await retry(async () => {
      const head = await readHead(workspace, call);
      const active = head?.value.active;
      if (!head || !active || active.batch.batchId !== batchId) return;
      const { batch } = active;
      let reason = await ended(active, call);
      if (!reason && stoppedBy) reason = "stopped";
      if (!reason && batch.sampled < batch.maxReviews) return;
      const rows = await samples(batch, call);
      if (rows.length !== batch.sampled) throw createSdkError(ErrorCode.Conflict, "errors.hook_trial_sample_conflict");
      if (!reason && rows.some((row) => !row.value.done)) return;
      const report = trialReport({
        ...batch, endReason: reason ?? "completed", endedAt: reason === "expired" ? batch.deadlineAt : active.stop?.at ?? now(),
        endedBy: stoppedBy ?? "host",
      }, rows.map((row) => row.value));
      await store.commit({ preconditions: [], mutations: [
        { ...headKey(workspace), op: "put", expectedVersion: head.version, value: { workspace, latest: batchId } },
        { ...reportKey(workspace, batchId), op: "put", expectedVersion: null, value: report },
        ...rows.map(({ key, version }) => ({ collection: SAMPLES, key, op: "delete" as const, expectedVersion: version })),
      ] }, call);
    });
  }

  async function start(payload: unknown, principal: Principal, call: Call) {
    const workspace = workspaceOf(call);
    if (!(await authorized(workspace, principal, call))) throw createSdkError(ErrorCode.Denied, "errors.hook_trial_denied");
    const parsed = hookTrialConfigSchema.safeParse(payload);
    const startedAt = now();
    if (!parsed.success || parsed.data.deadlineAt <= startedAt || parsed.data.deadlineAt > startedAt + 30 * 86_400_000) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.hook_trial_invalid");
    }
    const config = parsed.data;
    candidateRunner(config, workspace); // Reject dependency cycles before a batch can become visible.
    const previous = await readHead(workspace, call);
    if (previous?.value.active) await close(workspace, previous.value.latest, call);
    const head = await readHead(workspace, call);
    if (head?.value.active) throw createSdkError(ErrorCode.Conflict, "errors.hook_trial_active");
    const batchId = String(Number.MAX_SAFE_INTEGER - startedAt).padStart(16, "0") + "-" + randomUUID();
    const { rules, ...scope } = config;
    const batch: HookTrialBatch = {
      ...scope, batchId, workspaceUid: workspace, revision: revision(workspace), candidateDigest: policyDigest(config),
      startedBy: actor(principal), startedAt, eligible: 0, sampled: 0, skipped: 0,
    };
    const { domain, externalId, authStrength, scopes, expiresAt } = principal;
    const owner: Principal = { domain, externalId, authStrength, scopes, ...(expiresAt !== undefined && { expiresAt }) };
    const value: Head = { workspace, latest: batchId, active: { owner, batch, rules } };
    await store.commit({ preconditions: [], mutations: [
      { ...headKey(workspace), op: "put", expectedVersion: head?.version ?? null, value },
    ] }, call);
    return view(call, batchId);
  }

  async function stop(batchId: string, principal: Principal, call: Call) {
    const workspace = workspaceOf(call);
    if (!(await authorized(workspace, principal, call))) throw createSdkError(ErrorCode.Denied, "errors.hook_trial_denied");
    await close(workspace, batchId, call, actor(principal));
    return view(call, batchId);
  }

  async function commitAdmission(runId: string, change: StateCommit, call: Call): Promise<void> {
    const workspace = workspaceOf(call);
    let contested: string | undefined;
    for (let i = 0; i < 4; i++) {
      let head: StateRow<Head> | null;
      try {
        head = await readHead(workspace, call);
      } catch {
        break; // Unavailable trial metadata must never prevent a formal admission.
      }
      const active = head?.value.active;
      const mutations: StateMutation[] = [];
      // Failure to check authorization excludes this sample. Only an explicit
      // denial can permanently stop the trial for all subsequent reviews.
      const reason = active && await ended(active, call).catch(() => "unavailable" as const);
      if (reason === "unavailable") break;
      let selected = false;
      if (active && reason && !active.stop) {
        // Latch revocation and version changes even if the next periodic
        // sweep happens after the principal is granted access again.
        mutations.push({ ...headKey(workspace), op: "put", value: {
          ...head!.value, active: { ...active, stop: { reason, at: now() } },
        } });
      } else if (active && !reason) {
        const { batch } = active;
        const chosen = parseInt(digestStructured([workspace, batch.batchId, runId]).slice(0, 12), 16) / 2 ** 48 < batch.sampleRate;
        const skipped = contested === batch.batchId;
        const hit = !skipped && chosen && batch.sampled < batch.maxReviews;
        if (hit) {
          selected = true;
          const value: TrialRun = { candidateDigest: batch.candidateDigest, done: false, facts: [], finishedTargets: [] };
          mutations.push({ ...sampleKey(workspace, batch.batchId, runId), op: "put", value, expectedVersion: null });
        }
        if (batch.sampled < batch.maxReviews || skipped) {
          const next = { ...batch, eligible: batch.eligible + 1, sampled: batch.sampled + Number(hit), skipped: batch.skipped + Number(skipped) };
          mutations.push({ ...headKey(workspace), op: "put", value: { ...head!.value, active: { ...active, batch: next } } });
        }
      }
      try {
        await store.commit({
          ...change,
          preconditions: [...change.preconditions, { ...headKey(workspace), expectedVersion: head?.version ?? null }],
          mutations: [...change.mutations, ...mutations],
        }, call);
        if (!selected) skip(runId);
        return;
      } catch (err) {
        // Only a proven trial-head CAS loss is safe to retry. Never replay a
        // business conflict or an uncertain response from a committed write.
        if (!(err instanceof SdkError && err.code === ErrorCode.Conflict && err.args.collection === HEAD)) throw err;
        contested = active?.batch.batchId;
      }
    }
    await store.commit(change, call);
  }

  async function consume(workspace: string, item: Capture, overflow: boolean, fence: number) {
    const call = workerCall(workspace);
    const head = await readHead(workspace, call);
    const active = head?.value.active;
    if (!active) return;
    const { batch } = active;
    const key = sampleKey(workspace, batch.batchId, item.runId);
    const sample = await store.read<TrialRun>(key, call);
    if (!sample || sample.value.candidateDigest !== batch.candidateDigest) return;
    if (await ended(active, call)) return close(workspace, batch.batchId, call);

    const selected = inScope(item, batch);
    const id = digestStructured(item.operationId);
    const detail = !selected ? undefined : overflow ? gapDetail(item, "queue_full") :
      await compareCandidate(item, configOf(active), workspace).catch(() => gapDetail(item, "failed"));
    const fact = detail && { ...factFor(id, item.target, detail, item.parentId && digestStructured(item.parentId)), fence,
      ...(item.startedAt !== undefined && { startedAt: item.startedAt }) };
    const finished = await retry(async () => {
      const current = await readHead(workspace, call);
      const live = current?.value.active;
      if (!current || !live || live.batch.batchId !== batch.batchId || await ended(live, call)) return;
      const row = await store.read<TrialRun>(key, call);
      if (!row) return;
      const run = row.value;
      if (fact) {
        const index = run.facts.findIndex((prior) => prior.id === id);
        if (index < 0) run.facts.push(fact);
        else if (earlier(fact, run.facts[index]!)) run.facts[index] = fact;
      }
      const done = run.done;
      progress(run, item, batch);
      const mutations: StateMutation[] = [{ ...key, op: "put", value: run, expectedVersion: row.version }];
      // Settlement deletes all sample rows using their versions in one
      // transaction. A sample CAS therefore fences closure. A head CAS here
      // would also race unrelated admissions and lose otherwise valid facts.
      const preconditions: StatePrecondition[] = [];
      if (detail && fact && !overflow) {
        const timeline = { collection: TIMELINE, key: item.runId };
        const meta = await store.read<TimelineRunMeta>(timeline, call);
        if (meta && visible(meta.value, workspace, now())) {
          const ref = { collection: HOOK_TRIAL_DETAILS, key: item.runId + ":" + batch.batchId };
          const previous = await store.read<Details>(ref, call);
          const entries = previous?.value.entries ?? [];
          if (entries.length < 192 && !entries.some((entry) =>
            entry.detail.operationId === detail.operationId && entry.detail.attemptId === detail.attemptId)) {
            entries.push({ detail, fact });
            preconditions.push({ ...timeline, expectedVersion: meta.version });
            const value: Details = { workspace, runId: item.runId, batchId: batch.batchId, entries };
            mutations.push({ ...ref, op: "put", value, expectedVersion: previous?.version ?? null });
          }
        }
      }
      await store.commit({ preconditions, mutations }, call);
      return !done && run.done;
    });
    if (finished && batch.sampled >= batch.maxReviews) await close(workspace, batch.batchId, call);
  }

  // Serial per run, two independent workers across runs. A full queue
  // retains only compact gap markers, never additional candidate inputs.
  const pending: { workspace: string; item: Capture; overflow: boolean; fence: number }[] = [];
  const running = new Set<string>();
  const waiting = new Set<() => void>();
  function dispatch() {
    while (running.size < 2) {
      const index = pending.findIndex(({ item }) => !running.has(item.runId));
      if (index < 0) break;
      const { workspace, item, overflow, fence } = pending.splice(index, 1)[0]!;
      running.add(item.runId);
      setImmediate(() => {
        void consume(workspace, item, overflow, fence).catch(() => {
          // Failed telemetry cannot affect a formal request. Unfinished
          // samples remain visible as coverage gaps when the batch closes.
        }).finally(() => {
          running.delete(item.runId);
          dispatch();
        });
      });
    }
    if (!running.size && !pending.length) {
      for (const done of waiting) done();
      waiting.clear();
    }
  }

  function observe(observation: HookTrialObservation, call: Call): void {
    const workspace = call.scope.workspaceUid;
    if (!workspace || excluded.has(observation.input.runId) || pending.length >= 128) return;
    const item = capture(observation);
    const overflow = pending.length >= 64;
    pending.push({ workspace, fence: call.fence, item: overflow ? {
      ...item, original: { findingCount: 0, coverageGapCount: 0 }, formalLimits: {}, chain: [],
    } : item, overflow });
    dispatch();
  }

  function flush(): Promise<void> {
    if (!running.size && !pending.length) return Promise.resolve();
    return new Promise<void>((resolve) => waiting.add(resolve));
  }

  let headCursor: string | undefined;
  let reportCursor: string | undefined;
  let nextPurge = 0;
  async function sweep(call: Call) {
    for (let pageNo = 0; pageNo < 4; pageNo++) {
      const page = await store.scan<Head>({ collection: HEAD, limit: 128, ...(headCursor && { cursor: headCursor }) }, call);
      for (const { value } of page.items) {
        if (value.active) await close(value.workspace, value.latest, workerCall(value.workspace));
      }
      headCursor = page.next;
      if (!headCursor) break;
    }
    const cutoff = now() - RETENTION;
    if (now() < nextPurge) return;
    // Keep the small head as a generation fence. Run-scoped details are
    // independently removed by the timeline's earlier retention cutoff.
    for (let pageNo = 0; pageNo < 4; pageNo++) {
      const page = await store.scan<HookTrialReport>({
        collection: REPORTS, limit: 128, ...(reportCursor && { cursor: reportCursor }),
      }, call);
      const mutations = page.items.filter(({ value }) => (value.endedAt ?? Infinity) <= cutoff)
        .map(({ key, version }) => ({ collection: REPORTS, key, op: "delete" as const, expectedVersion: version }));
      if (mutations.length) {
        try { await store.commit({ preconditions: [], mutations }, call); }
        catch (error) { if (!conflict(error)) throw error; }
      }
      reportCursor = page.next;
      if (!reportCursor) {
        nextPurge = now() + 3_600_000;
        break;
      }
    }
  }

  async function* detailRows(call: Call, runId?: string) {
    let cursor: string | undefined;
    for (let i = 0; i < 32; i++) {
      const page = await store.scan<Details>({
        collection: HOOK_TRIAL_DETAILS, ...(runId && { prefix: runId + ":" }), limit: 64, ...(cursor && { cursor }),
      }, call);
      yield* page.items;
      if (!page.next) return;
      cursor = page.next;
    }
  }

  async function view(
    call: Call, requested?: string, canReadRun?: (runId: string) => Promise<boolean>, runId?: string,
  ): Promise<HookTrialView> {
    const workspace = workspaceOf(call);
    let head = await readHead(workspace, call);
    if (head?.value.active) {
      await close(workspace, head.value.latest, call);
      head = await readHead(workspace, call);
    }
    const history = (await store.scan<HookTrialReport>({
      collection: REPORTS, prefix: digestStructured(workspace) + ":", limit: 20,
    }, call)).items.filter(({ value }) => (value.endedAt ?? 0) > now() - RETENTION).map(({ value }) => publicBatch(value));
    const active = head?.value.active?.batch;
    const details: HookTrialDetail[] = [];
    let selected = requested ?? head?.value.latest;
    if (canReadRun && selected) {
      let checked = 0;
      for await (const { value } of detailRows(call, runId)) {
        if (value.workspace !== workspace || (runId && value.runId !== runId)) continue;
        if ((!runId || requested) && value.batchId !== selected) continue;
        if (++checked > 64 || details.length >= 256) break;
        const meta = await store.read<TimelineRunMeta>({ collection: TIMELINE, key: value.runId }, call);
        if (!visible(meta?.value, workspace, now()) || !(await canReadRun(value.runId).catch(() => false))) continue;
        selected = value.batchId;
        const first = new Map<string, TrialFact>();
        for (const { fact } of value.entries) {
          const prior = first.get(fact.id);
          if (!prior || earlier(fact, prior)) first.set(fact.id, fact);
        }
        const unavailable = new Set(comparable([...first.values()]).filter((fact) => fact.gap === "unpredictable").map((fact) => fact.id));
        const ordered = value.entries.sort(({ fact: left }, { fact: right }) =>
          earlier(left, right) ? -1 : earlier(right, left) ? 1 : 0);
        for (const { fact, detail } of ordered) {
          if (details.length >= 256) break;
          if (unavailable.has(fact.id)) {
            const { candidateLimits: _limits, firstDifference: _diff, ...rest } = detail;
            details.push({ ...rest, candidate: null, decision: "incomparable", gap: "unpredictable" });
          } else details.push(detail);
        }
      }
    }
    let report: HookTrialReport | undefined;
    if (selected && active?.batchId === selected) {
      const rows = await samples(active, call);
      if (rows.length === active.sampled) report = trialReport(active, rows.map(({ value }) => value));
    }
    if (selected && !report) report = (await store.read<HookTrialReport>(reportKey(workspace, selected), call))?.value;
    if (!report || report.endedAt !== undefined && report.endedAt <= now() - RETENTION) {
      return { ...(active && { active }), details: [], history };
    }
    return { ...(active && { active }), ...(report && { report }), details, history };
  }

  return { start, stop, commitAdmission, observe, view, sweep, flush };
}
