import { z } from "zod";

import { createSdkError, ErrorCode } from "../errors/index.js";
import { digestStructured, type Call, type Change, type Receipt } from "../schemas/index.js";
import type { CaseSet, Trial } from "./evaluation.js";
import type { Envelope, Principal } from "./ingress.js";

const category = z.enum(["confirmed", "false_positive", "duplicate", "missed", "fixed", "harmful", "comment"]);
const findingId = z.string().regex(/^[a-f0-9]{16}$/u);

export const feedbackClassificationSchema = z.strictObject({
  category,
  findingId: findingId.nullish(),
  rootCause: z.string().trim().min(1).max(256).nullish(),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(512),
});

export const feedbackReviewSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  expectedVersion: z.number().int().positive(),
  action: z.enum(["confirm", "correct", "ignore"]),
  category: category.optional(),
  findingId: findingId.optional(),
}).refine((input) => input.action === "correct" ? !!input.category : !input.category && !input.findingId);

export interface FeedbackEvent {
  readonly sourceEventId: string;
  readonly externalObjectId: string;
  readonly actor: Principal;
  readonly action: "confirm" | "reject" | "comment" | "edit" | "withdraw" | "reopen" | "close";
  readonly text?: string;
  readonly at: number;
}

export interface InboundFeedbackEvent extends FeedbackEvent {
  /** Verified IM tenant from the callback. An app-scoped identifier alone is not a tenant. */
  readonly tenantId?: string;
  /** Signed repository origin, if supplied by the forge. Never a request destination. */
  readonly repositoryOrigin?: string;
  /** Stable within the conversation, across edits, recalls and delivery retries. */
  readonly messageId: string;
  readonly replyToId?: string;
  readonly chatId?: string;
  readonly repositoryId?: string;
  readonly targetKind?: "issue" | "pull_request" | "commit";
  readonly targetId?: string;
  readonly revision?: string;
  /** A platform recall with no user ID must match an already authorized original event. */
  readonly actorFromOriginal?: true;
  /** Editing away the mention temporarily withdraws an opinion. Only a
   * confirmed platform delete/recall permanently closes that message. */
  readonly mentionRemoved?: true;
}

const externalId = z.string().regex(/^[1-9]\d{0,15}$/u).refine((id) => Number.isSafeInteger(Number(id)));
const account = { repositoryId: z.string().min(1), provider: z.enum(["github", "gitea", "gitlab"]), externalId };
const change = { id: z.string().regex(/^[a-f0-9]{64}$/u), expectedVersion: z.number().int().positive() };
export const feedbackAccessSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("challenge"), ...account, imProvider: z.enum(["feishu", "wecom"]),
    imExternalId: z.string().trim().min(1).max(256), tenantId: z.string().trim().min(1).max(256) }),
  z.strictObject({ action: z.literal("grant"), ...account, reason: z.string().trim().min(1).max(512),
    expiresAt: z.number().int().positive() }),
  z.strictObject({ action: z.literal("revoke"), ...change }),
  z.strictObject({ action: z.literal("unlink"), ...change }),
]);

export type FeedbackPermission = "none" | "read" | "write" | "unknown";
/** Host binds the endpoint and credentials. A plugin only sees the response from a relative, read-only API path. */
export type FeedbackPermissionReader = (repositoryId: string, userId: string, get: (path: string) =>
  Promise<{ status: number; body: unknown }>) => Promise<FeedbackPermission>;

export interface InboundFeedbackInput {
  readonly envelope: Envelope;
  /** Obtained by the host verifier for this envelope, never taken from a client header. */
  readonly principal: Principal;
  readonly applicationId: string;
}

export interface Feedback {
  normalize(envelope: Envelope, call: Call, verified?: Omit<InboundFeedbackInput, "envelope">): Promise<FeedbackEvent>;
  normalizeInbound?(input: InboundFeedbackInput, call: Call): Promise<InboundFeedbackEvent | null>;
  correlate(externalObjectId: string, call: Call): Promise<{ readonly resultRef: string; readonly runId: string } | null>;
  apply(change: Change<FeedbackEvent>, call: Call): Promise<Receipt>;
}

/** Both entry points require a verified transport identity and a configured recipient. */
export function verifiedFeedback(
  domain: string,
  parse: (input: InboundFeedbackInput, call: Call) => InboundFeedbackEvent | null,
): Required<Pick<Feedback, "normalize" | "normalizeInbound">> {
  async function normalizeInbound(input: InboundFeedbackInput, call: Call) {
    call.signal.throwIfAborted();
    if (!input.applicationId.trim() || input.principal.domain !== domain ||
        (input.principal.authStrength !== "signature" && input.principal.authStrength !== "token")) return null;
    return parse(input, call);
  }
  return {
    normalizeInbound,
    async normalize(envelope, call, verified) {
      const result = verified && await normalizeInbound({ envelope, ...verified }, call);
      if (!result) throw createSdkError(ErrorCode.Denied, "errors.feedback_unverified_or_unrelated");
      return result;
    },
  };
}

