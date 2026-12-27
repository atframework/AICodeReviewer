import { z } from "zod";

import { createSdkError, ErrorCode } from "../errors/index.js";
import { digestStructured, type BindingId, type BodyRef, type Call, type Receipt } from "../schemas/index.js";
import type { StateCommit } from "./storage.js";

export const httpMethodSchema = z.enum(["POST", "PUT", "PATCH"]);
export type Method = z.infer<typeof httpMethodSchema>;

export const deliveryInputSchema = z.object({
  resultRef: z.string().min(1),
  resultVersion: z.string().min(1),
  target: z.string().min(1),
  action: z.string().min(1),
  policy: z.record(z.string(), z.unknown()).default({}),
}).strict();

export type DeliveryInput = z.infer<typeof deliveryInputSchema>;

export interface PresentationLimits {
  readonly maxBodyBytes: number;
  readonly maxMessages: number;
  readonly maxImageBytes: number;
  readonly formats: readonly ("mermaid" | "ascii" | "png")[];
}

/** Structured deliveries have no smaller default cap. They must remain valid JSON. */
export function singleMessageLimits(maxBodyBytes = Number.MAX_SAFE_INTEGER): PresentationLimits {
  return { maxBodyBytes, maxMessages: 1, maxImageBytes: 0, formats: [] };
}

export const REVIEW_COMMENT_BYTES = 60_000;

/** Current adapters send exactly one message without media. */
export function deliveryBodyBudget(policy: DeliveryInput["policy"]): { readonly maxBodyBytes?: number } {
  const messages = policy["maxMessages"];
  const bytes = policy["maxBodyBytes"];
  if ((messages !== undefined && (typeof messages !== "number" || !Number.isSafeInteger(messages) || messages < 1)) ||
      (bytes !== undefined && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1))) {
    throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
  }
  return bytes === undefined ? {} : { maxBodyBytes: bytes };
}

export const intentSchema = z.object({
  id: z.string().min(1),
  instanceId: z.string().min(1),
  destination: z.string().min(1),
  targetObject: z.string().min(1),
  action: z.string().min(1),
  contentVersion: z.string().min(1),
  idempotencyKey: z.string().min(1),
  credentialPurpose: z.string().min(1),
  digest: z.string().min(1),
  bodyRef: z.string().min(1).optional(),
  bodyBytes: z.number().int().nonnegative().optional(),
  partIndex: z.number().int().nonnegative().optional(),
  partCount: z.number().int().positive().optional(),
}).strict();

export type Intent = z.infer<typeof intentSchema>;

export interface StoredIntent extends Intent {
  readonly storedAt: number;
  readonly attempts: number;
  readonly lastState: "pending" | "confirmed" | "rejected" | "unknown";
  readonly sendHandle?: string;
}

/** Host-owned preparation writes join the transaction which records the intent. */
export type StagePreparation = (transaction: StateCommit) => void;

export interface Delivery {
  getPresentationLimits?(): PresentationLimits;
  prepare(input: DeliveryInput, call: Call, stage?: StagePreparation): Promise<Intent>;
  send(intent: StoredIntent, call: Call): Promise<Receipt>;
  reconcile?(intent: StoredIntent, call: Call): Promise<Receipt>;
}

export interface EgressPrepareInput {
  readonly resultRef: string;
  readonly destination: BindingId;
  readonly credential: BindingId;
  readonly method: Method;
  readonly template: BindingId;
  readonly body?: BodyRef;
  readonly maxBodyBytes?: number;
}

export interface Egress {
  prepare(input: EgressPrepareInput, call: Call, stage?: StagePreparation): Promise<Intent>;
  dispatch(input: { readonly intentId: string; readonly digest: string }, call: Call): Promise<Receipt>;
  status?(input: { readonly intentId: string; readonly digest: string }, call: Call): Promise<Receipt>;
}

/** Only the host supplies the public base. Never derive it from an inbound Host header or a model. */
export interface DeliveryNotice {
  readonly uncoveredNodes?: readonly string[];
  readonly runId?: string;
  readonly reportId?: string;
  readonly workspaceUid?: string;
  readonly publicBaseUrl?: string;
  readonly locale?: "zh-CN" | "en";
  readonly maxBodyBytes?: number;
  readonly findings: readonly { readonly fingerprint: string }[];
}

