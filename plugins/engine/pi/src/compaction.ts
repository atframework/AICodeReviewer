import {
  estimateTokens, SessionManager, type CompactionResult, type ExtensionFactory,
  type SessionBeforeCompactEvent, type SessionEntry, type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createSdkError, digestStructured, ErrorCode, SdkError } from "@aicr/plugin-sdk";
import type { ContextBudget } from "@aicr/runtime";

type CompactionMessage = ReturnType<SessionManager["buildSessionProjection"]>["messages"][number];
const OVERFLOW_RECOVERY = "aicrOverflowRecovery";

// ACP's computeProtectedRefs skips these tool calls and results when
// counting recent context. They still occupy space in Pi's retained tail.
const acpNonRecentTools = new Set(["decompress", "search_context", "read", "bash"]);

function countsForAcp(message: CompactionMessage): boolean {
  if (message.role === "toolResult") return !acpNonRecentTools.has(message.toolName);
  if (message.role !== "assistant") return message.role === "user";
  // A mixed batch is one Pi entry. Count its eligible results separately
  // and avoid crediting the entire assistant entry for a partial projection.
  return message.content.length > 0 && !message.content.some((part) =>
    part.type === "toolCall" && acpNonRecentTools.has(part.name));
}

const messageTokens = (message: CompactionMessage) =>
  Math.max(estimateTokens(message), Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 3)) + 4;

