import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { DiagramFormat } from "@aicr/plugin-sdk/contracts/diagram";
import type { DiagramFeedbackItem } from "@aicr/plugin-sdk/contracts/diagram-feedback";
import type { StateMutation, StatePrecondition, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { EvidencePanel, ReviewDiagram } from "@aicr/review";

const POLICY = "review_diagram_suspension";
const provider = (name: string) => name.replace(/^@aicr\/plugin-integration-/u, "");
const layout = (name: string, format: DiagramFormat) => [provider(name), format] as const;

interface Decision {
  readonly id: string;
  readonly whole: boolean;
}

// Presentation IDs, report numbering and image bytes change between rounds.
// Use the actual relationships, symbols and source coordinates. A new head
// commit by itself must not lift a decision about unchanged evidence.
function signature(panel: EvidencePanel) {
  const symbols = new Map(panel.nodes.map(({ id, kind, label }) => [id, [kind, label]]));
  const evidence = new Map(panel.sources.map(({ edge, file, side, line, digest }) => [edge, [file, side, line, digest ?? null]]));
  return digestStructured([panel.kind, panel.stateObject ?? null, panel.constraint ?? null, panel.edges.map((edge) =>
    digestStructured([symbols.get(edge.from), symbols.get(edge.to), edge.kind, edge.label, edge.version,
      edge.step ?? null, evidence.get(edge.id), [edge.from, edge.to, edge.id].indexOf(panel.risk)])).sort()]);
}

function keyFor(workspace: string, repository: string, panel: EvidencePanel, target?: readonly string[]) {
  return { collection: POLICY, key: digestStructured([workspace, repository, signature(panel), target ?? null]) };
}

/** Include revision in round deduplication and preconditions in the final
 * write reservation. Empty policy rows retain a version after restoration. */
export async function readDiagramReview(
  store: StateStore, repositoryId: string, diagram: ReviewDiagram, channel: string, format: DiagramFormat, call: Call,
) {
  const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
  if (workspace !== diagram.workspaceUid || !repositoryId) throw createSdkError(ErrorCode.Denied, "errors.feedback_denied");
  const blocked = new Set<string>();
  const versions = new Map<string, StatePrecondition>();
  const rows = new Map<string, readonly Decision[]>();
  let whole = false;
  for (const panel of diagram.panels) {
    for (const target of [undefined, layout(channel, format)]) {
      const key = keyFor(workspace, repositoryId, panel, target);
      if (!rows.has(key.key)) {
        const row = await store.read<Decision[]>(key, call);
        rows.set(key.key, row?.value ?? []);
        versions.set(key.key, { ...key, expectedVersion: row?.version ?? null });
      }
      const decisions = rows.get(key.key)!;
      if (decisions.length) blocked.add(panel.findingId);
      if (decisions.some(({ whole }) => whole)) whole = true;
    }
  }
  const preconditions = [...versions.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    revision: digestStructured(preconditions.filter(({ expectedVersion }) => expectedVersion !== null)),
    suspended: whole || diagram.panels.every((panel) => blocked.has(panel.findingId)),
    excluded: [...blocked], preconditions,
  };
}

export async function changeDiagramReview(
  store: StateStore, repositoryId: string, diagram: ReviewDiagram,
  item: Omit<DiagramFeedbackItem, "version">, call: Call,
): Promise<StateMutation[]> {
  const panels = diagram.panels.filter((panel) => item.findingId ? panel.findingId === item.findingId :
    item.panelIds.includes(panel.findingId));
  const target = item.scope === "layout" && item.format && item.format !== "report" ? layout(item.provider, item.format) : undefined;
  if (!panels.length || (item.scope === "layout" && !target)) throw createSdkError(ErrorCode.InvalidContract, "errors.feedback_invalid");
  const mutations = new Map<string, StateMutation>();
  for (const panel of panels) {
    const key = keyFor(diagram.workspaceUid, repositoryId, panel, target);
    if (mutations.has(key.key)) continue;
    const row = await store.read<Decision[]>(key, call);
    const value = (row?.value ?? []).filter(({ id }) => id !== item.id);
    if (item.status === "confirmed") value.push({ id: item.id, whole: !item.findingId });
    mutations.set(key.key, { ...key, op: "put", value, expectedVersion: row?.version ?? null });
  }
  return [...mutations.values()];
}
