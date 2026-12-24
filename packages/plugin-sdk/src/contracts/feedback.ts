import type { Call, Change, Receipt } from "../schemas/index.js";
import type { CaseSet, Trial } from "./evaluation.js";
import type { Envelope, Principal } from "./ingress.js";

export interface FeedbackEvent {
  readonly sourceEventId: string;
  readonly externalObjectId: string;
  readonly actor: Principal;
  readonly action: "confirm" | "reject" | "comment" | "edit" | "withdraw" | "reopen" | "close";
  readonly text?: string;
  readonly at: number;
}

export interface Feedback {
  normalize(envelope: Envelope, call: Call): Promise<FeedbackEvent>;
  correlate(externalObjectId: string, call: Call): Promise<{ readonly resultRef: string; readonly runId: string } | null>;
  apply(change: Change<FeedbackEvent>, call: Call): Promise<Receipt>;
}

export interface QualitySignal {
  readonly signalId: string;
  readonly kind: "skill_miss" | "skill_overselect" | "knowledge_miss" | "runtime_fault" | "finding_dispute";
  readonly changeId: string;
  readonly runId: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
}

export interface QualityGroup {
  readonly groupId: string;
  readonly familyId: string;
  readonly kind: QualitySignal["kind"];
  readonly signals: readonly QualitySignal[];
}

export interface QualityVerdict {
  readonly groupId: string;
  readonly verified: boolean;
  readonly rootCause: string;
  readonly targetDomain: "skill" | "knowledge_strategy" | "knowledge_fact" | "runtime_diagnostic";
}

export interface Quality {
  sample(policy: Readonly<Record<string, unknown>>, call: Call): Promise<CaseSet>;
}

export interface Improvement {
  detect(outcome: Readonly<Record<string, unknown>>, call: Call): Promise<readonly QualitySignal[]>;
  cluster(signals: readonly QualitySignal[], call: Call): Promise<readonly QualityGroup[]>;
  verify(group: QualityGroup, call: Call): Promise<QualityVerdict>;
  propose(verdict: QualityVerdict, call: Call): Promise<{ readonly changeRef: string; readonly summary: string }>;
  compare(input: { readonly changeRef: string; readonly cases: CaseSet }, call: Call): Promise<readonly Trial[]>;
}
