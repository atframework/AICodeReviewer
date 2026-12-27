import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { DiagramChannelView, DiagramSourceView, DiagramView } from "@aicr/plugin-sdk/browser";
import type { Authorizer } from "@aicr/plugin-sdk/contracts/auth";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { DELIVERY_MEDIA, DIAGRAM_ASSETS, DIAGRAM_COLLECTION, reportFindingId, type DeliveryRecord, type ReviewDiagram,
  type ReviewPipeline } from "@aicr/review";
import { redactSecrets, type LiveDetailsServerOptions } from "@aicr/runtime";

import { readDiagramReview } from "../workers/diagram-feedback-policy.js";
import type { configureRevisionSources } from "./revision-sources.js";

function pinned(kind: RevisionSet["kind"], revision: string) {
  switch (kind) {
    case "git": return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision);
    case "svn": return /^\d+$/u.test(revision);
    case "p4": return /^@(?:[1-9]\d{0,9}|=[1-9]\d{0,9}~[a-f0-9]{64}~[a-f0-9]{64})$/u.test(revision);
  }
}

export function configureDiagramView(options: {
  store: StateStore; pipeline: ReviewPipeline; vcs: ReturnType<typeof configureRevisionSources>;
  authorizer: Authorizer; authorized: (workspace: string) => boolean;
  refreshConfig: () => Promise<void>;
}): NonNullable<LiveDetailsServerOptions["getDiagram"]> {
  const { store, pipeline, vcs } = options;
  const missing = () => createSdkError(ErrorCode.NotFound, "errors.diagram_not_found");
  const deny = () => createSdkError(ErrorCode.Denied, "errors.diagram_denied");
  return async (runId, workspace, principal, call, source): Promise<DiagramView | DiagramSourceView> => {
    if (workspace !== call.scope.workspaceUid || !options.authorized(workspace)) throw deny();
    const { run, deliveries } = await pipeline.getRun(runId, workspace, principal);
    const { report, revisions } = run;
    if (!report || run.runId !== runId || report.runId !== runId || report.revision !== revisions.headRevision ||
        run.intent.repositoryId !== revisions.repositoryId || run.comparison || run.status !== "completed") throw missing();
    const key = { collection: DIAGRAM_COLLECTION, key: runId + ":" + report.reportId };
    const row = await store.read<ReviewDiagram>(key, call);
    const graph = row?.value;
    if (!graph || graph.workspaceUid !== workspace || graph.runId !== runId || graph.reportId !== report.reportId ||
        graph.digest !== digestStructured(graph.panels) ||
        new Set(graph.panels.map(({ findingId }) => findingId)).size !== graph.panels.length ||
        graph.panels.some((p) => !report.findings[p.number - 1] || p.findingId !== reportFindingId(report, p.number - 1) ||
          // IDs are also source and feedback anchors. Replacing them would point to another element.
          [...p.nodes, ...p.edges].some(({ id }) => redactSecrets(id).classes.length))) throw missing();
    const allowed = async (action: string) => (await options.authorizer.decide({ subject: principal, action,
      resource: "workspace:" + workspace + "/runs/" + runId }, call)).effect === "allow";
    if (source) {
      const authorized = async () => {
        await options.refreshConfig();
        if (!options.authorized(workspace) || !await allowed("review:read") ||
            !await allowed("source:read") || !run.contextSourceBinding || run.contextSourceBinding !== vcs.bindingDigest(revisions, call)) throw deny();
      };
      await authorized();
      const panel = graph.panels.find(({ findingId }) => findingId === source.findingId);
      const link = panel?.edges.find(({ id }) => id === source.edge);
      const ref = panel?.sources.find(({ edge }) => edge === source.edge);
      const revision = ref?.side === "base" ? revisions.diffBaseRevision ?? revisions.baseRevision : revisions.headRevision;
      // Removed edges are proved by deleted lines in the pinned diff base.
      const side = link?.version === "removed" ? "base" : link?.version;
      if (!link || !ref || side !== ref.side || !revision || !pinned(revisions.kind, revision) ||
          revision !== ref.revision || !Number.isSafeInteger(ref.line) || ref.line < 1 ||
          /^(?:\/|[a-z]+:)|[\\\0]|(?:^|\/)\.\.?(?:\/|$)/iu.test(ref.file)) throw missing();
      const firstLine = Math.max(1, ref.line - 4);
      // Missing objects and VCS diagnostics must not disclose local paths,
      // command arguments or source content in an HTTP error.
      let read;
      try {
        read = await vcs.toolsFor(revisions).readRange({
          repo: revisions.repositoryId, ...(revisions.repositoryPath && { repositoryPath: revisions.repositoryPath }),
          path: ref.file, revision, range: { unit: "lines", start: firstLine, end: ref.line + 4 },
        }, call);
      } catch {
        call.signal.throwIfAborted();
        throw missing();
      }
      const bytes = vcs.readBody(read.id);
      if (!bytes || !bytes.length || bytes.length > 32_768 || bytes.includes(0) || read.revision !== revision ||
          read.path !== ref.file || read.scope !== "vcs:" + revisions.kind + ":" + workspace) throw missing();
      const text = bytes.toString("utf8");
      const line = text.replace(/\r?\n$/u, "").split(/\r?\n/u)[ref.line - firstLine];
      if (line === undefined || ref.digest !== undefined && ref.digest !== digestStructured(line)) throw missing();
      await authorized();
      if ((await store.read(key, call))?.version !== row?.version) throw missing();
      return { side: ref.side, file: redactSecrets(ref.file).redacted, revision, line: ref.line, firstLine, text: redactSecrets(text).redacted };
    }
    const channels: DiagramChannelView[] = [];
    if (await allowed("config:read")) {
      let remaining = 3_000_000;
      for (const item of deliveries) {
        const { target, presentation, deliveryId } = item;
        if (!target.diagram || item.workspaceUid !== workspace || item.runId !== runId || !deliveryId.startsWith(runId + ":") ||
            presentation?.diagramDigest && presentation.diagramDigest !== graph.digest) continue;
        const format = presentation?.format ?? "text";
        const image = presentation?.pendingImage ? (await store.read<DeliveryRecord>({
          collection: DELIVERY_MEDIA, key: deliveryId + ":image",
        }, call))?.value : undefined;
        const state = await readDiagramReview(store, run.intent.repositoryId, graph, target.channel, format === "text" ? "ascii" : format, call);
        const png = format === "png" && remaining > 0 ? await readAsset(store, deliveryId, workspace, call) : undefined;
        const show = png && png.length <= remaining;
        if (show) remaining -= png.length;
        const preview = await store.read<{ workspaceUid: string; text: string; extra?: string }>({
          collection: DIAGRAM_ASSETS, key: deliveryId + ":notice",
        }, call);
        const body = preview?.value.workspaceUid === workspace ? preview.value : undefined;
        channels.push({ channel: target.channel, destination: target.destination, format, panelIds: presentation?.panelIds ?? [],
          messages: item.attempts + (image?.attempts ?? 0), receiptState: item.state, ...(image && { imageState: image.state }),
          ...(item.intent && { bodyBytes: item.intent.bodyBytes ?? 0 }), ...(presentation?.imageBytes && { imageBytes: presentation.imageBytes }),
          ...(show && { pngBase64: png }), ...(body && { body: redactSecrets(body.text).redacted,
            ...(body.extra && { diagramText: redactSecrets(body.extra).redacted }) }),
          ...(presentation?.reason && { reason: presentation.reason }), omitted: format === "text", suspended: state.suspended || !!state.excluded.length });
      }
    }
    if (!options.authorized(workspace) || !await allowed("review:read") ||
        (channels.length && !await allowed("config:read"))) throw deny();
    return { runId, reportId: graph.reportId, version: graph.version, digest: graph.digest, incomplete: graph.incomplete,
      panels: graph.panels.map(({ sources: _sources, stateObject: _object, ...panel }) => ({
        ...panel, title: redactSecrets(panel.title).redacted,
        ...(panel.constraint && { constraint: redactSecrets(panel.constraint).redacted }),
        nodes: panel.nodes.map((node) => ({ ...node, label: redactSecrets(node.label).redacted })),
        edges: panel.edges.map((edge) => ({ ...edge, label: redactSecrets(edge.label).redacted })),
      })), totalFindings: graph.totalFindings,
      channels, canSubmitFeedback: await allowed("feedback:write") };
  };
}

async function readAsset(store: StateStore, deliveryId: string, workspace: string, call: Call) {
  const asset = await store.read<{ workspaceUid: string; png: string; digest: string }>({
    collection: DIAGRAM_ASSETS, key: deliveryId + ":png",
  }, call);
  return asset?.value.workspaceUid === workspace && digestStructured(asset.value.png) === asset.value.digest
    ? asset.value.png : undefined;
}