function withoutMention(body: unknown, applicationId: string): string | undefined {
  if (typeof body !== "string" || body.length > 65_536 || /^\/(?:aicr|review)\b/iu.test(body.trimStart())) return;
  const name = applicationId.trim().replace(/^@/u, "").replace(/\[bot\]$/iu, "").toLowerCase();
  if (!name) return;
  let found = false;
  let fence: string | undefined;
  const text = body.split(/\r?\n/u).map((line) => {
    const delimiter = /^\s*(~~~|```)/u.exec(line)?.[1];
    if (delimiter) {
      if (!fence || fence === delimiter) fence = fence ? undefined : delimiter;
      return line;
    }
    if (fence || /^\s*>/u.test(line)) return line;
    return line.replace(/`[^`]*`|(^|[\s(（，。:：,])@([\w.-]+)(?:\[bot\])?(?![\w./-])/giu,
      (full, prefix, user) => {
        if (!user || user.toLowerCase() !== name) return full;
        found = true;
        return prefix;
      });
  }).join("\n").trim();
  return found ? text : undefined;
}

/** Normalize a verified comment using stable IDs from the signed payload.
 * A delivery header alone cannot identify the author or a comment revision. */
export function mentionFeedback(input: InboundFeedbackInput, comment: {
  readonly action: unknown;
  readonly repositoryId: unknown;
  readonly repositoryUrl?: unknown;
  readonly targetKind: NonNullable<InboundFeedbackEvent["targetKind"]>;
  readonly targetId: unknown;
  readonly revision?: unknown;
  readonly authorId: unknown;
  readonly actorId: unknown;
  readonly messageId: unknown;
  readonly replyToId?: unknown;
  readonly body: unknown;
  readonly previousBody?: unknown;
  readonly timestamp: unknown;
}): InboundFeedbackEvent | null {
  const { envelope, principal, applicationId } = input;
  const { repositoryId, targetKind, action, authorId, actorId, messageId } = comment;
  const numericId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  if (typeof repositoryId !== "string" || !repositoryId || !numericId(messageId) || !numericId(actorId) ||
      actorId !== authorId || (action !== "created" && action !== "edited" && action !== "deleted")) return null;
  if (targetKind === "commit" ? typeof comment.targetId !== "string" || !comment.targetId : !numericId(comment.targetId)) return null;
  const targetId = String(comment.targetId);
  let repositoryOrigin: string | undefined;
  if (comment.repositoryUrl !== undefined) {
    if (typeof comment.repositoryUrl !== "string" || !URL.canParse(comment.repositoryUrl)) return null;
    const url = new URL(comment.repositoryUrl);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    repositoryOrigin = url.origin;
  }
  const replyToId = numericId(comment.replyToId) ? String(comment.replyToId) : undefined;
  const text = withoutMention(comment.body, applicationId);
  const removed = action === "edited" && text === undefined && withoutMention(comment.previousBody, applicationId) !== undefined;
  if (!removed && action !== "deleted" && !text) return null;
  const outcome = removed || action === "deleted" ? "withdraw" : action === "edited" ? "edit" : "comment";
  const timestamp = typeof comment.timestamp === "string" ? Date.parse(comment.timestamp) : NaN;
  const at = Number.isFinite(timestamp) ? timestamp : envelope.receivedAt;
  const sourceEventId = digestStructured([principal.domain, repositoryId, targetKind, targetId, messageId,
    outcome, removed, Number.isFinite(timestamp) ? timestamp : null, text ?? null]);
  return {
    sourceEventId, messageId: String(messageId), externalObjectId: replyToId ?? targetId,
    actor: { domain: principal.domain, externalId: String(actorId), authStrength: principal.authStrength, scopes: ["feedback:write"] },
    action: outcome, at, repositoryId, targetKind, targetId,
    ...(repositoryOrigin ? { repositoryOrigin } : {}),
    ...(replyToId ? { replyToId } : {}),
    ...(removed ? { mentionRemoved: true } : {}),
    ...(typeof comment.revision === "string" && comment.revision ? { revision: comment.revision } : {}),
    ...(outcome !== "withdraw" && text ? { text } : {}),
  };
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
