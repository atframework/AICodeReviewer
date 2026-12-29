import { createRequire } from "node:module";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type {
  AdminAuditEntry, AdminAuditInput, AdminDiagnosticsPage, AdminDiagnosticsQuery, AdminIssueAnalysis, AdminIssueCard,
  AdminIssueDisposition, AdminIssueLookup, AdminIssueSignal, AdminIssueStatus, AdminIssueSummary, AdminIssueUpdate,
} from "@aicr/plugin-sdk/browser";
import type { StateMutation, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { redactSecrets } from "@aicr/runtime";
import { assessIssue, diagnosisHold, manualReview, type DiagnosisPolicy } from "./issue-workflow.js";

export const appVersion = (createRequire(import.meta.url)("../../package.json") as { version: string }).version;
export const CARDS = "admin_issue_cards";
const SIGNALS = "admin_issue_events";
const AUDIT = "admin_audit_events";
const categories = ["agent", "model", "tool", "delivery", "loop_guard", "interruption", "queue"];
const auditTypes = ["auth", "timeline", "config", "improvement", "feedback", "knowledge"];
const statuses: Record<AdminIssueUpdate["action"], AdminIssueStatus | null> = {
  resolve: "resolved", withdraw: "withdrawn", close: "closed", reopen: "open", observe: "observing",
  reply: null, task: null, recheck: null, repair: null,
};

const guidance = ["code_fix", "verify_recovery", "check_receipt", "retry_later", "no_action"] as const;

function invalid(): never {
  throw createSdkError(ErrorCode.InvalidContract, "errors.diagnostics_invalid");
}

function denied(): never {
  throw createSdkError(ErrorCode.Denied, "errors.diagnostics_workspace_denied");
}

function clean(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) invalid();
  return redactSecrets(value.trim()).redacted
    .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*\S+/giu, "[REDACTED]")
    .replace(/(?:https?|ssh):\/\/\S+/giu, "[URL]");
}

function identifier(value: unknown): string {
  const code = clean(value, 160);
  return /^[\w.:/@+-]+$/u.test(code) ? code : invalid();
}

export function cleanAnalysis(result: AdminIssueAnalysis): AdminIssueAnalysis {
  return { ...result, ...(result.note && { note: clean(result.note, 1024).slice(0, 1024) }),
    ...(result.nextStep && { nextStep: clean(result.nextStep, 1024).slice(0, 1024) }) };
}

// Compare numeric components numerically, and prerelease identifiers according
// to SemVer. Build metadata does not turn a late event into a regression.
function version(value: unknown): string {
  if (typeof value !== "string" || value.length > 96 ||
      !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/u.test(value)) invalid();
  return value.replace(/^v/u, "");
}

function newer(incoming: string, verified: string): boolean {
  const parts = (s: string) => s.split("+")[0]!.replace("-", ".").split(".");
  const a = parts(incoming);
  const b = parts(verified);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left === undefined) return i === 3;
    if (right === undefined) return i !== 3;
    const numeric = /^\d+$/u;
    if (numeric.test(left) && numeric.test(right)) return BigInt(left) > BigInt(right);
    if (numeric.test(left) !== numeric.test(right)) return !numeric.test(left);
    return left > right;
  }
  return false;
}

const partition = (workspaceUid: string) => digestStructured(workspaceUid).slice(0, 24) + "-";
const conflict = (error: unknown) => error instanceof SdkError && error.code === ErrorCode.Conflict;
const distinct = (items: readonly string[] = [], id?: string) =>
  id ? [id, ...items.filter((value) => value !== id)].slice(0, 100) : items;

export function auditMutation(input: AdminAuditInput, at: number, operation: string): StateMutation {
  const { workspaceUid, type } = input;
  if (!workspaceUid || !auditTypes.includes(type) || !Number.isSafeInteger(at) || at < 0) invalid();
  const action = identifier(input.action);
  const actor = clean(input.actor);
  const target = input.target ? clean(input.target, 512) : undefined;
  const eventId = partition(workspaceUid) + digestStructured([type, input.eventId ?? [operation, actor, action, target]]);
  const value: AdminAuditEntry = { eventId, workspaceUid, actor, type, action, at, ...(target ? { target } : {}) };
  return { collection: AUDIT, op: "put", key: eventId, value, expectedVersion: null };
}

