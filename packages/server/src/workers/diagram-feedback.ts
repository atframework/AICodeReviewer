import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import {
  diagramFeedbackReviewSchema, diagramFeedbackSchema, type DiagramFeedbackItem, type DiagramFeedbackView,
} from "@aicr/plugin-sdk/contracts/diagram-feedback";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateCommit, StateMutation, StatePrecondition, StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { DELIVERY_MEDIA, DIAGRAM_COLLECTION, type DeliveryRecord, type ReviewDiagram } from "@aicr/review";
import { redactSecrets, type TimelineRunMeta } from "@aicr/runtime";

import { auditMutation } from "../bootstrap/diagnostics.js";
import { changeDiagramReview } from "./diagram-feedback-policy.js";
import type { PermissionDecision } from "./feedback-access.js";
import type { FeedbackOrigin, FeedbackReport, FeedbackStatement } from "./review-feedback.js";

export { readDiagramReview } from "./diagram-feedback-policy.js";

export const DIAGRAM_FEEDBACK = "review_diagram_feedback";
const INDEX = "review_diagram_feedback_index";
const prefix = (workspace: string) => digestStructured(workspace) + ":";
const lookup = (workspace: string, id: string) => ({ collection: INDEX, key: prefix(workspace) + id });
const detail = (runId: string, id: string) => ({ collection: DIAGRAM_FEEDBACK, key: runId + ":" + id });
const denied = () => createSdkError(ErrorCode.Denied, "errors.feedback_denied");
const conflict = () => createSdkError(ErrorCode.Conflict, "errors.feedback_version_changed");
const invalid = () => createSdkError(ErrorCode.InvalidContract, "errors.feedback_invalid");
const clean = (text: string) => redactSecrets(text).redacted.replace(/(?:https?|ssh):\/\/\S+/giu, "[URL]").slice(0, 512);
type Item = Omit<DiagramFeedbackItem, "version">;
type Marker = { content: string; category: Item["category"]; number?: number; whole?: true };
type Reference = { id: string; runId: string } | { id: string; diagnostic: Item };
type Access = (runId: string) => Promise<boolean>;
type Filter = { runId?: string; limit?: number; cursor?: string; from?: number; to?: number; status?: string };
interface Opinion {
  workspace: WorkspaceUid;
  repositoryId: string;
  author: string;
  source: string;
  item: Item;
  origin?: FeedbackOrigin;
  deliveryId?: string;
  deliveryVersion?: number;
  imageVersion?: number;
}

interface Options {
  stateStore: StateStore;
  reports: string;
  now: () => number;
  refreshConfig: () => Promise<void>;
  authorize: (origin: FeedbackOrigin, call: Call) => Promise<PermissionDecision>;
}

/** Only explicit markers at the start of the author's own text are actionable.
 * Never use quoted anchors or example code to disambiguate reports or panels. */
