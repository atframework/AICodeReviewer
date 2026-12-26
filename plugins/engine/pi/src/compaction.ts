import { estimateTokens, SessionManager, type CompactionResult, type ExtensionFactory, type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { createSdkError, digestStructured, ErrorCode, SdkError } from "@aicr/plugin-sdk";

type CompactionMessage = ReturnType<SessionManager["buildSessionProjection"]>["messages"][number];
const OVERFLOW_RECOVERY = "aicrOverflowRecovery";

const messageTokens = (message: CompactionMessage) =>
  Math.max(estimateTokens(message), Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 3)) + 4;

function completeToolBatches(messages: readonly CompactionMessage[]): boolean {
  const open = new Set<string>();
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (!open.delete(message.toolCallId)) return false;
      continue;
    }
    if (open.size) return false;
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      if (open.has(block.id)) return false;
      open.add(block.id);
    }
  }
  return open.size === 0;
}

function retainCurrentRequest(branch: readonly SessionEntry[], firstKeptEntryId: string): string {
  const kept = branch.findIndex(({ id }) => id === firstKeptEntryId);
  const active = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user");
  if (active < 0 || active >= kept) return "";
  const entry = branch[active]!;
  if (entry.type !== "message" || entry.message.role !== "user") return "";
  const { content } = entry.message;
  if (typeof content === "string") return content;
  if (content.some((part) => part.type !== "text")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.pi_compaction_unsupported_active_input");
  }
  return content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

export function hasOverflowRecovery(branch: readonly SessionEntry[]): boolean {
  for (const entry of [...branch].reverse()) {
    if (entry.type === "compaction" && entry.details && typeof entry.details === "object" &&
        OVERFLOW_RECOVERY in entry.details && entry.details[OVERFLOW_RECOVERY] === true) return true;
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant" &&
        (entry.message.stopReason === "stop" || entry.message.stopReason === "toolUse")) return false;
  }
  return false;
}

export function createPiCompactionHooks(config: {
  readonly manager: SessionManager;
  readonly hardLimit: number | undefined;
  readonly toolsTokens: number;
  readonly signal: AbortSignal;
  readonly backend: string;
  readonly resumingOverflow: () => boolean;
  readonly saveParent: () => Promise<void>;
  readonly generate: (event: SessionBeforeCompactEvent) => Promise<CompactionResult | undefined>;
  readonly commit: () => Promise<void>;
  readonly emit: (type: string, payload: object) => Promise<void>;
}): { readonly factory: ExtensionFactory; assertCommitted(): void } {
  let pending: { readonly parent: string; readonly candidate: CompactionResult; readonly before: number; readonly after: number } | undefined;
  let failure: { readonly error: unknown } | undefined;
  const rejected = new Set<string>();
  const tokenCount = (messages: readonly CompactionMessage[]) =>
    messages.reduce((sum, message) => sum + messageTokens(message), config.toolsTokens + 16);

  const factory: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async (event) => {
      if (failure || pending || config.signal.aborted || event.signal.aborted) return { cancel: true };
      const parent = config.manager.getLeafId();
      const { firstKeptEntryId } = event.preparation;
      const fingerprint = digestStructured([parent, firstKeptEntryId]);
      if (!parent || rejected.has(fingerprint)) return { cancel: true };
      const retryOverflow = (event.reason === "overflow" && event.willRetry) || config.resumingOverflow();
      const reason = retryOverflow ? "overflow" : event.reason;
      try {
        if (retryOverflow && hasOverflowRecovery(event.branchEntries)) {
          throw createSdkError(ErrorCode.ContextOverflow, "errors.pi_overflow_retry_exhausted");
        }
        const oldMessages = config.manager.buildSessionProjection().messages;
        if (!event.branchEntries.some(({ id }) => id === firstKeptEntryId) || !completeToolBatches(oldMessages)) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.pi_compaction_invalid_boundary");
        }
        const request = retainCurrentRequest(event.branchEntries, firstKeptEntryId);
        const before = tokenCount(oldMessages);
        // A worker can die during the summary call. Keep settled tool results at the old head.
        try {
          await config.saveParent();
        } catch (error) {
          failure = { error };
          throw error;
        }
        await config.emit("context.compaction_started", { reason, parent, firstKeptEntryId, tokensBefore: before });
        const draft = await config.generate(event);
        config.signal.throwIfAborted();
        event.signal.throwIfAborted();
        if (!draft?.summary.trim() || draft.firstKeptEntryId !== firstKeptEntryId) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.compaction_empty_summary");
        }
        const candidate = {
          ...draft,
          summary: request ? `${draft.summary}\n\nActive user request (verbatim):\n${JSON.stringify(request)}` : draft.summary,
          tokensBefore: before,
          ...(retryOverflow ? { details: { ...(typeof draft.details === "object" ? draft.details : {}), [OVERFLOW_RECOVERY]: true } } : {}),
        };
        const header = config.manager.getHeader();
        const trial = SessionManager.inMemory(config.manager.getCwd(), undefined,
          [...(header ? [header] : []), ...config.manager.getEntries()]);
        trial.branch(parent);
        trial.appendCompaction(candidate.summary, firstKeptEntryId, before, candidate.details, true, candidate.usage);
        const projection = trial.buildSessionProjection().messages;
        const after = tokenCount(projection);
        if (after >= before || (config.hardLimit !== undefined && after > config.hardLimit) || !completeToolBatches(projection)) {
          throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_unsafe_projection");
        }
        if (config.manager.getLeafId() !== parent) {
          throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_leaf_changed");
        }
        pending = { parent, candidate, before, after };
        return { compaction: candidate };
      } catch (error) {
        rejected.add(fingerprint);
        try {
          await config.emit("context.compaction_rejected", {
            reason, parent, firstKeptEntryId,
            code: error instanceof SdkError ? error.messageKey : "errors.pi_compaction_generation_failed",
          });
        } catch (auditError) {
          failure = { error: auditError };
        }
        return { cancel: true };
      }
    });

    pi.on("session_compact", async () => {
      const expected = pending;
      try {
        const leaf = config.manager.getLeafEntry();
        if (!expected || leaf?.type !== "compaction" || leaf.parentId !== expected.parent ||
            leaf.firstKeptEntryId !== expected.candidate.firstKeptEntryId || leaf.summary !== expected.candidate.summary) {
          throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_candidate_mismatch");
        }
        config.signal.throwIfAborted();
        await config.commit();
        await config.emit("context.compaction_committed", {
          parent: expected.parent, leaf: leaf.id, firstKeptEntryId: leaf.firstKeptEntryId,
          tokensBefore: expected.before, tokensAfter: expected.after, backend: config.backend,
          summaryPreview: expected.candidate.summary.slice(0, 2_000),
          summaryBytes: Buffer.byteLength(expected.candidate.summary),
        });
        pending = undefined;
      } catch (error) {
        // Pi can continue after a hook error. The provider boundary checks this flag.
        failure = { error };
      }
    });
    pi.on("session_compact_failed", async (event) => {
      if (pending?.parent === config.manager.getLeafId()) pending = undefined;
      try {
        await config.emit("context.compaction_failed", { reason: event.reason, willRetry: event.willRetry, aborted: event.aborted });
      } catch (error) {
        failure = { error };
      }
    });
  };
  return {
    factory,
    assertCommitted() {
      if (failure) throw failure.error;
      if (pending) throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_uncommitted");
    },
  };
}