function visible(query: AdminDiagnosticsQuery): string[] {
  const workspaces = [...new Set(query.authorizedWorkspaces)];
  const workspace = query.workspace;
  if (!workspace || workspace === "all") return workspaces;
  return workspaces.includes(workspace) ? [workspace] : denied();
}

interface TimelineAudit {
  workspaceUid: string;
  auditId: string;
  runId: string;
  actor: string;
  action: string;
  allowed: boolean;
  at: number;
}

export function configureDiagnostics({ stateStore, now, policy }: { stateStore: StateStore; now: () => number; policy?: DiagnosisPolicy }) {
  async function audit(input: AdminAuditInput, call: Call) {
    const mutation = auditMutation(input, input.at ?? now(), call.operationId);
    try {
      await stateStore.commit({ preconditions: [], mutations: [mutation] }, call);
    } catch (error) {
      if (!conflict(error) || !await stateStore.read({ collection: AUDIT, key: mutation.key }, call)) throw error;
    }
  }

  async function recordIssue(input: AdminIssueSignal, call: Call): Promise<AdminIssueCard> {
    const { workspaceUid, eventId, category } = input;
    const at = input.at ?? now();
    if (!workspaceUid || !eventId || !categories.includes(category) || !Number.isSafeInteger(at) || at < 0) invalid();
    const stage = identifier(input.stage);
    const reasonCode = identifier(input.reasonCode);
    const buildVersion = version(input.buildVersion ?? appVersion);
    const cardId = partition(workspaceUid) + digestStructured([category, reasonCode, stage]);
    const dedup = { collection: SIGNALS, key: partition(workspaceUid) + digestStructured(eventId) };
    const cardRef = { collection: CARDS, key: cardId };
    // A card spans many queue jobs with unrelated lease fences. Its row CAS and
    // event receipt, committed together, serialize updates across all producers.
    const { queueLease: _lease, ...base } = call;
    const writer = { ...base, fence: 0 };
    for (let attempt = 0; ; attempt++) {
      if (await stateStore.read(dedup, writer)) {
        const existing = await stateStore.read<AdminIssueCard>(cardRef, call);
        if (!existing) throw createSdkError(ErrorCode.Conflict, "errors.diagnostics_duplicate_event");
        return existing.value;
      }
      const row = await stateStore.read<AdminIssueCard>(cardRef, call);
      const last = row?.value;
      // Observation has no verified fix. Even a same-build recurrence needs a fresh analysis.
      const autoRecovered = last?.status === "resolved" &&
        last.history.findLast(item => item.action === "resolve" || item.action === "recover")?.action === "recover";
      const reopen = last && last.status !== "open" &&
        (autoRecovered || last.status === "observing" || newer(buildVersion, last.verifiedVersion ?? last.buildVersion));
      const history: AdminIssueDisposition[] = [...last?.history ?? []];
      const hold = last && (last.status === "open" || last.status === "observing") && diagnosisHold(last);
      if (reopen) history.push({ actor: "system", action: "reopen", at, verifiedVersion: buildVersion });
      const value: AdminIssueCard = {
        cardId, workspaceUid, category, stage, reasonCode, history,
        firstAt: Math.min(at, last?.firstAt ?? at), lastAt: Math.max(at, last?.lastAt ?? at),
        buildVersion: last && !newer(buildVersion, last.buildVersion) ? last.buildVersion : buildVersion,
        models: distinct(last?.models, input.model ? clean(input.model) : undefined),
        runIds: distinct(last?.runIds, input.runId ? identifier(input.runId) : undefined),
        ...(input.jobId && { jobIds: distinct(last?.jobIds, identifier(input.jobId)) }),
        count: (last?.count ?? 0) + 1, version: (row?.version ?? 0) + 1,
        status: reopen ? "open" : last?.status ?? "open",
        ...(hold && { diagnosisHold: hold }),
        ...(last?.verifiedVersion ? { verifiedVersion: last.verifiedVersion } : {}),
      };
      const mutations: StateMutation[] = [
        { ...dedup, op: "put", value: { cardId, at, buildVersion, sequence: value.count,
          ...(input.runId && { runId: value.runIds[0] }), ...(input.model && { model: value.models[0] }),
          ...(input.jobId && { jobId: value.jobIds?.[0] }) }, expectedVersion: null },
        { ...cardRef, op: "put", value, expectedVersion: row?.version ?? null },
      ];
      if (reopen) mutations.push(auditMutation({
        workspaceUid, type: "improvement", actor: "system", action: "reopen", target: cardId, eventId,
      }, at, call.operationId));
      try {
        await stateStore.commit({ preconditions: [], mutations }, writer);
        return value;
      } catch (error) {
        if (!conflict(error) || attempt >= 32 || call.signal.aborted || now() >= call.deadlineMs) throw error;
      }
    }
  }

  async function issueDetail({ cardId, authorizedWorkspaces }: AdminIssueLookup, call: Call): Promise<AdminIssueCard> {
    if (!authorizedWorkspaces.some((ws) => cardId.startsWith(partition(ws)))) denied();
    const row = await stateStore.read<AdminIssueCard>({ collection: CARDS, key: cardId }, call);
    if (!row) throw createSdkError(ErrorCode.NotFound, "errors.diagnostics_card_missing");
    if (!authorizedWorkspaces.includes(row.value.workspaceUid)) denied();
    return row.value;
  }

  function mutation(card: AdminIssueCard, value: AdminIssueCard, disposition: AdminIssueDisposition, call: Call): StateMutation[] {
    return [
      { collection: CARDS, key: card.cardId, op: "put", value, expectedVersion: card.version },
      auditMutation({
        workspaceUid: card.workspaceUid, actor: disposition.actor, action: disposition.action, target: card.cardId,
        type: "improvement", eventId: card.cardId + ":" + value.version,
      }, disposition.at, call.operationId),
    ];
  }

  async function prepareUpdate(input: AdminIssueUpdate, call: Call) {
    const card = await issueDetail(input, call);
    const { action } = input;
    if (!Object.hasOwn(statuses, action) || !Number.isSafeInteger(input.version)) invalid();
    const check = action === "recheck" || action === "repair";
    const active = card.status === "open" || card.status === "observing";
    const assessment = assessIssue(card, policy);
    if (input.version !== card.version || card.status === statuses[action] || check && card.check ||
        action === "task" && assessment.task) {
      throw createSdkError(ErrorCode.Conflict, "errors.diagnostics_version_conflict");
    }
    if (!active && (check || action === "task" || action === "observe") ||
        check && !policy?.enabled || action === "repair" && !assessment.repairEnabled) invalid();
    const hint = guidance.find(item => item === input.guidance);
    if (input.guidance !== undefined && (!hint || action !== "reply" || !active)) invalid();
    const actor = clean(input.actor);
    const at = now();
    const verifiedVersion = action === "resolve" ? version(input.verifiedVersion)
      : action === "close" && card.status === "resolved" && card.verifiedVersion ? card.verifiedVersion : card.buildVersion;
    const final = action === "resolve" || action === "close" || action === "withdraw";
    const disposition: AdminIssueDisposition = {
      actor, action, at, ...(final && { verifiedVersion }), ...(hint && { guidance: hint }),
      ...(action === "resolve" || action === "reply" || action === "task" || input.note ? { note: clean(input.note, 2048) } : {}),
      ...(action === "resolve" ? { verification: clean(input.verification, 2048) } : {}),
    };
    // A manual disposition supersedes a queued check. A reply can request a fresh
    // receipt check, but can never authorize an additional paid request.
    const { check: _previous, ...base } = card;
    const value: AdminIssueCard = { ...base, status: action === "task" || hint === "code_fix" ? "open" : statuses[action] ?? card.status,
      ...(final && { verifiedVersion }), ...(check && { check: action }),
      ...(hint === "verify_recovery" && policy?.enabled && { check: "recheck" }),
      version: card.version + 1, history: [...card.history, disposition] };
    return { value, mutations: mutation(card, value, disposition, call) };
  }

  async function updateIssues(inputs: AdminIssueUpdate[], call: Call) {
    if (!inputs.length || inputs.length > 20 || new Set(inputs.map(item => item.cardId)).size !== inputs.length) invalid();
    const updates = await Promise.all(inputs.map(input => prepareUpdate(input, call)));
    if (new Set(updates.map(item => item.value.workspaceUid)).size > 1) denied();
    await stateStore.commit({ preconditions: [], mutations: updates.flatMap(item => item.mutations) }, { ...call, fence: 0 });
    return updates.map(item => item.value);
  }

  async function updateIssue(input: AdminIssueUpdate, call: Call): Promise<AdminIssueCard> {
    return (await updateIssues([input], call))[0]!;
  }

  async function* rows<T>(collection: string, prefix: string, call: Call) {
    let cursor: string | undefined;
    do {
      const page = await stateStore.scan<T>({ collection, prefix, limit: 256, ...(cursor ? { cursor } : {}) }, call);
      for (const row of page.items) yield row.value;
      cursor = page.next;
    } while (cursor);
  }

  function analysisMutations(card: AdminIssueCard, result: AdminIssueAnalysis, call: Call): StateMutation[] {
    if (card.workspaceUid !== call.scope.workspaceUid || card.status !== "open" && !(card.status === "observing" && card.check)) denied();
    const analysis = cleanAnalysis(result);
    const assessment = assessIssue(card, policy);
    const hold = diagnosisHold(card);
    const observe = !analysis.pendingCost && !hold && !assessment.task && !manualReview(card) &&
      card.category !== "delivery" && card.category !== "interruption" &&
      ((card.category === "model" && analysis.outcome === "recovered" && analysis.recovered === card.count) ||
        (analysis.outcome === "monitor" && (analysis.source === "model" ||
          analysis.source === "evidence" && card.category === "queue" && analysis.reason === "unlabelled_shadow")));
    const { check: _check, ...base } = card;
    const value: AdminIssueCard = { ...base, analysis, ...(hold && { diagnosisHold: hold }),
      version: card.version + 1, status: observe ? "observing" : card.status };
    return [
      { collection: CARDS, op: "put", key: card.cardId, value, expectedVersion: card.version },
      auditMutation({ workspaceUid: card.workspaceUid, actor: analysis.source === "model" ? "model" : "system",
        type: "improvement", action: "diagnosis." + analysis.outcome, target: card.cardId,
        eventId: card.cardId + ":" + value.version }, analysis.at, call.operationId),
    ];
  }

  async function saveAnalyses(batch: { card: AdminIssueCard; result: AdminIssueAnalysis }[], call: Call) {
    const mutations = batch.flatMap(({ card, result }) => analysisMutations(card, result, call));
    try {
      await stateStore.commit({ preconditions: [], mutations }, call);
    } catch (error) {
      // New signals and manual dispositions always win over a stale reply.
      if (!conflict(error)) throw error;
    }
  }

  function saveAnalysis(card: AdminIssueCard, result: AdminIssueAnalysis, call: Call) {
    return saveAnalyses([{ card, result }], call);
  }

  async function recoverIssue(card: AdminIssueCard, evidence: AdminIssueAnalysis, call: Call) {
    if (card.workspaceUid !== call.scope.workspaceUid || !assessIssue(card, policy).repairEnabled ||
        card.status !== "open" && card.status !== "observing" || evidence.source !== "evidence" ||
        evidence.outcome !== "recovered" || evidence.recovered !== card.count || evidence.pendingCost ||
        evidence.missing || evidence.unverified) denied();
    const disposition: AdminIssueDisposition = {
      actor: "system", action: "recover", at: evidence.at, verifiedVersion: appVersion,
      verification: card.category + "_receipts " + evidence.recovered + "/" + card.count,
    };
    const { check: _check, ...base } = card;
    const value: AdminIssueCard = { ...base, analysis: evidence, status: "resolved", verifiedVersion: appVersion,
      history: [...card.history, disposition], version: card.version + 1 };
    try {
      await stateStore.commit({ preconditions: [], mutations: mutation(card, value, disposition, call) }, call);
    } catch (error) {
      if (!conflict(error)) throw error;
    }
  }

  async function eventCard(workspaceUid: string, physicalCallId: string, call: Call) {
    const row = await stateStore.read<{ cardId: string; sequence?: number }>({
      collection: SIGNALS, key: partition(workspaceUid) + digestStructured(physicalCallId),
    }, call);
    return row?.value;
  }

  async function unseen(workspace: string, ids: string[], call: Call) {
    const keys = ids.map(id => partition(workspace) + digestStructured(id));
    if (!keys.length || !stateStore.readMany) return ids;
    const seen = new Set((await stateStore.readMany({ collection: SIGNALS, keys }, call)).map(row => row.key));
    return ids.filter((_id, i) => !seen.has(keys[i]!));
  }

  type Signal = Pick<AdminIssueSignal, "at" | "buildVersion" | "runId" | "model" | "jobId"> & { sequence?: number; cardId: string };
  async function* issueSignals(card: AdminIssueCard, call: Call) {
    if (call.scope.workspaceUid !== card.workspaceUid) denied();
    for await (const event of rows<Signal>(SIGNALS, partition(card.workspaceUid), call)) {
      if (event.cardId === card.cardId && (event.sequence ?? 0) <= card.count) yield event;
    }
  }

  async function issueReceipts(card: AdminIssueCard, call: Call) {
    const recent: Signal[] = [];
    for await (const event of issueSignals(card, call)) {
      recent.push(event);
      recent.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      if (recent.length > 10) recent.pop();
    }
    return recent.map(({ at, buildVersion, runId, model, sequence, jobId }) => ({ at, buildVersion, runId, model, sequence, jobId }));
  }

  async function list<T extends AdminIssueCard | AdminAuditEntry>(
    query: AdminDiagnosticsQuery, source: AsyncIterable<T>, summary?: AdminIssueSummary,
  ): Promise<AdminDiagnosticsPage<T>> {
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
        query.cursor && !/^\d{16}:[a-f0-9]{64}$/u.test(query.cursor)) invalid();
    let total = 0;
    const matches: { key: string; row: T }[] = [];
    for await (const row of source) {
      const at = "cardId" in row ? row.lastAt : row.at;
      if (at < (query.since ?? query.from ?? 0) || at > (query.to ?? Number.MAX_SAFE_INTEGER)) continue;
      // Compute rates across the whole authorized result set before applying the status tab.
      if ("cardId" in row) {
        if (summary) {
          summary.total++;
          if (row.status === "open") {
            summary.open++;
            summary.oldestOpenAt = Math.min(summary.oldestOpenAt ?? Infinity,
              row.history.findLast(entry => entry.action === "reopen")?.at ?? row.firstAt);
          }
          if (row.history.some(entry => entry.action === "recover")) summary.autoRecovered++;
          if (row.history.some(entry => entry.action === "reopen" && entry.actor === "system")) summary.recurred++;
          const reason = diagnosisHold(row) ?? row.analysis?.reason ??
            (row.analysis?.outcome === "uncertain" ? "insufficient_evidence" : undefined);
          if (row.status === "open" && reason) {
            summary.failures[reason] = (summary.failures[reason] ?? 0) + 1;
          }
        }
        if (query.status && query.status !== "all" && row.status !== query.status) continue;
      }
      total++;
      const key = String(at).padStart(16, "0") + ":" + digestStructured("cardId" in row ? row.cardId : row.eventId);
      if (query.cursor && key >= query.cursor) continue;
      // Keep only one page plus a lookahead across authorized partitions.
      if (matches.length > limit && key <= matches.at(-1)!.key) continue;
      const index = matches.findIndex((item) => item.key < key);
      matches.splice(index < 0 ? matches.length : index, 0, { key, row });
      if (matches.length > limit + 1) matches.pop();
    }
    return { total, items: matches.slice(0, limit).map(({ row }) => row), ...(summary && { summary }),
      ...(matches.length > limit ? { next: matches[limit - 1]!.key } : {}) };
  }

  async function* issues(query: AdminDiagnosticsQuery, call: Call, assess: boolean) {
    const search = query.query?.trim().toLowerCase();
    for (const ws of visible(query)) {
      for await (const card of rows<AdminIssueCard>(CARDS, partition(ws), call)) {
        if (card.workspaceUid !== ws || query.category && query.category !== "all" && card.category !== query.category) continue;
        const assessment = assess || query.source || query.severity ? assessIssue(card, policy) : undefined;
        if (query.source && query.source !== "all" && query.source !== assessment?.source ||
            query.severity && query.severity !== "all" && query.severity !== assessment?.severity) continue;
        if (search && ![card.stage, card.reasonCode, card.cardId, ws, card.analysis?.note, card.analysis?.nextStep,
          assessment?.task?.id, ...card.models, ...card.runIds, ...card.jobIds ?? []].some(item => item?.toLowerCase().includes(search)) &&
          !card.history.some(entry => [entry.actor, entry.note, entry.verification, entry.verifiedVersion]
            .some(item => item?.toLowerCase().includes(search)))) continue;
        yield assess ? { ...card, assessment: assessment! } : card;
      }
    }
  }

  async function* audits(query: AdminDiagnosticsQuery, call: Call) {
    const workspaces = visible(query);
    const type = query.type ?? "all";
    const search = query.query?.trim().toLowerCase();
    const matches = (entry: AdminAuditEntry) => !search || [entry.eventId, entry.actor, entry.action, entry.target]
      .some((item) => item?.toLowerCase().includes(search));
    if (type !== "all" && !auditTypes.includes(type)) invalid();
    for (const ws of workspaces) {
      for await (const entry of rows<AdminAuditEntry>(AUDIT, partition(ws), call)) {
        if (entry.workspaceUid === ws && (type === "all" || entry.type === type) && matches(entry)) yield entry;
      }
    }
    if (workspaces.length && (type === "all" || type === "timeline")) {
      // Timeline already audits sensitive reads inside the access check. Expose
      // those durable facts directly without duplicating private target refs.
      for await (const entry of rows<TimelineAudit>("timeline_access_audit", "", call)) {
        if (!workspaces.includes(entry.workspaceUid)) continue;
        const event = { workspaceUid: entry.workspaceUid, eventId: entry.auditId, type: "timeline" as const, actor: clean(entry.actor),
          action: entry.action + (entry.allowed ? ".allowed" : ".denied"), at: entry.at, target: entry.runId };
        if (matches(event)) yield event;
      }
    }
  }

  return {
    recordIssue, audit, issueDetail, issueReceipts, issueSignals, updateIssue, updateIssues, saveAnalysis, saveAnalyses, recoverIssue, eventCard, unseen,
    assess: (card: AdminIssueCard) => assessIssue(card, policy),
    listIssues: (query: AdminDiagnosticsQuery, call: Call, summary = false) => list(query, issues(query, call, summary),
      summary ? { total: 0, open: 0, autoRecovered: 0, recurred: 0, failures: Object.create(null) } : undefined),
    listAudit: (query: AdminDiagnosticsQuery, call: Call) => list<AdminAuditEntry>(query, audits(query, call)),
  };
}