export function reportAnchor(reportId: string): string {
  return "AICR-" + digestStructured(reportId).slice(0, 12);
}

/** Acknowledging a send does not certify the parent of a future IM reply.
 * Only a receipt with the actual sender, destination and message can do so. */
export function imReplyProof(provider: string, appDigest: string, chatDigest: string, messageId: string) {
  return digestStructured(["im-reply", provider, appDigest, chatDigest, messageId]);
}

export function imReceiptReference(provider: string, id: unknown, app: unknown, chat: unknown): { remoteRef?: string; proofRef?: string } {
  const valid = (value: unknown): value is string => typeof value === "string" && /^[\w.-]{1,128}$/u.test(value);
  if (!valid(id)) return {};
  return valid(app) && valid(chat)
    ? { remoteRef: id, proofRef: imReplyProof(provider, digestStructured(app), digestStructured(chat), id) }
    : { remoteRef: id };
}

/** Reserve space for the trusted reference before shortening untrusted text.
 * One message per intent keeps retries tied to the original receipt. */
export function formatDeliveryNotice(
  text: string, channelBytes: number, notice?: DeliveryNotice, escape: (text: string) => string = (value) => value,
): string {
  const maxBytes = Math.min(channelBytes, notice?.maxBodyBytes ?? channelBytes);
  const rendered = escape(text);
  if (!notice && Buffer.byteLength(rendered) <= maxBytes) return rendered;
  const english = notice?.locale === "en";
  const reportId = notice?.reportId ?? (notice?.runId ? "rpt-" + notice.runId : undefined);
  const anchor = reportId ? reportAnchor(reportId) : "";
  const ids = notice?.findings.slice(0, 6).map(({ fingerprint }) => fingerprint).filter((id) => /^[a-zA-Z0-9_-]{1,32}$/u.test(id)) ?? [];
  const more = (notice?.findings.length ?? 0) - ids.length;
  const references = ids.length ? " · " + (english ? "Findings " : "问题 ") + ids.join(", ") + (more > 0 ? " +" + more : "") : "";
  const header = anchor ? anchor + references + "\n" : "";
  if (Buffer.byteLength(header + rendered) <= maxBytes) return header + rendered;

  let link = "";
  if (notice?.runId && reportId) {
    const params = new URLSearchParams({
      ...(notice.workspaceUid ? { workspace: notice.workspaceUid } : {}),
      run: notice.runId, report: reportId,
    });
    const path = "/admin?" + params;
    const base = notice.publicBaseUrl && URL.parse(notice.publicBaseUrl);
    const trusted = base && base.protocol === "https:" && !base.username && !base.password && !base.hash && !base.search;
    const address = trusted ? base.href.replace(/\/+$/u, "") + path : path;
    link = escape((english ? "Full report after signing in to AICR · " : "登录 AICR 查看完整报告 · ") + address) + "\n";
  }
  // An excessively long configured base must not displace the report reference.
  if (Buffer.byteLength(header + link) > channelBytes / 2) {
    link = english ? "Sign in to AICR and open this report.\n" : "请登录 AICR 按编号查看完整报告。\n";
  }
  const suffix = english ? "\n… (excerpt)" : "\n…（节选）";
  const available = maxBytes - Buffer.byteLength(header + link + suffix);
  const bytes = Buffer.from(rendered);
  let excerpt = new TextDecoder().decode(bytes.subarray(0, Math.max(0, available)), { stream: true });
  if (maxBytes < channelBytes) {
    // Keep escaped controls intact, and preserve the heading and first coverage warning line.
    if (escape("&") === "&amp;") excerpt = excerpt.replace(/&(?:a(?:mp?)?|[lg]t?)?$/u, "");
    const required = notice?.uncoveredNodes?.length ? /^[^\n]*\n+[^\n]+/u.exec(rendered)?.[0].length : undefined;
    if (!excerpt || excerpt.length < (required ?? rendered.indexOf("\n"))) {
      throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
    }
  }
  return header + link + excerpt + suffix;
}
