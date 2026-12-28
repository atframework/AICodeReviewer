import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { PluginHost } from "@aicr/plugin-host";
import { createSdkError, digestStructured, ErrorCode, Port, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { DiagramArtifact, DiagramFormat, DiagramPanel } from "@aicr/plugin-sdk/contracts/diagram";
import { reportAnchor, singleMessageLimits, type Delivery, type DeliveryInput,
  type PresentationLimits, type StagePreparation } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit, StatePrecondition, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { DELIVERY_MEDIA, DIAGRAM_ASSETS, DIAGRAM_COLLECTION, diagramRound, narrowLimits, type DeliveryPresentation,
  type DeliveryRecord, type DiagramPolicy, type ReviewDelivery, type ReviewDiagram, type ReviewRunRecord } from "@aicr/review";
import { redactSecrets } from "@aicr/runtime";
import { readDiagramReview } from "../workers/diagram-feedback-policy.js";

export interface NoticeExtra {
  readonly capture?: (body: string, issueState?: "open" | "closed") => void;
  readonly restore?: string;
  readonly text?: string;
  readonly png?: Buffer;
  readonly imageKey?: string;
  readonly alt?: string;
}

interface Options {
  readonly store: StateStore;
  readonly host: PluginHost;
  readonly record: DeliveryRecord;
  readonly workspaceUid: WorkspaceUid;
  readonly now: () => number;
  readonly create: (extra?: NoticeExtra) => Delivery;
  readonly current: DiagramPolicy;
  readonly admitted: DiagramPolicy;
  readonly upload?: Delivery;
  readonly rateKey?: string;
  readonly uploadRateKey?: string;
}

interface ConfirmedDiagram {
  readonly digest: string;
  readonly round: number;
  readonly receipt: string;
  readonly runId: string;
}

const CONFIRMED = "review_diagram_confirmed";
const MAX_IMAGE = 1_800_000;
const MAX_PIXELS = 5_000_000;

// A candidate must cover the same visible issues and the same private evidence.
// Resolve local node IDs before hashing. A legacy line with no proof stays bound
// to its exact revision and cannot match a different head.
export function diagramFingerprint(graph: ReviewDiagram, shown: readonly DiagramPanel[], run: ReviewRunRecord,
  policy: DiagramPolicy, format: DiagramFormat, revision: string) {
  const panels = shown.map((display) => {
    const panel = graph.panels.find((p) => p.findingId === display.findingId)!;
    const indices = new Map(panel.nodes.map((node, i) => [node.id, i]));
    const finding = run.report?.findings[panel.number - 1];
    return [panel.number, panel.findingId, panel.kind, panel.severity, panel.constraint ?? null, panel.stateObject ?? null, finding?.cause ?? null,
      panel.nodes.map(({ id, kind, label }, i) => [kind, label, display.nodes[i]?.label, panel.risk === id]),
      panel.edges.map(({ id, from, to, kind, label, step, version }, i) => {
        const e = panel.sources.find((source) => source.edge === id)!;
        return [indices.get(from), indices.get(to), kind, label, display.edges[i]?.label, step ?? null, version, id === panel.risk,
          e.file, e.line, e.side, e.digest ?? e.revision];
      })];
  });
  return digestStructured([panels, graph.incomplete, graph.totalFindings, run.report?.uncoveredNodes ?? [], format, policy, revision]);
}

// The window and the send reservation are committed together. Two replicas
// racing for the last slot cannot both reach the network.
export async function reserveDiagramSend(store: StateStore, id: string, provider: string, upload: boolean,
  now: number, call: Call): Promise<StateCommit> {
  const key = { collection: "review_output_window", key: id };
  const row = await store.read<number[]>(key, call);
  const timestamps = (row?.value ?? []).filter((at) => at > now - 60_000);
  const [second, minute] = upload ? [50, 1000] : provider === "feishu" ? [5, 100] : [20, 20];
  if (timestamps.length >= minute || timestamps.filter((at) => at > now - 1000).length >= second) {
    throw createSdkError(ErrorCode.QuotaExceeded, "errors.output_window_full");
  }
  return { preconditions: [{ ...key, expectedVersion: row?.version ?? null }],
    mutations: [{ ...key, op: "put", value: [...timestamps, now] }] };
}

function safeSymbol(label: string) {
  return /^[\p{L}_][\p{L}\p{N}_:.]{0,95}$/u.test(label) && !/\d{6}|(?:token|secret|password|api_?key)|^gh[pousr]_/iu.test(label) &&
    redactSecrets(label).redacted === label;
}

/** Build the allowlisted view before a renderer, a cache or a fallback sees any label. */
export function presentationPanels(graph: ReviewDiagram, policy: DiagramPolicy): DiagramPanel[] {
  const english = policy.locale === "en";
  const aliases = new Map<string, number>();
  const fields = new Map<string, number>();
  const alias = (map: Map<string, number>, key: string) => {
    if (!map.has(key)) map.set(key, map.size + 1);
    return map.get(key)!;
  };
  return graph.panels.map(({ number, severity, risk, kind, findingId, nodes, edges, constraint, stateObject }) => {
    const display = nodes.map(({ id, kind, label }, index) => {
      if (policy.labels === "masked" && kind === "data") {
        const [object, ...path] = label.split(".");
        const name = String.fromCharCode(64 + alias(aliases, object!));
        const field = path.length ? alias(fields, label) : undefined;
        return { id, kind, label: english ? "Table " + name + (field ? " field " + field : "")
          : "表 " + name + (field ? " 的字段 " + field : "") };
      }
      const visible = policy.labels === "masked" ? label.split(/::|\./u).at(-1)! : label;
      return { id, kind, label: safeSymbol(visible) ? visible : (english ? "Node " : "节点 ") + (index + 1) };
    });
    // A title or condition can contain arbitrary source values. Derive captions
    // from the same symbols and keep only short, verified action names.
    const end = display.find((node) => node.id === risk || node.id === edges.find((edge) => edge.id === risk)?.to);
    const object = stateObject && (policy.labels === "symbols" && safeSymbol(stateObject)
      ? stateObject : (english ? "Object " : "对象 ") + alias(aliases, stateObject));
    const title = [object, (end ?? display[0]!).label].filter(Boolean).join(" ").slice(0, 96);
    const permitted = (label: string) => safeSymbol(label) && (policy.labels !== "masked" ||
      !nodes.some((node) => node.kind === "data" && node.label.split(".").some((part) => label.includes(part))) &&
      !(stateObject && label.includes(stateObject)));
    return {
      findingId, number, severity, risk, kind, nodes: display, title,
      ...(constraint && permitted(constraint) && { constraint }),
      edges: edges.map((edge) => ({ ...edge, label: permitted(edge.label) ? edge.label : "" })),
    };
  });
}

// Collapse only unambiguous, byte-identical context lines. Keep both evidence
// references on the server so a maintainer can still compare the two revisions.
function displayedEdges(panel: DiagramPanel, graph: ReviewDiagram): DiagramPanel {
  if (panel.kind !== "flow" || !panel.edges.some((edge) => edge.version === "base")) return panel;
  const original = graph.panels.find((candidate) => candidate.findingId === panel.findingId)!;
  const matching = new Map<string, string[]>();
  for (const edge of original.edges) {
    const source = original.sources.find(({ edge: id }) => id === edge.id);
    if (!source?.digest) continue;
    const key = digestStructured([source.file, source.line, source.digest, edge.from, edge.to, edge.kind, edge.label]);
    const group = matching.get(key) ?? [];
    group.push(edge.id);
    matching.set(key, group);
  }
  const skip = new Set<string>();
  const shared = new Set<string>();
  for (const group of matching.values()) {
    if (group.length !== 2) continue;
    const a = panel.edges.find((edge) => edge.id === group[0])!;
    const b = panel.edges.find((edge) => edge.id === group[1])!;
    if (a.version === b.version) continue;
    shared.add(b.id === panel.risk ? b.id : a.id);
    skip.add(b.id === panel.risk ? a.id : b.id);
  }
  if (!skip.size) return panel;
  return { ...panel, edges: panel.edges.filter(({ id }) => !skip.has(id)).map((edge) =>
    shared.has(edge.id) ? { ...edge, version: "shared" } : edge) };
}

function validPng(artifact: Extract<DiagramArtifact, { format: "png" }>, limit: number) {
  const bytes = Buffer.from(artifact.png);
  return bytes.length >= 33 && bytes.length <= limit && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
    bytes.subarray(12, 16).toString() === "IHDR" && [4, 6].includes(bytes[25]!) &&
    bytes.readUInt32BE(16) === artifact.width && bytes.readUInt32BE(20) === artifact.height &&
    artifact.width > 0 && artifact.height > 0 && artifact.width <= 1500 && artifact.height <= 4096 &&
    artifact.width * artifact.height <= MAX_PIXELS;
}

export function presentReview(options: Options): ReviewDelivery {
  const { store, host, current, admitted, workspaceUid, record, create } = options;
  const { deliveryId, target, runId } = record;
  const provider = target.channel.replace(/^@aicr\/plugin-integration-/u, "");
  const repository = ["github", "gitlab", "gitea"].includes(provider);
  const policy: DiagramPolicy = {
    ...admitted, maxMessages: Math.min(admitted.maxMessages, current.maxMessages),
    labels: current.labels === "masked" ? "masked" : admitted.labels,
    mode: current.mode === "ascii" ? "ascii" :
      provider === "gitea" && current.mode === "auto" && admitted.mode === "mermaid" ? "auto" : admitted.mode,
  };
  const canUpload = provider === "feishu" && options.upload && current.uploadBinding === admitted.uploadBinding;
  const primary = create();
  const limits: PresentationLimits = {
    ...primary.getPresentationLimits?.() ?? singleMessageLimits(),
    maxMessages: policy.maxMessages,
    maxImageBytes: MAX_IMAGE,
    formats: admitted.version !== current.version ? [] : policy.mode === "ascii" || (!repository && policy.mode === "mermaid")
      ? ["ascii"] : repository
      ? provider !== "gitea" || policy.mode === "mermaid" ? ["mermaid", "ascii"] : ["ascii"]
      : canUpload || (provider === "wecom" && policy.maxMessages === 2) ? ["png", "ascii"] : ["ascii"],
  };
  const assetKey = { collection: DIAGRAM_ASSETS, key: deliveryId + ":png" };
  const savePng = (asset: Buffer): StateCommit => {
    const png = asset.toString("base64");
    return { preconditions: [], mutations: [
      { ...assetKey, op: "put", value: { png, workspaceUid, digest: digestStructured(png) }, expectedVersion: null },
    ] };
  };
  const graphKey = { collection: DIAGRAM_COLLECTION, key: runId + ":rpt-" + runId };
  const runKey = { collection: "review_run", key: runId };
  const policyDigest = digestStructured([policy, current.version, !!canUpload]);
  let uploading = record.presentation?.part === "upload" && !record.uploaded;
  const sendTo = () => {
    if (!uploading) return primary;
    if (!canUpload) throw createSdkError(ErrorCode.Denied, "errors.diagram_upload_revoked");
    return options.upload!;
  };

  async function prepare(input: DeliveryInput, call: Call, stage?: StagePreparation) {
    const effective = narrowLimits(limits, "formats" in input.policy ? input.policy as unknown as PresentationLimits : undefined);
    const part = record.presentation?.part === "image" ? "image" : "body";
    const canAttach = effective.formats.includes("png") && effective.maxImageBytes > 0 &&
      (provider !== "wecom" || effective.maxMessages >= 2);
    const sent = provider === "wecom" && part === "body" && canAttach && options.rateKey
      ? (await store.read<number[]>({ collection: "review_output_window", key: options.rateKey }, call))?.value : undefined;
    const pngAllowed = canAttach && (!sent || sent.filter((at) => at > options.now() - 60_000).length <= 18);
    const prepareNotice = async (info: Partial<DeliveryPresentation>, extra?: NoticeExtra, asset?: Buffer) => {
      const staged: StateCommit[] = [];
      const capture = (text: string, issueState?: "open" | "closed") => staged.push({ preconditions: [], mutations: [
        { collection: DIAGRAM_ASSETS, key: deliveryId + ":notice", op: "put",
          value: { workspaceUid, text, ...(issueState && { issueState }), ...(extra?.text && { extra: extra.text }) } },
      ] });
      const restore = record.presentation?.reason === "policy_changed" ? deliveryId : undefined;
      const intent = await create({ ...extra, capture, ...(restore && { restore }) }).prepare(input, call, (change) => staged.push(change));
      if (asset) staged.push(savePng(asset));
      const change: StateCommit = { preconditions: staged.flatMap((s) => s.preconditions), mutations: staged.flatMap((s) => s.mutations) };
      if (stage) stage(change);
      else if (staged.length) await store.commit(change, call);
      return { ...intent, presentation: { part, limits: effective, format: "text", ...info } satisfies DeliveryPresentation };
    };
    if (part === "image") {
      const asset = await store.read<{ png: string; workspaceUid: string; digest: string }>(assetKey, call);
      if (!pngAllowed || asset?.value.workspaceUid !== workspaceUid || digestStructured(asset.value.png) !== asset.value.digest) {
        throw createSdkError(ErrorCode.Denied, "errors.diagram_asset_unavailable");
      }
      const png = Buffer.from(asset.value.png, "base64");
      if (png.length > effective.maxImageBytes) throw createSdkError(ErrorCode.Denied, "errors.diagram_budget_exceeded");
      return prepareNotice({ ...record.presentation, limits: effective }, { png });
    }
    const fallback = (reason: string) => prepareNotice({ reason });
    if (!effective.formats.length || admitted.version !== current.version) return fallback(record.presentation?.reason ?? "disabled");

    const graph = (await store.read<ReviewDiagram>(graphKey, call))?.value;
    if (graph?.workspaceUid !== workspaceUid || graph.reportId !== input.resultRef || graph.runId !== runId ||
        graph.version !== admitted.version || graph.digest !== digestStructured(graph.panels)) return fallback("no_evidence");
    const run = (await store.read<ReviewRunRecord>(runKey, call))?.value;
    if (run?.workspaceUid !== workspaceUid || run.status !== "completed" || run.comparison) return fallback("no_evidence");
    const { intent } = run;
    const clock = diagramRound(run);
    const head = clock && pngAllowed && !repository && target.binding
      ? await store.read<{ runId: string }>(clock, call) : undefined;
    const scope = head?.value.runId === runId
      ? digestStructured([clock!.key, provider, target.destination, target.binding, target.feedbackAppDigest ?? null, policy]) : undefined;
    const prior = scope && head && head.version > 1
      ? (await store.read<ConfirmedDiagram>({ collection: CONFIRMED, key: scope + ":" + (head.version - 1) }, call))?.value : undefined;
    const panels = presentationPanels(graph, policy);
    const start = Date.now();
    const deadlineMs = start + Math.min(8000, Math.max(0, call.deadlineMs - options.now()));
    const english = policy.locale === "en";
    const caption = (shown: readonly DiagramPanel[]) => shown.map((p) => "#" + p.number + " " + p.findingId).join(" · ");
    const renderer = await Promise.resolve().then(() => host.listContributions(Port.ReportDiagram, { workspaceId: call.scope.workspaceId })
      .find((entry) => entry.instanceId === "review-diagram" && entry.contributionId === "review-diagram")).catch(() => undefined);
    if (!renderer || !host.isAuthorized(call.scope.workspaceId, renderer.instanceId) ||
        renderer.installationRevision !== admitted.rendererRevision) return fallback("renderer_unavailable");

    async function render(format: DiagramFormat, shown: readonly DiagramPanel[]): Promise<DiagramArtifact> {
      const timeoutMs = deadlineMs - Date.now();
      if (timeoutMs <= 0) return { format: "none", reason: "timeout" };
      const pinId = "diagram-" + randomUUID();
      let acquired = false;
      try {
        const pin = host.acquireRunPin(pinId, call.scope.workspaceId);
        acquired = true;
        const signal = AbortSignal.any([call.signal, pin.signal, AbortSignal.timeout(timeoutMs)]);
        const { queueLease: _lease, ...base } = call;
        return await renderer!.impl.render({
          reportAnchor: reportAnchor(input.resultRef), format, panels: shown.map((panel) => displayedEdges(panel, graph!)), locale: policy.locale,
          incomplete: graph!.incomplete, totalFindings: graph!.totalFindings,
          limits: { maxWidth: 1500, maxHeight: 4096,
            maxBytes: format === "png" ? effective.maxImageBytes : effective.maxBodyBytes, timeoutMs },
        }, { ...base, fence: 0, signal, deadlineMs, permissionHandle: "perm-render",
          scope: { ...call.scope, instanceId: renderer!.instanceId, generation: pin.generation, signal, deadlineMs } });
      } catch {
        call.signal.throwIfAborted();
        return { format: "none", reason: "unavailable" };
      } finally {
        if (acquired) await host.releaseRunPin(pinId).catch(() => {});
      }
    }

    let suspended = false;
    for (const format of effective.formats) {
      if (format === "png" && !pngAllowed) continue;
      const review = await readDiagramReview(store, intent.repositoryId, graph, target.channel, format, call);
      if (review.suspended) { suspended = true; continue; }
      const allowed = panels.filter(({ findingId }) => !review.excluded.includes(findingId));
      for (let count = allowed.length; count > 0; count--) {
        const shown = allowed.slice(0, count);
        const digest = diagramFingerprint(graph, shown, run, policy, format, review.revision);
        const info: DeliveryPresentation = { part, format, limits: effective, policyDigest,
          revision: review.revision, panelIds: shown.map((panel) => panel.findingId),
          digest, diagramDigest: graph.digest, ...(format === "png" && scope && head && { scope, round: head.version }) };
        const note = caption(shown);
        try {
          if (format === "png" && !record.uploaded && prior && prior.digest === digest && prior.receipt &&
              prior.round === head!.version - 1 && await store.read({ collection: DIAGRAM_COLLECTION, key: prior.runId + ":rpt-" + prior.runId }, call)) {
            const unchanged = { ...info, reason: "diagram_unchanged", format: "text" as const,
              originalReceipt: prior.receipt, originalRunId: prior.runId };
            try {
              return await prepareNotice(unchanged, { text: english ? "Diagram unchanged" : "图示未变" });
            } catch (error) {
              if (!(error instanceof SdkError) || error.messageKey !== "errors.diagram_budget_exceeded") throw error;
              return prepareNotice(unchanged);
            }
          }
          if (record.uploaded && format === "png") {
            const saved = (await store.read<DeliveryRecord>({ collection: DELIVERY_MEDIA, key: deliveryId + ":upload" }, call))?.value;
            if (saved?.state !== "confirmed" || saved.workspaceUid !== workspaceUid || saved.presentation?.digest !== digest ||
                !saved.receipt?.remoteRef) continue;
            const { width, height, imageBytes } = saved.presentation;
            if (!imageBytes || imageBytes > effective.maxImageBytes) continue;
            return await prepareNotice({ ...info, imageBytes, ...(width && height && { width, height }) },
              { imageKey: saved.receipt.remoteRef, alt: note });
          }
          // The renderer already retries a large PNG at its readable lower resolution.
          let artifact = await render(format, shown);
          // Back off only while the local worker pool is full, before staging any external write.
          if (format === "png") {
            for (const waitMs of [100, 250, 500]) {
              if (artifact.format !== "none" || artifact.reason !== "busy" || Date.now() + waitMs >= deadlineMs) break;
              await delay(waitMs, undefined, { signal: call.signal });
              artifact = await render(format, shown);
            }
            if (artifact.format === "none" && artifact.reason === "busy") return fallback("renderer_busy");
          }
          if (artifact.format === "none" || artifact.format !== format) {
            if (format === "png" && (artifact.format !== "none" || artifact.reason !== "too_large")) break;
            continue;
          }
          if (artifact.format === "png") {
            if (!validPng(artifact, effective.maxImageBytes)) break;
            const image = { ...info, width: artifact.width, height: artifact.height, imageBytes: artifact.png.length };
            if (canUpload) {
              // Reserve room for a maximum-length platform key before authorizing any upload.
              await create({ imageKey: "img_" + "a".repeat(250), alt: note }).prepare(input, call, () => {});
              const changes = [savePng(Buffer.from(artifact.png))];
              const frozen = await options.upload!.prepare({ ...input, policy: { png: artifact.png, maxImageBytes: effective.maxImageBytes } },
                call, (step) => changes.push(step));
              const change = { mutations: changes.flatMap((s) => s.mutations), preconditions: changes.flatMap((s) => s.preconditions) };
              if (stage) stage(change);
              else await store.commit(change, call);
              uploading = true;
              return { ...frozen, presentation: { ...image, part: "upload" as const } };
            }
            if (provider === "wecom") return await prepareNotice({ ...image, pendingImage: true }, undefined, Buffer.from(artifact.png));
            break;
          }
          if (!artifact.text || Buffer.byteLength(artifact.text) > effective.maxBodyBytes) continue;
          const fenced = format === "mermaid";
          if (fenced && (!artifact.text.startsWith("```mermaid\n") || !artifact.text.endsWith("```") ||
              artifact.text.match(/```/gu)?.length !== 2)) continue;
          if (!fenced && /[`@<>]/u.test(artifact.text.replaceAll("->", ""))) continue;
          const rendered = !fenced && repository ? "```text\n" + artifact.text + "\n```" : artifact.text;
          const safe = provider === "slack" ? rendered.replaceAll("&", "&amp;").replaceAll(">", "&gt;") : rendered;
          return await prepareNotice(info, { text: note + "\n" + safe });
        } catch (error) {
          if (error instanceof SdkError && error.messageKey === "errors.diagram_budget_exceeded") continue;
          if (error instanceof SdkError && error.messageKey === "errors.feishu_invalid_image") break;
          throw error;
        }
      }
    }
    return fallback(suspended ? "diagram_suspended" : "budget_exceeded");
  }

  return {
    getPresentationLimits: () => limits,
    prepare,
    send: (intent, call) => sendTo().send(intent, call),
    // Upload has no readback API. An interrupted upload may proceed to the
    // first chat message, never to another upload.
    ...(uploading ? { reconcile: async (intent, call) => ({
      id: "unknown-" + intent.id, operationId: call.operationId, state: "unknown" as const, digest: intent.digest,
      at: options.now(), reasonCode: "upload_unknown",
    }) } : primary.reconcile && { reconcile: (intent, call) => primary.reconcile!(intent, call) }),
    async beforeWrite(next, call) {
      const p = next.presentation;
      const preconditions: StatePrecondition[] = [];
      if (p?.diagramDigest) {
        const graph = await store.read<ReviewDiagram>(graphKey, call);
        const run = await store.read<ReviewRunRecord>(runKey, call);
        const format = p.format === "text" ? "png" : p.format;
        if (!graph || graph.value.digest !== p.diagramDigest || graph.value.workspaceUid !== workspaceUid ||
            graph.value.digest !== digestStructured(graph.value.panels) || run?.value.workspaceUid !== workspaceUid ||
            policyDigest !== p.policyDigest || !limits.formats.includes(format) ||
            !host.isAuthorized(call.scope.workspaceId, "review-diagram") ||
            !host.listContributions(Port.ReportDiagram, { workspaceId: call.scope.workspaceId }).some((item) =>
              item.instanceId === "review-diagram" && item.installationRevision === admitted.rendererRevision)) {
          throw createSdkError(ErrorCode.Denied, "errors.diagram_replan");
        }
        const decision = await readDiagramReview(store, run.value.intent.repositoryId, graph.value, target.channel, format, call);
        if (decision.suspended || decision.revision !== p.revision || p.panelIds?.some((id) => decision.excluded.includes(id))) {
          throw createSdkError(ErrorCode.Denied, "errors.diagram_replan");
        }
        preconditions.push({ ...graphKey, expectedVersion: graph.version }, ...decision.preconditions);
      }
      const rateKey = uploading ? options.uploadRateKey : options.rateKey;
      const rate = rateKey && (provider === "wecom" || provider === "feishu")
        ? await reserveDiagramSend(store, rateKey, provider, uploading, options.now(), call) : undefined;
      return { preconditions: [...preconditions, ...(rate?.preconditions ?? [])], mutations: rate?.mutations ?? [] };
    },
    async onReceipt(next, call) {
      const p = next.presentation;
      if (!p?.scope || !p.round || !p.digest || !next.receipt || p.pendingImage || p.part === "upload") return;
      const graph = await store.read<ReviewDiagram>(graphKey, call);
      if (!graph || graph.value.digest !== p.diagramDigest) return;
      const key = { collection: CONFIRMED, key: p.scope + ":" + p.round };
      const value: ConfirmedDiagram = { digest: p.digest, round: p.round,
        receipt: p.originalReceipt ?? next.receipt.digest, runId: p.originalRunId ?? runId };
      return { preconditions: [{ ...graphKey, expectedVersion: graph.version }], mutations: [{ ...key, op: "put", value, expectedVersion: null }] };
    },
  };
}
