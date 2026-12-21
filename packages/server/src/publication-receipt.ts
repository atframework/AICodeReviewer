import type { PublicationReceiptStatus } from "@aicr/core";
import type { DispatchResult } from "@aicr/outputs";

/** Map an observed dispatch without inferring rejection from an ambiguous transport error. */
export function receiptStatusForDispatch(
  result: DispatchResult,
  phase: "problem" | "summary",
  scope: "channel" | "dispatch" = "channel",
): { readonly status: PublicationReceiptStatus; readonly lastError?: string } | undefined {
  if (result.status === "published") {
    const raw = result.raw as { readonly collected?: unknown; readonly kind?: unknown; readonly details?: readonly { readonly kind?: unknown }[] } | undefined;
    if (raw?.collected === true) return { status: "pending" };
    // A single confirmed line does not finish a channel that may have more writes.
    if (phase === "problem" && scope === "channel") return { status: "unknown" };
    return { status: "published", ...(raw?.kind === "partial" || Array.isArray(raw?.details) && raw.details.some(part => part.kind === "partial") ? { lastError: "recipient_partial" } : {}) };
  }
  if (result.status === "buffered") return { status: "pending" };
  const detail = result.raw as { readonly failure?: unknown } | undefined;
  const raw = (detail?.failure ?? result.raw) as { readonly status?: unknown; readonly error?: unknown; readonly kind?: unknown } | undefined;
  if (raw?.kind === "rejected") return { status: "failed" };
  return {
    status: typeof raw?.status === "number" && raw.status >= 400 && raw.status < 500 && raw.status !== 408 ? "failed" : "unknown",
    ...(typeof raw?.error === "string" ? { lastError: raw.error } : {}),
  };
}