export function parseDiagramMarker(text: string): Marker | undefined {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const opening = /^\s*(~{3,}|`{3,})/u.exec(line)?.[1];
    if (opening) {
      if (!fence) fence = opening;
      else if (opening.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence || /^(?: {4}|\t|\s*(?:>|!\[|图注[：:]|<blockquote\b))/iu.test(line)) continue;
    lines.push(line.replace(/`[^`]*`/gu, ""));
  }
  const content = lines.join("\n").trim();
  const match = /^(图示有误|关系不完整|incorrect diagram|incomplete relationship)(?=$|[\s#：:,，。？！?!]|整图)/iu.exec(content);
  if (!match) return;
  const category = /^(图示有误|incorrect diagram)$/iu.test(match[1]!) ? "incorrect" : "incomplete";
  const suffix = content.slice(match[0].length).replace(/^[\s：:,，]*/u, "");
  const targets = [...suffix.matchAll(/#(\d+)|整图|whole diagram/giu)];
  const marker = { category, content } as const;
  if (targets.length !== 1 || targets[0]?.index !== 0 || /第\s*\d+\s*[项条个]/u.test(suffix)) return marker;
  return targets[0]![1] ? { ...marker, number: Number(targets[0]![1]) } : { ...marker, whole: true };
}

function validate(diagram: ReviewDiagram, report: FeedbackReport, workspace: WorkspaceUid) {
  return diagram.workspaceUid === workspace && diagram.reportId === report.reportId && diagram.runId === report.runId &&
    diagram.panels.length > 0 && diagram.panels.length <= 3 &&
    diagram.digest === digestStructured(diagram.panels) &&
    diagram.panels.every((panel) => report.findings[panel.number - 1]?.id === panel.findingId &&
      report.findings.filter(({ id }) => id === panel.findingId).length === 1) &&
    new Set(diagram.panels.map(({ findingId }) => findingId)).size === diagram.panels.length;
}

function select(diagram: ReviewDiagram, findingId?: string, elementId?: string) {
  if (!findingId) return !elementId;
  const panel = diagram.panels.find((panel) => panel.findingId === findingId);
  return !!panel && (!elementId || [...panel.nodes, ...panel.edges].filter(({ id }) => id === elementId).length === 1);
}

function check(workspace: WorkspaceUid, principal: Principal, call: Call, now: number) {
  call.signal.throwIfAborted();
  const scopes = new Set(principal.scopes);
  const platform = scopes.has("platform_admin");
  if (workspace !== (call.scope.workspaceUid ?? call.scope.workspaceId) || principal.expiresAt !== undefined && principal.expiresAt <= now ||
      !platform && !scopes.has("workspace:*") && !scopes.has("workspace:" + workspace)) throw denied();
  const canReview = platform || scopes.has("workspace_admin");
  return { canReview, canSubmit: canReview || scopes.has("feedback:write") };
}

function summarize(items: readonly Item[]) {
  const valid = items.filter((item) => !item.withdrawn && item.status !== "unresolved");
  const count = (state: Item["status"]) => items.filter(({ status }) => state === status).length;
  const unresolvedReasons: Record<string, number> = {};
  for (const { status, reason } of items) {
    if (status === "unresolved" && reason) unresolvedReasons[reason] = (unresolvedReasons[reason] ?? 0) + 1;
  }
  return {
    active: valid.length, diagrams: new Set(valid.map(({ reportId, digest }) => reportId + ":" + digest)).size,
    pending: count("pending"), confirmed: count("confirmed"), dismissed: count("dismissed"),
    corrected: count("corrected"), revoked: count("revoked"), unresolved: count("unresolved"), unresolvedReasons,
  };
}

export function configureDiagramFeedback(options: Options) {
  const { stateStore: store, now } = options;

  async function load(workspace: WorkspaceUid, runId: string, call: Call, guards: StatePrecondition[]) {
    const key = { collection: "timeline_run_meta", key: runId };
    const meta = await store.read<TimelineRunMeta>(key, call);
    if (!meta || meta.value.workspaceUid !== workspace || meta.value.purgedAt !== undefined ||
        (meta.value.expiresAt ?? meta.value.expiresBy ?? Infinity) <= now()) return;
    const reportKey = { collection: options.reports, key: prefix(workspace) + runId };
    const row = await store.read<FeedbackReport>(reportKey, call);
    if (!row || row.value.runId !== runId) return;
    const report = row.value;
    const graph = { collection: DIAGRAM_COLLECTION, key: runId + ":" + report.reportId };
    const diagram = await store.read<ReviewDiagram>(graph, call);
    guards.push({ ...key, expectedVersion: meta.version }, { ...reportKey, expectedVersion: row.version },
      { ...graph, expectedVersion: diagram?.version ?? null });
    return { report, diagram: diagram && validate(diagram.value, report, workspace) ? diagram.value : undefined };
  }

  async function presentation(
    body: StateRow<DeliveryRecord>, graph: ReviewDiagram, marker: Marker, call: Call, guards: StatePrecondition[],
  ): Promise<Pick<Item, "status" | "reason" | "findingId" | "format" | "panelIds" | "diagramVersion" | "digest">> {
    const unresolved = (reason: string) => ({ status: "unresolved" as const, panelIds: [], reason });
    const { deliveryId, target, presentation: shown } = body.value;
    if (body.key !== deliveryId || !shown || shown.part !== "body" || shown.reason === "diagram_unchanged" ||
        shown.reason === "diagram_suspended" || !shown.panelIds?.length || !shown.digest) return unresolved("diagram_not_shown");
    const { panelIds } = shown;
    if (shown.diagramDigest !== graph.digest || new Set(panelIds).size !== panelIds.length ||
        panelIds.some((id) => !select(graph, id))) return unresolved("diagram_version_mismatch");
    guards.push({ collection: "review_delivery", key: body.key, expectedVersion: body.version });
    let format = shown.format;
    if (target.channel === "@aicr/plugin-integration-wecom" && (shown.pendingImage || shown.format === "png")) {
      const key = { collection: DELIVERY_MEDIA, key: deliveryId + ":image" };
      const image = await store.read<DeliveryRecord>(key, call);
      const media = image?.value;
      if (!media || media.deliveryId !== deliveryId || media.workspaceUid !== graph.workspaceUid ||
          media.runId !== graph.runId || media.state !== "confirmed" || media.receipt?.state !== "confirmed" ||
          digestStructured(media.target) !== digestStructured(target) || media.presentation?.part !== "image" ||
          media.presentation.format !== "png" || media.presentation.digest !== shown.digest ||
          media.presentation.diagramDigest !== graph.digest ||
          digestStructured(media.presentation.panelIds ?? []) !== digestStructured(panelIds)) return unresolved("image_unconfirmed");
      guards.push({ ...key, expectedVersion: image.version });
      format = "png";
    }
    if (format === "text") return unresolved("diagram_not_shown");
    const actual = { format, panelIds, digest: graph.digest, diagramVersion: graph.version };
    if (marker.whole) return { ...actual, status: "pending" };
    if (marker.number === undefined) return { ...actual, status: "unresolved", reason: "ambiguous_panel" };
    const panel = graph.panels.find(({ number }) => number === marker.number);
    if (!panel || !panelIds.includes(panel.findingId)) return { ...actual, status: "unresolved", reason: "panel_not_shown" };
    return { ...actual, status: "pending", findingId: panel.findingId };
  }

  // The ordinary message row is the CAS authority for every edit. A stale
  // classifier can never publish through a diagram edit, or vice versa.
  async function edit(
    value: FeedbackStatement, previous: FeedbackStatement | undefined, marker: Marker | undefined,
    match: (FeedbackReport & { delivery: StateRow<DeliveryRecord> }) | undefined, call: Call,
  ): Promise<StateCommit> {
    const mutations: StateMutation[] = [];
    const preconditions: StatePrecondition[] = [];
    const change = { mutations, preconditions };
    const { workspaceUid, source, actor, author, member, verifiedTarget, verifiedRepository, linkVersion } = value;
    const prior = previous?.diagram;
    if (prior?.id && prior.runId) {
      const key = detail(prior.runId, prior.id);
      const row = await store.read<Opinion>(key, call);
      if (row && row.value.workspace === workspaceUid) {
        const item = { ...row.value.item, withdrawn: true, text: "" };
        mutations.push({ ...key, op: "put", expectedVersion: row.version, value: { ...row.value, item } });
      }
    } else if (prior?.id) {
      mutations.push({ ...lookup(workspaceUid, prior.id), op: "delete" });
    }
    if (!marker && value.sourceAction !== "withdraw") return change;
    const { at, text, provider, reason } = value.item;
    const textDigest = digestStructured(text);
    value.diagram = { textDigest };
    value.item = { ...value.item, text: "" };
    if (!marker || value.item.status === "unauthorized") return change;
    const id = digestStructured([workspaceUid, source]);
    const ref = lookup(workspaceUid, id);
    const base = { id, at, provider, category: marker.category };
    const loaded = match && await load(workspaceUid, match.runId, call, preconditions);
    if (!loaded || !match || loaded.report.reportId !== match.reportId || loaded.report.repositoryId !== verifiedRepository ||
        !actor || !verifiedTarget || !verifiedRepository) {
      // Without an authorized parent, retain only the diagnostic code.
      const diagnostic: Item = { ...base, text: "", panelIds: [], status: "unresolved", reason: reason ?? "ambiguous_or_missing_receipt" };
      value.diagram = { textDigest, id };
      mutations.push({ ...ref, op: "put", expectedVersion: null, value: { id, diagnostic } });
      return change;
    }
    const { runId, reportId } = match;
    const origin: FeedbackOrigin = { workspaceUid, actor, member, verifiedTarget, verifiedRepository,
      ...(linkVersion !== undefined && { linkVersion }) };
    const shown = loaded.diagram && reason !== "conflicting_source_versions" ?
      await presentation(match.delivery, loaded.diagram, marker, call, preconditions) :
      { status: "unresolved" as const, reason: reason ?? "diagram_unavailable", panelIds: [] };
    const item: Item = { ...base, runId, reportId, ...shown, text: shown.status === "pending" ? clean(marker.content) : "" };
    const imageVersion = preconditions.find(({ collection }) => collection === DELIVERY_MEDIA)?.expectedVersion;
    const opinion: Opinion = { workspace: workspaceUid, repositoryId: verifiedRepository, author, source, origin, item,
      deliveryId: match.delivery.key, deliveryVersion: match.delivery.version, ...(imageVersion && { imageVersion }) };
    value.diagram = { textDigest, id, runId };
    mutations.push({ ...ref, op: "put", expectedVersion: null, value: { id, runId } },
      { ...detail(runId, id), op: "put", expectedVersion: null, value: opinion });
    return change;
  }

  async function submit(workspace: WorkspaceUid, request: unknown, principal: Principal, call: Call,
    canReadRun: Access): Promise<DiagramFeedbackItem> {
    if (!check(workspace, principal, call, now()).canSubmit) throw denied();
    const parsed = diagramFeedbackSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    const { runId, reportId, digest, requestId, findingId, elementId, category, text } = parsed.data;
    const preconditions: StatePrecondition[] = [];
    if (!await canReadRun(runId)) throw denied();
    const data = await load(workspace, runId, call, preconditions);
    if (!data?.diagram || data.diagram.digest !== digest || data.report.reportId !== reportId) throw denied();
    if (!select(data.diagram, findingId, elementId)) throw invalid();
    const author = digestStructured([workspace, principal.domain, principal.externalId]);
    const id = digestStructured([workspace, "report", author, requestId]);
    const item: Item = {
      id, runId, reportId, digest, category, text: clean(text ?? ""), diagramVersion: data.diagram.version,
      format: "report", panelIds: data.diagram.panels.map((panel) => panel.findingId),
      at: now(), provider: "report", status: "pending",
      ...(findingId && { findingId }), ...(elementId && { elementId }),
    };
    const source = digestStructured(parsed.data);
    const key = detail(runId, id);
    const value: Opinion = { workspace, repositoryId: data.report.repositoryId, author, source, item };
    if (!check(workspace, principal, call, now()).canSubmit) throw denied();
    try {
      await store.commit({ preconditions, mutations: [
        { ...lookup(workspace, id), op: "put", expectedVersion: null, value: { id, runId } },
        { ...key, op: "put", expectedVersion: null, value },
      ] }, call);
      return { ...item, version: 1 };
    } catch (error) {
      if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
      const row = await store.read<Opinion>(key, call);
      if (row?.value.workspace !== workspace || row.value.source !== source || row.value.author !== author) throw conflict();
      return { ...row.value.item, version: row.version };
    }
  }

  async function verify(workspace: WorkspaceUid, value: Opinion, call: Call, guards: StatePrecondition[]) {
    if (value.workspace !== workspace) return;
    if (value.origin) {
      const access = await options.authorize(value.origin, call);
      if (access.status !== "allowed" || !value.deliveryId) return;
      const key = { collection: "review_delivery", key: value.deliveryId };
      const body = await store.read<DeliveryRecord>(key, call);
      if (!body || body.version !== value.deliveryVersion || body.value.workspaceUid !== workspace ||
          body.value.runId !== value.item.runId || body.value.state !== "confirmed" ||
          body.value.receipt?.state !== "confirmed" || !body.value.receipt.remoteRef) return;
      guards.push(...access.guards, { ...key, expectedVersion: body.version });
      if (value.imageVersion !== undefined) {
        const imageKey = { collection: DELIVERY_MEDIA, key: value.deliveryId + ":image" };
        const image = await store.read<DeliveryRecord>(imageKey, call);
        if (!image || image.version !== value.imageVersion || image.value.workspaceUid !== workspace ||
            image.value.state !== "confirmed" || image.value.receipt?.state !== "confirmed") return;
        guards.push({ ...imageKey, expectedVersion: image.version });
      }
    }
    const data = value.item.runId && await load(workspace, value.item.runId, call, guards);
    if (!data || data.report.reportId !== value.item.reportId || data.report.repositoryId !== value.repositoryId ||
        value.item.digest && data.diagram?.digest !== value.item.digest) return;
    return data;
  }

  async function resolve(workspace: WorkspaceUid, request: unknown, principal: Principal, call: Call,
    canReadRun: Access): Promise<DiagramFeedbackItem> {
    if (!check(workspace, principal, call, now()).canReview) throw denied();
    const parsed = diagramFeedbackReviewSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    const { id, action, expectedVersion } = parsed.data;
    const ref = await store.read<Reference>(lookup(workspace, id), call);
    if (!ref || !("runId" in ref.value) || !await canReadRun(ref.value.runId)) throw denied();
    const key = detail(ref.value.runId, id);
    const row = await store.read<Opinion>(key, call);
    if (!row || row.value.workspace !== workspace || row.value.item.id !== id) throw denied();
    const previous = row.value.item;
    const closing = action === "revoke" || action === "correct";
    if (row.version !== expectedVersion || (closing ? previous.status !== "confirmed" :
      previous.status !== "pending" || previous.withdrawn)) throw conflict();
    await options.refreshConfig();
    const preconditions: StatePrecondition[] = [];
    const data = await verify(workspace, row.value, call, preconditions);
    if (!data?.diagram || previous.digest !== data.diagram.digest) throw denied();
    const item: Item = {
      ...previous, reason: clean(parsed.data.reason),
      status: ({ confirm: "confirmed", dismiss: "dismissed", revoke: "revoked", correct: "corrected" } as const)[action],
      ...(parsed.data.action === "confirm" && { scope: parsed.data.scope }),
      ...(parsed.data.action === "correct" && { correctedRunId: parsed.data.correctedRunId }),
    };
    if (item.correctedRunId) {
      if (item.correctedRunId === previous.runId || !await canReadRun(item.correctedRunId)) throw denied();
      const fixed = await load(workspace, item.correctedRunId, call, preconditions);
      if (!fixed?.diagram || fixed.report.repositoryId !== data.report.repositoryId ||
          fixed.report.committedAt < data.report.committedAt || fixed.diagram.digest === data.diagram.digest) throw denied();
    }
    const changes = action === "dismiss" ? [] : await changeDiagramReview(store, data.report.repositoryId, data.diagram, item, call);
    if (!check(workspace, principal, call, now()).canReview) throw denied();
    const actor = principal.domain + ":" + principal.externalId;
    const auditId = key.key + ":" + expectedVersion;
    const at = now();
    await store.commit({ preconditions, mutations: [
      ...changes, { ...key, op: "put", expectedVersion, value: { ...row.value, item } },
      { collection: DIAGRAM_FEEDBACK, key: auditId, op: "put", expectedVersion: null,
        value: { action, reason: item.reason, scope: item.scope, correctedRunId: item.correctedRunId, actor: digestStructured(actor), at } },
      auditMutation({ workspaceUid: workspace, type: "feedback", actor, action: "diagram_" + action, target: id }, at, auditId),
    ] }, call);
    return { ...item, version: row.version + 1 };
  }

  async function list(workspace: WorkspaceUid, filter: Filter, principal: Principal, call: Call,
    canReadRun: Access): Promise<DiagramFeedbackView> {
    check(workspace, principal, call, now());
    const limit = filter.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalid();
    await options.refreshConfig();
    const items: DiagramFeedbackItem[] = [];
    const permissions = new Map<string, boolean>();
    const allowed = async (id: string) => {
      if (!permissions.has(id)) {
        try { permissions.set(id, await canReadRun(id)); }
        catch (error) {
          if (!(error instanceof SdkError) || ![ErrorCode.Denied, ErrorCode.NotFound, ErrorCode.Expired].some((code) => error.code === code)) throw error;
          permissions.set(id, false);
        }
      }
      return permissions.get(id);
    };
    let cursor: string | undefined;
    do {
      call.signal.throwIfAborted();
      const page = await store.scan<Reference>({ collection: INDEX, prefix: prefix(workspace), limit: 100,
        ...(cursor && { cursor }) }, call);
      for (const { value } of page.items) {
        let result: DiagramFeedbackItem;
        if ("diagnostic" in value) {
          if (filter.runId) continue;
          result = { ...value.diagnostic, version: 1 };
        } else {
          if (filter.runId && filter.runId !== value.runId) continue;
          const row = await store.read<Opinion>(detail(value.runId, value.id), call);
          if (!row || row.value.workspace !== workspace || row.value.item.id !== value.id ||
              row.value.item.runId !== value.runId || !await allowed(value.runId)) continue;
          const { item } = row.value;
          if (item.withdrawn && item.status !== "confirmed" || !await verify(workspace, row.value, call, [])) continue;
          const { correctedRunId, ...rest } = item;
          result = { ...rest, version: row.version,
            ...(correctedRunId && await allowed(correctedRunId) ? { correctedRunId } : {}) };
        }
        if (filter.from !== undefined && result.at < filter.from || filter.to !== undefined && result.at >= filter.to) continue;
        items.push(result);
      }
      cursor = page.next;
    } while (cursor);
    const filtered = items.filter(({ status }) => !filter.status || status === filter.status)
      .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    const start = filter.cursor ? filtered.findIndex(({ id }) => id === filter.cursor) + 1 : 0;
    if (filter.cursor && !start) throw invalid();
    const page = filtered.slice(start, start + limit);
    return { ...check(workspace, principal, call, now()), summary: summarize(items),
      items: page, ...(start + page.length < filtered.length && { next: page.at(-1)!.id }) };
  }

  return { edit, submit, list, resolve };
}
