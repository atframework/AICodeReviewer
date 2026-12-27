import { z } from "zod";

import type { DiagramFormat } from "./diagram.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().min(1).max(160).regex(/^[\w.:-]+$/u);
const category = z.enum(["incorrect", "incomplete"]);
const scope = z.enum(["relation", "layout"]);

/** IDs refer to a saved diagram. Clients never supply paths, revisions or panels. */
export const diagramFeedbackSchema = z.strictObject({
  runId: identifier,
  reportId: identifier,
  digest,
  category,
  requestId: identifier,
  findingId: z.string().regex(/^[a-f0-9]{16}$/u).optional(),
  elementId: z.string().min(1).max(128).optional(),
  text: z.string().trim().max(512).optional(),
}).refine((request) => !request.elementId || !!request.findingId);

const review = {
  id: digest,
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(512),
};

export const diagramFeedbackReviewSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...review, action: z.literal("confirm"), scope }),
  z.strictObject({ ...review, action: z.literal("dismiss") }),
  z.strictObject({ ...review, action: z.literal("revoke") }),
  z.strictObject({ ...review, action: z.literal("correct"), correctedRunId: identifier }),
]);

export type DiagramFeedbackSubmission = z.infer<typeof diagramFeedbackSchema>;
export type DiagramFeedbackReview = z.infer<typeof diagramFeedbackReviewSchema>;

export interface DiagramFeedbackItem {
  readonly id: string;
  readonly version: number;
  readonly category: DiagramFeedbackSubmission["category"];
  readonly provider: string;
  readonly at: number;
  readonly text: string;
  readonly runId?: string;
  readonly reportId?: string;
  readonly digest?: string;
  readonly diagramVersion?: string;
  readonly format?: DiagramFormat | "report";
  readonly panelIds: readonly string[];
  readonly findingId?: string;
  readonly elementId?: string;
  readonly status: "pending" | "confirmed" | "dismissed" | "revoked" | "corrected" | "unresolved";
  readonly reason?: string;
  readonly scope?: "relation" | "layout";
  readonly correctedRunId?: string;
  readonly withdrawn?: true;
}

export interface DiagramFeedbackView {
  readonly canSubmit: boolean;
  readonly canReview: boolean;
  readonly items: readonly DiagramFeedbackItem[];
  readonly next?: string;
  readonly summary: {
    readonly active: number;
    readonly diagrams: number;
    readonly pending: number;
    readonly confirmed: number;
    readonly dismissed: number;
    readonly corrected: number;
    readonly revoked: number;
    readonly unresolved: number;
    readonly unresolvedReasons: Readonly<Record<string, number>>;
  };
}