export function endsWithFailedResponse(messages: readonly CompactionMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
}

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
  readonly settings: SettingsManager;
  readonly contextWindow: number;
  readonly budget: ContextBudget;
  readonly minRecentMessages: number;
  readonly minRecentVisibleTokens: number;
  readonly hasContinuations: () => boolean;
  readonly continuationTokens: (message: Extract<CompactionMessage, { role: "assistant" }>) => number;
  readonly hardLimit: number | undefined;
  readonly toolsTokens: number;
  readonly signal: AbortSignal;
  readonly backend: string;
  readonly resumingOverflow: () => boolean;
  readonly saveParent: () => Promise<void>;
  readonly generate: (event: SessionBeforeCompactEvent) => Promise<CompactionResult | undefined>;
  readonly commit: () => Promise<void>;
  readonly emit: (type: string, payload: object) => Promise<void>;
}) {
  let pending: { readonly parent: string; readonly candidate: CompactionResult; readonly before: number; readonly after: number } | undefined;
  let failure: { readonly error: unknown } | undefined;
  const rejected = new Set<string>();
  const defaults = config.settings.getCompactionSettings();
  const { triggerThreshold, targetTokens } = config.budget;
  let nextThreshold = triggerThreshold;
  let retryThreshold = 0;
  let deferred = false;
  const opaque = (message: CompactionMessage) => message.role === "assistant" ? config.continuationTokens(message) : 0;
  const inputOverhead = config.toolsTokens + 16;
  const tokenCount = (messages: readonly CompactionMessage[], base = inputOverhead) =>
    messages.reduce((sum, message) => sum + messageTokens(message) + opaque(message), base);

  // A failed or insufficient summary should not consume another paid call
  // after every small tool result. Retry after the intended saving has accrued,
  // never past the input bound. Explicit compaction and overflow still run.
  function scheduleThreshold(tokens: number, rejectedCut: boolean) {
    const retryAt = Math.min(config.hardLimit ?? Infinity, tokens + Math.max(1, triggerThreshold - targetTokens));
    retryThreshold = rejectedCut ? retryAt : 0;
    nextThreshold = tokens < triggerThreshold ? Math.max(triggerThreshold, retryThreshold) : retryAt;
  }

  function planNextTurn() {
    const continuations = config.hasContinuations();
    const acp = config.minRecentVisibleTokens > 0;
    if (!defaults.enabled || (!continuations && !acp)) return;
    // Pi cuts by visible characters. Convert the recent budget back to those
    // units at a complete tool boundary, without inserting reasoning into Pi's
    // transcript, the summary prompt or the public checkpoint.
    const messages = config.manager.buildSessionProjection().messages;
    const recent = Math.min(defaults.keepRecentTokens, targetTokens);
    let visible = 0;
    let eligibleTokens = 0;
    let eligibleMessages = 0;
    let hidden = 0;
    let keepRecentTokens = defaults.keepRecentTokens;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === "compactionSummary" || message.role === "system") break;
      const tokens = estimateTokens(message);
      visible += tokens;
      if (!acp || countsForAcp(message)) {
        eligibleTokens += tokens;
        eligibleMessages++;
      }
      hidden += opaque(message);
      // ACP protects recent visible tokens independently of the private
      // reasoning counted by Pi. A short tail can otherwise invalidate every cut.
      if (eligibleTokens < config.minRecentVisibleTokens || visible + hidden < recent ||
          eligibleMessages < config.minRecentMessages || message.role !== "assistant") continue;
      if (hidden || eligibleTokens < visible) keepRecentTokens = Math.max(1, visible);
      break;
    }
    if (!continuations) {
      config.settings.applyOverrides({ compaction: { keepRecentTokens } });
      return;
    }
    // Without provider usage Pi also estimates the trigger from public text.
    // Request the normal SDK compaction check at this settled boundary.
    const reserveTokens = tokenCount(messages) >= nextThreshold ? config.contextWindow :
      Math.max(0, defaults.reserveTokens - (nextThreshold - triggerThreshold));
    config.settings.applyOverrides({ compaction: { keepRecentTokens, reserveTokens } });
  }

  const factory: ExtensionFactory = (pi) => {
    pi.on("turn_end", async () => planNextTurn());
    pi.on("session_before_compact", async (event) => {
      deferred = false;
      if (failure || pending || config.signal.aborted || event.signal.aborted) return { cancel: true };
      const parent = config.manager.getLeafId();
      const { firstKeptEntryId } = event.preparation;
      const fingerprint = digestStructured([parent, firstKeptEntryId]);
      if (!parent || rejected.has(fingerprint)) return { cancel: true };
      const retryOverflow = (event.reason === "overflow" && event.willRetry) || config.resumingOverflow();
      const reason = retryOverflow ? "overflow" : event.reason;
      let before = 0;
      try {
        if (retryOverflow && hasOverflowRecovery(event.branchEntries)) {
          throw createSdkError(ErrorCode.ContextOverflow, "errors.pi_overflow_retry_exhausted");
        }
        const { messages: oldMessages, entries } = config.manager.buildSessionProjection();
        // Pi can check the threshold after a failed model call. Keep the
        // pre-send checkpoint and its retry ledger instead of saving the
        // synthetic error as a new turn. Overflow recovery omits it first.
        if (endsWithFailedResponse(oldMessages)) return { cancel: true };
        // A long recall tail can exceed the limit by itself. Measure its lower
        // bound in the same pass, excluding system messages and prior summaries
        // that Pi can replace. Context edits are already applied in the projection.
        before = inputOverhead;
        let retained = inputOverhead;
        let keeping = false;
        for (const { sourceEntry, messages } of entries) {
          if (sourceEntry.id === firstKeptEntryId) keeping = true;
          const tokens = tokenCount(messages, 0);
          before += tokens;
          if (keeping && sourceEntry.type === "message" && sourceEntry.message.role !== "system") retained += tokens;
        }
        // Pi can repeatedly cross its own threshold using a provider receipt
        // even when there are no private frames. Measure actual branch growth
        // before retrying, independently of that receipt.
        if (reason === "threshold" && before < retryThreshold) {
          deferred = true;
          return { cancel: true };
        }
        if (!event.branchEntries.some(({ id }) => id === firstKeptEntryId) || !completeToolBatches(oldMessages)) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.pi_compaction_invalid_boundary");
        }
        const request = retainCurrentRequest(event.branchEntries, firstKeptEntryId);
        // A worker can die during the summary call. Keep settled tool results at the old head.
        try {
          await config.saveParent();
        } catch (error) {
          failure = { error };
          throw error;
        }
        await config.emit("context.compaction_started", { reason, parent, firstKeptEntryId, tokensBefore: before });
        if (config.hardLimit !== undefined && retained > config.hardLimit) {
          throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_unsafe_projection");
        }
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
        if (before && reason === "threshold") scheduleThreshold(before, true);
        if (error instanceof SdkError && (error.code === ErrorCode.Denied || error.code === ErrorCode.LostLease ||
            error.code === ErrorCode.Expired || error.code === ErrorCode.Cancelled)) failure = { error };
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
        scheduleThreshold(expected.after, false);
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
      // Returning cancel to defer an SDK threshold check is not a new failure.
      if (deferred) {
        deferred = false;
        return;
      }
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
    planNextTurn,
    resetSettings() {
      config.settings.applyOverrides({ compaction: defaults });
    },
    assertCommitted() {
      if (failure) throw failure.error;
      if (pending) throw createSdkError(ErrorCode.Conflict, "errors.pi_compaction_uncommitted");
    },
  };
}
