import type { DiagramFormat, DiagramPanel } from "./diagram.js";

/** An authorized display projection. Never include binding IDs, endpoints or upload credentials. */
export interface DiagramChannelView {
  readonly channel: string;
  readonly destination: string;
  readonly format: DiagramFormat | "text";
  readonly panelIds: readonly string[];
  readonly messages: number;
  readonly bodyBytes?: number;
  readonly imageBytes?: number;
  readonly reason?: string;
  readonly suspended?: boolean;
  readonly omitted?: boolean;
  readonly body?: string;
  readonly diagramText?: string;
  readonly pngBase64?: string;
  readonly receiptState?: string;
  readonly imageState?: string;
}

export interface DiagramView {
  readonly runId: string;
  readonly reportId: string;
  readonly digest: string;
  readonly version: string;
  readonly incomplete: boolean;
  readonly totalFindings: number;
  readonly panels: readonly DiagramPanel[];
  readonly channels: readonly DiagramChannelView[];
  readonly canSubmitFeedback?: boolean;
}

/** Retrieved separately after checking access to the selected edge's pinned revision. */
export interface DiagramSourceView {
  readonly side: "base" | "head";
  readonly file: string;
  readonly revision: string;
  readonly line: number;
  readonly firstLine: number;
  readonly text: string;
}
