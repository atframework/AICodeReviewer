import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

import { queryFailures, searchIntents, type TgrepQueryObservation, type TgrepQueryOutcome, type TgrepQueryPlan } from "./search-code.js";

const maxSpoolBytes = 256 * 1024;
const maxReceipts = 1024;
const outcomes: readonly TgrepQueryOutcome[] = ["matched", "empty", "error", "cancelled", "timeout", "unknown"];
const queryIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const SEARCH_RECEIPTS_ENV = "AICR_TGREP_QUERY_RECEIPTS";
export const SEARCH_PLAN_RATE_ENV = "AICR_TGREP_QUERY_PLAN_RATE";

interface Receipt {
  readonly observedAt: number;
  readonly observation: TgrepQueryObservation;
}

function readObject(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

function nat(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;
}

function decodePlan(raw: unknown): TgrepQueryPlan | undefined {
  const plan = readObject(raw);
  if (!plan) return undefined;
  if (plan.kind === "unknown") return { kind: "unknown" };
  const { kind, candidates, rawCandidates, total, noNarrowing } = plan;
  if ((kind !== "indexed" && kind !== "scan" && kind !== "mixed") || !nat(candidates) || !nat(rawCandidates) ||
    !nat(total) || candidates > rawCandidates || rawCandidates > total || typeof noNarrowing !== "boolean") return undefined;
  return { kind, candidates, rawCandidates, total, noNarrowing };
}

function decodeReceipt(raw: unknown, from: number, to: number): Receipt | undefined {
  const frame = readObject(raw);
  const observation = readObject(frame?.observation);
  if (!frame || !nat(frame.observedAt) || frame.observedAt < from || frame.observedAt > to || !observation) return undefined;
  const { queryId, durationMs, outcome, truncated, indexCheck } = observation;
  if (typeof queryId !== "string" || !queryIdPattern.test(queryId) || typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 300_000 ||
    !outcomes.includes(outcome as TgrepQueryOutcome) || typeof truncated !== "boolean") return undefined;
  let delivery: TgrepQueryObservation["delivery"];
  if (observation.delivery !== undefined) {
    const { bytes, tokens, retry, truncation } = readObject(observation.delivery) ?? {};
    if (!nat(bytes) || bytes > 65536 || !nat(tokens) || tokens > 131072 ||
        (retry !== undefined && retry !== "literal" && retry !== "case") ||
        (truncation !== undefined && truncation !== "rows" && truncation !== "bytes") ||
        Boolean(truncation) !== truncated) return undefined;
    delivery = { bytes, tokens, ...(retry ? { retry } : {}), ...(truncation ? { truncation } : {}) };
  }
  let diagnostic: TgrepQueryObservation["diagnostic"];
  if (observation.diagnostic !== undefined) {
    const { intent, first, reason, exit, fallbackReason, fallbackExit } = readObject(observation.diagnostic) ?? {};
    const known = (value: unknown): value is typeof queryFailures[number] | undefined =>
      value === undefined || queryFailures.some(item => item === value);
    const code = (value: unknown): value is number | undefined => value === undefined || (nat(value) && value <= 255);
    const mode = [...searchIntents, "regex", "literal"] as const;
    const name = mode.find(item => item === intent);
    if (!name || !outcomes.includes(first as TgrepQueryOutcome) || !known(reason) || !known(fallbackReason) ||
        !code(exit) || !code(fallbackExit) || (!delivery?.retry && (fallbackReason || fallbackExit !== undefined || first !== outcome))) return undefined;
    diagnostic = { intent: name, first: first as TgrepQueryOutcome, ...(reason ? { reason } : {}),
      ...(exit !== undefined ? { exit } : {}), ...(fallbackReason ? { fallbackReason } : {}),
      ...(fallbackExit !== undefined ? { fallbackExit } : {}) };
  }
  const plan = decodePlan(observation.plan);
  if (observation.plan !== undefined && !plan) return undefined;
  if (indexCheck !== undefined && indexCheck !== "valid" && indexCheck !== "invalid" && indexCheck !== "incomplete") return undefined;
  return { observedAt: frame.observedAt, observation: { queryId, durationMs, outcome: outcome as TgrepQueryOutcome,
    truncated, ...(diagnostic ? { diagnostic } : {}), ...(delivery ? { delivery } : {}), ...(plan ? { plan } : {}), ...(indexCheck ? { indexCheck } : {}) } };
}

/** Only the host creates the receipt file in the per-invocation agent directory. */
export async function appendSearchReceipt(path: string, receipt: Receipt): Promise<void> {
  const original = await lstat(path, { bigint: true });
  if (!original.isFile() || original.size > BigInt(maxSpoolBytes)) return;
  const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
  try {
    const status = await handle.stat({ bigint: true });
    if (!status.isFile() || status.dev !== original.dev || status.ino !== original.ino) return;
    const frame = decodeReceipt(receipt, 0, Number.MAX_SAFE_INTEGER);
    if (!frame) return;
    const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
    if (status.size + BigInt(bytes.length) <= BigInt(maxSpoolBytes)) await handle.write(bytes);
  } finally { await handle.close(); }
}

export async function readSearchReceipts(path: string, from: number, to: number): Promise<readonly Receipt[]> {
  const original = await lstat(path, { bigint: true });
  if (!original.isFile() || original.size > BigInt(maxSpoolBytes)) return [];
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== original.dev || opened.ino !== original.ino || opened.size > BigInt(maxSpoolBytes)) return [];
    const data = Buffer.alloc(maxSpoolBytes);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    const receipts = new Map<string, Receipt>();
    const lines = data.toString("utf8", 0, bytesRead).split("\n");
    // An interrupted append may leave a terminal partial frame.
    lines.pop();
    for (const line of lines) {
      if (receipts.size >= maxReceipts) break;
      try {
        const frame = decodeReceipt(JSON.parse(line), from, to);
        if (frame && !receipts.has(frame.observation.queryId)) receipts.set(frame.observation.queryId, frame);
      } catch { /* Ignore malformed or incomplete frames. */ }
    }
    return [...receipts.values()];
  } finally { await handle.close(); }
}
