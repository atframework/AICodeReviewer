import type { Call } from "../schemas/index.js";

/** A renderer receives display labels only. Source, revisions and raw values stay with the host. */
export type DiagramKind = "flow" | "sequence" | "state";
export type DiagramFormat = "mermaid" | "ascii" | "png";
export type DiagramNodeKind = "entry" | "function" | "interface" | "data" | "participant" | "state";
export type DiagramRelation = "call" | "read" | "write" | "branch" | "return" | "message" | "transition";

export interface DiagramNode {
  readonly id: string;
  readonly kind: DiagramNodeKind;
  readonly label: string;
}

export interface DiagramEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: DiagramRelation;
  readonly label: string;
  readonly version: "base" | "head" | "shared" | "removed";
  readonly step?: number;
  readonly parallel?: string;
}

export interface DiagramPanel {
  readonly findingId: string;
  readonly number: number;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly title: string;
  readonly kind: DiagramKind;
  readonly nodes: readonly DiagramNode[];
  readonly edges: readonly DiagramEdge[];
  /** The ID of a node or edge within this panel. */
  readonly risk: string;
  readonly constraint?: string;
}

export interface DiagramRequest {
  readonly reportAnchor?: string;
  readonly panels: readonly DiagramPanel[];
  readonly locale: "zh-CN" | "en";
  readonly format: DiagramFormat;
  readonly totalFindings: number;
  readonly incomplete: boolean;
  readonly limits: {
    readonly maxBytes: number;
    readonly maxWidth: number;
    readonly maxHeight: number;
    readonly timeoutMs: number;
  };
}

export type DiagramArtifact =
  | { readonly format: "mermaid" | "ascii"; readonly text: string }
  | { readonly format: "png"; readonly png: Uint8Array; readonly width: number; readonly height: number; readonly originalBytes: number }
  | { readonly format: "none"; readonly reason: "unavailable" | "invalid" | "timeout" | "busy" | "too_large" };

export interface ReportDiagram {
  render(input: DiagramRequest, call: Call): Promise<DiagramArtifact>;
}
