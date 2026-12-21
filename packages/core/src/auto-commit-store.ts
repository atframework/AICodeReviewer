/**
 * Auto-commit scheduling store contract.
 *
 * Contract: docs/ai/architecture.md §3.1.1 + docs/ai/decisions.md D35 (M15). Scheduling truth lives in the configured `queue.kind` backend —
 * memory (this process only), SQLite (`queue.sqlite.path`), or Redis (AICR-own
 * keys; BullMQ stays responsible only for sealed execution jobs). Optional
 * observability/cache/object stores never hold unique pending members.
 *
 * The store executes *verified* atomic state transitions only. Source grouping,
 * exclusion decisions, continuity proofs, and VCS verification are computed by
 * the server-side scheduler; the backend guarantees:
 *
 * - Receipt acceptance is atomic and idempotent per delivery key: redelivery
 *   returns the original receipt without resetting `firstAcceptedAt`.
 * - A commit member exists at most once per stream; upserts on batched/terminal
 *   members only add idempotent receipt associations.
 * - Sealing is atomic: every member must still be pending and unassigned, the
 *   stream version and reservation token must match, and the batch row plus
 *   exactly one dispatch outbox entry are written in the same transaction.
 * - Batch completion/failure/renewal requires the current lease token; expired
 *   leases are reclaimed into the *same* batch (never re-grouped with new
 *   commits).
 *
 * All timestamps are UTC epoch milliseconds. `notBefore` values are raw
 * eligibility bounds; converting them through the weekly schedule is the
 * scheduler's job — the store never applies calendars.
 */

import type {
  AutoCommitVcsKind,
  CommitBatchMember,
  CommitBatchStatus,
  CommitMemberStatus,
  SchedulingWaitReason,
  SourceSnapshot,
} from "./auto-commit-identity.js";
import { deriveSourceKey } from "./auto-commit-identity.js";
import type { WorkspaceResolution } from "./config-resolution.js";
import type { ReviewEvent } from "./review-event.js";

export const AUTO_COMMIT_STORE_SCHEMA_VERSION = 8;

// ---------------------------------------------------------------------------
// Receipts and members
// ---------------------------------------------------------------------------

export type ReceiptCoverage =
  | { readonly kind: "range"; readonly base: string; readonly head: string }
  | { readonly kind: "single"; readonly revision: string };

export interface AcceptReceiptInput {
  /** Provider delivery id when available; otherwise a deterministic coverage key. */
  readonly deliveryKey: string;
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly provider: string;
  readonly vcs: AutoCommitVcsKind;
  readonly sourceNamespace: string;
  readonly scopeRef: string;
  readonly historyGeneration: number;
  readonly coverage: ReceiptCoverage;
  /** Minimal replayable event envelope (no credentials, no raw request body). */
  readonly envelope: unknown;
  /** Resolved first-receive delay at acceptance time (seconds). */
  readonly delaySeconds: number;
  /** Policy version resolved at acceptance time. */
  readonly policyVersion: string;
  readonly now: number;
  /**
   * Admission-time workspace resolution snapshot (V14): frozen at first
   * acceptance so restarts and later config edits never reinterpret the
   * binding. Null for legacy routing and pre-upgrade rows (execution falls
   * back to deriving the layout from the event fields).
   */
  readonly resolution?: WorkspaceResolution | null;
  /**
   * Runtime config snapshot pinned at admission (P2): the snapshot row MUST
   * be committed to the ConfigStore before this accept call, so a crash can
   * never leave a receipt pointing at a missing snapshot (write order:
   * snapshot first, receipt second). Null for legacy/pre-upgrade rows.
   */
  readonly configSnapshotId?: string | null;
}

export interface AutoCommitReceipt {
  readonly receiptId: string;
  /** Persistent acceptance order; defines assembly cuts. */
  readonly receiptSeq: number;
  readonly deliveryKey: string;
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly provider: string;
  readonly vcs: AutoCommitVcsKind;
  readonly sourceNamespace: string;
  readonly scopeRef: string;
  readonly historyGeneration: number;
  readonly coverage: ReceiptCoverage;
  readonly envelope: unknown;
  readonly firstAcceptedAt: number;
  readonly delaySeconds: number;
  readonly policyVersion: string;
  /**
   * Metadata expansion resume point: null when the coverage range has never
   * been paged or is fully expanded; a provider cursor while expansion is
   * split across ticks by the page budget. Persisted so a restart resumes
   * mid-range without re-reading or losing the tail (test N05/N08).
   */
  readonly metadataCursor: string | null;
  readonly metadataAttempts: number;
  readonly metadataNextAttemptAt: number | null;
  readonly metadataTerminalError: string | null;
  /** Frozen admission resolution snapshot; null for legacy/pre-upgrade rows. */
  readonly resolution: WorkspaceResolution | null;
  /** Admission-time config snapshot reference; null for legacy/pre-upgrade rows. */
  readonly configSnapshotId: string | null;
  /**
   * Set once the queue-timeout sweep reported this receipt as timed out
   * (mirrored onto the webhook event log); null otherwise. Pure bookkeeping
   * for sweep idempotency — lifecycle truth lives on the members.
   */
  readonly timeoutReportedAt: number | null;
}

export interface AcceptReceiptResult {
  readonly receipt: AutoCommitReceipt;
  /** True when the delivery key was already accepted (idempotent replay). */
  readonly duplicate: boolean;
}

// ---------------------------------------------------------------------------
// Routing receipts (pending workspace resolution, architecture §3.10)
// ---------------------------------------------------------------------------

/**
 * Minimal durable intake for sources whose workspace binding needs metadata
 * that is not available at HTTP receive time (P4 stream/client, SVN
 * UUID/paths). The route persists this record before answering 202 and the
 * background resolver converts it into formal auto-commit receipts.
 *
 * Identity: `routingKey` is the stable delivery identity of the routing-stage
 * notification; redelivery returns the original record untouched. Conversion
 * is idempotent — formal receipt delivery keys derive deterministically from
 * the routing key (+ scope), so re-running conversion never creates a second
 * formal receipt (W14), and scoped splits keep `parentDeliveryId` traceable
 * to the intake (W15).
 */
export interface AcceptRoutingReceiptInput {
  readonly routingKey: string;
  readonly provider: string;
  readonly triggerName: string;
  /** Minimal replayable intake envelope (no credentials, no raw request body). */
  readonly envelope: unknown;
  /** Provider delivery id shared by every scoped split of this intake. */
  readonly parentDeliveryId?: string | null;
  readonly now: number;
}

/**
 * Frozen per-scope interpretation of one routing intake (V14). Written once
 * on the first attempt that reaches workspace resolution; later attempts and
 * post-restart recovery MUST reuse it instead of re-resolving against
 * possibly-changed workspace config.
 */
export interface FrozenScopeResolution {
  readonly repoRef: string;
  readonly branch?: string;
  readonly outcome: "match" | "legacy_binding" | "no_match" | "ambiguous" | "unbound" | "route_denied";
  /** Admission resolution snapshot when outcome is match/legacy_binding; opaque to the store. */
  readonly resolution?: unknown;
  /** Verified event frozen with the scope, so retries need no new VCS query. */
  readonly reviewEvent?: ReviewEvent;
  readonly note?: string;
}

export interface RoutingReceiptRecord {
  readonly routingId: string;
  readonly routingKey: string;
  readonly provider: string;
  readonly triggerName: string;
  readonly envelope: unknown;
  readonly parentDeliveryId: string | null;
  readonly firstAcceptedAt: number;
  /** Durable resolution attempts; terminal when `terminalError` is set. */
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly terminalError: string | null;
  /** Formal receipt ids created by conversion (deduped, append-only). */
  readonly convertedReceiptIds: readonly string[];
  /** Set when the resolver finished (with or without producing receipts). */
  readonly completedAt: number | null;
  /** Human-readable resolution outcome (e.g. no_match reason). */
  readonly note: string | null;
  /** Frozen per-scope interpretation (V14); null until first interpretation. */
  readonly resolution: readonly FrozenScopeResolution[] | null;
}

export interface AcceptRoutingReceiptResult {
  readonly receipt: RoutingReceiptRecord;
  /** True when the routing key was already accepted (idempotent replay). */
  readonly duplicate: boolean;
}

export type MemberExclusionState =
  "undecided" | "allowed" | "excluded" | "unavailable";

export interface CommitMemberRecord {
  readonly memberId: string;
  readonly streamId: string;
  readonly revision: string;
  /**
   * Earliest covering notification (lowest receipt seq) — the receipt whose
   * firstAcceptedAt drives eligibility. Assembly uses it to detect
   * force-push isolation without re-reading VCS history.
   */
  readonly coverReceiptId: string;
  /** VCS ordering key once metadata is verified; null beforehand. */
  readonly orderKey: string | null;
  /**
   * Direct parent revisions (git); empty for linear p4/svn lineage. Assembly
   * uses this for continuity and cross-push merge boundaries without
   * re-reading VCS metadata; one Git push retains its merge commits.
   */
  readonly parents: readonly string[];
  readonly status: CommitMemberStatus;
  readonly sourceSnapshot: SourceSnapshot | null;
  readonly exclusion: {
    readonly state: MemberExclusionState;
    readonly ruleId: string | null;
    readonly policyVersion: string | null;
  };
  /** firstAcceptedAt + resolved delay of the earliest covering notification. */
  readonly eligibleAt: number;
  readonly firstAcceptedAt: number;
  readonly batchId: string | null;
  /** Skip/dead reason for terminal diagnostics (e.g. excluded_source). */
  readonly terminalReason: string | null;
}

/**
 * One verified metadata observation for a covered member. `orderKey` orders
 * members within the stream by true VCS history (never by arrival, timestamps,
 * or receipt seq).
 */
export interface MemberMetadataUpsert {
  readonly revision: string;
  readonly orderKey: string;
  /** Direct parent revisions; empty for linear p4/svn lineage. */
  readonly parents: readonly string[];
  readonly sourceSnapshot: SourceSnapshot;
}

export interface ApplyMetadataPageInput {
  readonly streamId: string;
  /** Receipt whose coverage this page expands; association is idempotent. */
  readonly receiptId: string;
  readonly members: readonly MemberMetadataUpsert[];
  readonly now: number;
}

export interface ApplyMetadataPageResult {
  readonly created: number;
  readonly updated: number;
  /** Members that already existed with conflicting observations. */
  readonly conflicted: readonly string[];
}

// ---------------------------------------------------------------------------
// Scheduling heads
// ---------------------------------------------------------------------------

export interface StreamHead {
  readonly latestReceiptSeq: number;
  readonly assemblyCutSeq: number | null;
  readonly assemblyAt: number | null;
  /** Persisted scheduler backoff/calendar bound, preserved during head recomputation. */
  readonly resumeNotBefore: number | null;
  readonly streamId: string;
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly vcs: AutoCommitVcsKind;
  readonly sourceNamespace: string;
  readonly scopeRef: string;
  readonly historyGeneration: number;
  /** Earliest UTC ms at which this stream may become runnable (raw bound). */
  readonly notBefore: number | null;
  readonly activeBatchId: string | null;
  readonly reservationOwner: string | null;
  readonly reservationToken: string | null;
  readonly reservationExpiry: number | null;
  /** Receipt seq up to which coverage expansion completed. */
  readonly coverageCursor: number;
  /** CAS version; increments on every head mutation. */
  readonly version: number;
}

export interface WorkspaceHead {
  readonly workspaceId: string;
  /** Min runnable bound across streams; null when nothing is pending. */
  readonly notBefore: number | null;
  /** Monotonic fairness ticket; lowest ticket prepares first. */
  readonly fairnessSeq: number;
  readonly version: number;
}

export interface StreamHeadUpdate {
  readonly assemblyCutSeq?: number | null;
  readonly assemblyAt?: number | null;
  readonly resumeNotBefore?: number | null;
  readonly notBefore?: number | null;
  readonly coverageCursor?: number;
  readonly historyGeneration?: number;
}

// ---------------------------------------------------------------------------
// Assembly and sealing
// ---------------------------------------------------------------------------

export interface StreamReservation {
  readonly streamId: string;
  readonly token: string;
  readonly expiry: number;
  readonly version: number;
}

export interface SealBatchInput {
  readonly streamId: string;
  readonly reservationToken: string;
  readonly expectedStreamVersion: number;
  readonly batchId: string;
  readonly runId: string;
  /** Ordered members; every one must be pending, eligible, and unassigned. */
  readonly members: readonly CommitBatchMember[];
  readonly base: string;
  readonly head: string;
  readonly sourceKey: string;
  readonly exclusionPolicyVersion: string;
  readonly configPolicyVersion: string;
  readonly maxAttempts: number;
  /**
   * Config snapshot executed by this batch. The assembler passes the shared
   * snapshot when every member receipt pinned the same one; null means
   * legacy or mixed-snapshot membership (P3 groups batches on snapshot
   * boundaries so this is always set for new config-managed deployments).
   */
  readonly configSnapshotId?: string | null;
  readonly now: number;
}

export type SealBatchResult =
  | { readonly kind: "sealed" }
  | {
      readonly kind: "conflict";
      readonly reason:
        | "reservation_lost"
        | "stream_version_mismatch"
        | "member_unavailable"
        | "member_ineligible"
        | "active_batch";
      readonly memberId?: string;
    };

// ---------------------------------------------------------------------------
// Dispatch and execution leases
// ---------------------------------------------------------------------------

export interface CommitBatchRecord {
  readonly executionCheckpoint: BatchExecutionCheckpoint | null;
  readonly batchId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly vcs: AutoCommitVcsKind;
  readonly sourceNamespace: string;
  readonly scopeRef: string;
  readonly historyGeneration: number;
  readonly sourceKey: string;
  readonly members: readonly CommitBatchMember[];
  readonly base: string;
  readonly head: string;
  readonly exclusionPolicyVersion: string;
  readonly configPolicyVersion: string;
  /** Config snapshot this batch executes against; null for legacy rows. */
  readonly configSnapshotId: string | null;
  readonly status: CommitBatchStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  /**
   * 0 until the batch's first would-be-terminal failure. A would-be-dead
   * batch (exhausted attempts, permanent error, or an execution outcome that
   * cannot be proven safe) consumes its single automatic recovery instead:
   * attempts reset to 1 and the batch re-enters the outbox. A later
   * would-be-terminal failure while `recoveryAttempt` is 1 skips the batch
   * terminally so the stream keeps flowing. Manual admin retry always
   * re-arms the batch regardless of this flag.
   */
  readonly recoveryAttempt: number;
  readonly retryNotBefore: number | null;
  readonly leaseToken: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiry: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
}

export interface DispatchOutboxEntry {
  readonly batchId: string;
  readonly status: "pending" | "dispatched";
  readonly nextAttemptAt: number;
}

export interface BatchExecutionCheckpoint {
  /** Authenticated analysis progress before publication. */
  readonly sealedAnalysis?: string;
  readonly phase: "started" | "completed" | "publication_pending";
  readonly result?: unknown;
  /**
   * Per-target publication recovery state (P1). Present only while
   * `phase === "publication_pending"`: `output` carries the completed
   * analysis output and usage accounting so a re-entry republishes without
   * re-running the LLM, and `receipts` tracks each channel's delivery state.
   * Dropped on `completed`. Serialized with the checkpoint under the same
   * 1 MiB cap; oversized payloads are omitted by the writer, which degrades
   * recovery to a full replay.
   */
  readonly publication?: BatchPublicationRecovery;
}

export type PublicationReceiptStatus = "pending" | "published" | "failed" | "unknown";

/** Bounded IM diagnostics. No media IDs, diagram text or platform responses. */
export const REPORT_DIAGRAM_OUTCOMES = [
  "embedded", "separate", "ascii_embedded", "ascii_separate", "linked_brief", "text_only", "missing_source",
  "graph_limit", "label_too_long", "unsupported_label", "unsupported_source", "unsupported_layout", "render_failed", "upload_rejected", "upload_unknown", "image_rejected",
] as const;
export type ReportDiagramOutcome = typeof REPORT_DIAGRAM_OUTCOMES[number];

export interface PublicationReceipt {
  /** Output channel name (matches DispatchResult.channel). */
  readonly channel: string;
  readonly status: PublicationReceiptStatus;
  readonly externalId?: string;
  /** Executor attempts touching this channel; excludes internal HTTP retries. */
  readonly attempts: number;
  readonly lastError?: string;
  readonly updatedAt: number;
}

export interface BatchPublicationRecovery {
  /** Serialized analysis output and accounting for LLM-free replay. */
  readonly output: unknown;
  readonly receipts: readonly PublicationReceipt[];
  /** Versioned remote-write journal; absent on pre-reconciliation checkpoints. */
  readonly remote?: { readonly version: 1; readonly operations: readonly RemotePublicationOperation[] };
}

/** No credentials, request bodies, directory data, or upstream error bodies. */
export interface RemotePublicationOperation {
  readonly id: string;
  readonly channel: string;
  readonly call: string;
  readonly strategy: "marker" | "state" | "delete" | "feishu_uuid" | "unqueryable";
  readonly status: "unknown" | "confirmed" | "rejected";
  /**
   * Logical send identity (e.g. app/agent plus part ordinal for chunked IM
   * reports). Names only — never credentials, URLs, or recipient ids.
   */
  readonly identity?: string;
  /** Git API resource only. Webhook URLs and recipient IDs are never persisted. */
  readonly target?: string;
  readonly scope?: string;
  readonly collection?: boolean;
  readonly expectedState?: string;
  readonly attempts: number;
  readonly reconciliations: number;
  readonly firstAttemptAt: number;
  readonly updatedAt: number;
  readonly response?: { readonly status: number; readonly data: Readonly<Record<string, string | number>> };
}

/** Claim one due outbox entry for dispatch into the execution queue. */
export interface ClaimedDispatch {
  readonly batch: CommitBatchRecord;
  readonly claimToken: string;
}

export type BatchCompletion =
  | { readonly outcome: "completed" }
  | { readonly outcome: "skipped"; readonly reason: string };

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ReceiptQueryResult {
  readonly receipt: AutoCommitReceipt;
  readonly memberCounts: Readonly<Record<CommitMemberStatus, number>>;
}

export interface NextWake {
  /** Raw earliest bound across streams/outbox/leases, or null when idle. */
  readonly at: number;
  readonly reason: SchedulingWaitReason | "outbox_dispatch" | "lease_reclaim" | "routing_resolution";
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

/** Filter for operator-driven batch cancellation (IM `aicr cancel`, admin). */
export interface CancelQueuedBatchesInput {
  /** Restrict to explicit batch ids (admin by-id force close). */
  readonly batchIds?: readonly string[];
  /**
   * Restrict cancellation to these statuses. Defaults to the queued set
   * (`dispatch_pending`/`queued`/`retry_wait`); callers may include
   * `running` for force-termination of lease-zombie rows.
   */
  readonly statuses?: readonly CommitBatchStatus[];
  readonly workspaceId?: string;
  readonly triggerName?: string;
  /** Exact scope (repo) match. */
  readonly scopeRef?: string;
  /** Revision prefix matched against the batch head. */
  readonly head?: string;
  /** Match batches created strictly before this epoch ms. */
  readonly createdBefore?: number;
  /** Running rows must still own this token when terminally closed. */
  readonly leaseToken?: string;
  readonly leaseExpiredBefore?: number;
  /** Terminal reason recorded on the batch and its members. */
  readonly reason?: string;
}

/** Snapshot every page before mutating statuses; a UI page is not a work scan. */
export async function readAllAutoCommitBatches(
  store: AutoCommitStore,
  statuses: readonly CommitBatchStatus[],
): Promise<readonly CommitBatchRecord[]> {
  const records = new Map<string, CommitBatchRecord>();
  for (let offset = 0; ; offset += 256) {
    const page = await store.readBatchesByStatus(statuses, 256, offset);
    for (const record of page) records.set(record.batchId, record);
    if (page.length < 256) return [...records.values()];
  }
}

export interface AutoCommitStore {
  readonly backendKind: string;

  acceptReceipt(input: AcceptReceiptInput): Promise<AcceptReceiptResult>;

  /**
   * Snapshot ids this store still depends on (P2 retention source):
   * snapshots referenced by receipts that own at least one pending member,
   * plus snapshots referenced by batches in a non-terminal status
   * (completed/skipped release their pin; dead keeps it because manual
   * recovery may re-execute the batch). The config snapshot GC subtracts
   * this set from its reclaim candidates.
   */
  listActiveConfigSnapshotIds(now: number): Promise<readonly string[]>;
  /**
   * Persist a routing-stage intake whose workspace binding requires metadata
   * unavailable at receive time. Atomic and idempotent per `routingKey`;
   * replay returns the original record without resetting `firstAcceptedAt`.
   */
  acceptRoutingReceipt(
    input: AcceptRoutingReceiptInput,
  ): Promise<AcceptRoutingReceiptResult>;

  /**
   * Routing receipts awaiting resolution: not terminal, not completed, and
   * due (`nextAttemptAt` null or ≤ now), in acceptance order.
   */
  readDueRoutingReceipts(
    now: number,
    limit: number,
  ): Promise<readonly RoutingReceiptRecord[]>;

  /** Single routing receipt by id, in any state (completed/terminal included). */
  getRoutingReceipt(routingId: string): Promise<RoutingReceiptRecord | undefined>;

  /** Increment durable resolution attempts; null retryAt makes this failure terminal. */
  recordRoutingReceiptFailure(
    routingId: string,
    error: string,
    retryAt: number | null,
  ): Promise<void>;

  /**
   * Record conversion progress: appended formal receipt ids are deduped
   * (re-running conversion after a crash never duplicates), `complete` marks
   * the intake fully resolved so it leaves the due set. The optional note
   * documents outcomes that produce no formal receipt (e.g. no_match).
   */
  /**
   * Freeze the per-scope interpretation (V14). Set-if-null: a concurrent or
   * retried attempt never overwrites the first interpretation; the returned
   * record carries the authoritative frozen value.
   */
  recordRoutingReceiptResolution(
    routingId: string,
    resolution: readonly FrozenScopeResolution[],
    now: number,
  ): Promise<RoutingReceiptRecord>;

  recordRoutingReceiptConversion(
    routingId: string,
    input: {
      readonly addedReceiptIds?: readonly string[];
      readonly complete?: boolean;
      readonly note?: string;
    },
    now: number,
  ): Promise<RoutingReceiptRecord>;

  applyMetadataPage(
    input: ApplyMetadataPageInput,
  ): Promise<ApplyMetadataPageResult>;

  /**
   * Persist the receipt's metadata expansion resume point. Written after the
   * page's members (never before), so a crash between the two re-reads an
   * idempotent page instead of skipping it. `null` marks full expansion.
   */
  setReceiptMetadataCursor(
    receiptId: string,
    cursor: string | null,
    now: number,
  ): Promise<void>;

  /** Increment durable metadata attempts; null retryAt makes this failure terminal. */
  recordReceiptMetadataFailure(
    receiptId: string,
    error: string,
    retryAt: number | null,
    now: number,
  ): Promise<void>;

  /**
   * Record exclusion verdicts for a page of members and advance nothing else.
   * Excluded members transition pending → skipped with reason
   * `excluded_source` in the same atomic page write; they never receive a run,
   * job, or outbox entry.
   */
  applyExclusionVerdicts(input: {
    readonly streamId: string;
    readonly verdicts: readonly {
      readonly memberId: string;
      readonly state: MemberExclusionState;
      readonly ruleId?: string;
      readonly policyVersion: string;
    }[];
    readonly now: number;
  }): Promise<void>;

  /** Workspace heads runnable at `now` (raw bounds), in fairness order. */
  readRunnableWorkspaceHeads(
    now: number,
    limit: number,
  ): Promise<readonly WorkspaceHead[]>;

  /** Stream heads of a workspace ordered by runnable bound (nulls last). */
  readStreamHeads(
    workspaceId: string,
    limit: number,
  ): Promise<readonly StreamHead[]>;

  readStreamHead(streamId: string): Promise<StreamHead | undefined>;

  /** Pending members of a stream in metadata order (orderKey nulls first, seq order). */
  readPendingMembers(
    streamId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<CommitMemberRecord>>;

  /** Direct bounded lookup, preserving requested order and omitting unknown ids. Maximum 512. */
  readMembers(
    memberIds: readonly string[],
  ): Promise<readonly CommitMemberRecord[]>;

  /** Receipts of a stream with seq in (fromSeq, toSeq], ascending — the assembly cut input. */
  readStreamReceipts(
    streamId: string,
    fromSeq: number,
    toSeq: number,
    limit: number,
  ): Promise<readonly AutoCommitReceipt[]>;

  /** Receipt ids associated with a member (paged; association is many-to-many). */
  readMemberReceipts(
    memberId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<string>>;

  /** Members associated with a receipt (paged). */
  readReceiptMembers(
    receiptId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<CommitMemberRecord>>;

  acquireStreamReservation(
    streamId: string,
    ownerId: string,
    ttlMs: number,
    now: number,
  ): Promise<StreamReservation | undefined>;

  renewStreamReservation(
    streamId: string,
    token: string,
    ttlMs: number,
    now: number,
  ): Promise<boolean>;

  releaseStreamReservation(
    streamId: string,
    token: string,
    now: number,
  ): Promise<void>;

  updateStreamHead(
    streamId: string,
    expectedVersion: number,
    update: StreamHeadUpdate,
    now: number,
  ): Promise<boolean>;

  /** Advance the workspace fairness ticket after it consumed a prepare slot. */
  rotateWorkspaceFairness(workspaceId: string, now: number): Promise<void>;

  sealBatch(input: SealBatchInput): Promise<SealBatchResult>;

  /** Read due outbox entries and stamp dispatch claims atomically. */
  claimDispatch(
    now: number,
    ownerId: string,
    limit: number,
    excludedWorkspaceIds?: readonly string[],
  ): Promise<readonly ClaimedDispatch[]>;

  /** Mark an outbox entry dispatched after the execution enqueue succeeded. */
  confirmDispatch(
    batchId: string,
    claimToken: string,
    now: number,
  ): Promise<void>;

  /** Re-open a pending outbox entry when the execution enqueue failed. */
  abortDispatch(
    batchId: string,
    claimToken: string,
    nextAttemptAt: number,
    now: number,
  ): Promise<void>;

  /** Lease the batch for execution after the consumer picked the job up. */
  startBatchExecution(
    batchId: string,
    ownerId: string,
    ttlMs: number,
    now: number,
    limits?: { readonly global: number; readonly workspace: number },
  ): Promise<string | undefined>;

  /** Requeue a queued batch without consuming an execution attempt; running batches are untouched. */
  deferBatchExecution(
    batchId: string,
    nextAttemptAt: number,
    now: number,
  ): Promise<void>;

  /** Durable side-effect checkpoint, maximum serialized size 1 MiB; fenced by the live execution lease. */
  checkpointBatchExecution(
    batchId: string,
    token: string,
    checkpoint: BatchExecutionCheckpoint,
    now: number,
  ): Promise<boolean>;

  renewBatchLease(
    batchId: string,
    token: string,
    ttlMs: number,
    now: number,
  ): Promise<boolean>;

  completeBatch(
    batchId: string,
    token: string,
    completion: BatchCompletion,
    now: number,
  ): Promise<void>;

  /**
   * Record a failed execution attempt. `dead=true` marks a would-be-terminal
   * failure (permanent error or exhausted attempts): the store consumes the
   * batch's single automatic recovery on the first such failure (attempts
   * reset, outbox re-armed) and terminally skips the batch on the second,
   * releasing the stream. Dead as a persisted status is only written for
   * pre-upgrade rows and never blocks a stream under the current contract.
   */
  failBatch(
    batchId: string,
    token: string,
    error: string,
    retryNotBefore: number | null,
    dead: boolean,
    now: number,
  ): Promise<void>;

  /** Reclaim batches whose lease expired; returns reclaimed batch ids. */
  reclaimExpiredBatchLeases(
    now: number,
    limit: number,
  ): Promise<readonly string[]>;

  /**
   * Reclaim running/queued batches still leased by `ownerId` regardless of
   * lease expiry. Called once at scheduler start: the previous process with
   * this consumer identity is gone by construction, so its leases are stale
   * even before their TTL lapses (deploy restarts must not wait out the
   * lease window to retry interrupted executions). Single-instance contract —
   * concurrent schedulers must use distinct consumer ids.
   */
  reclaimBatchesByOwner(
    ownerId: string,
    now: number,
  ): Promise<readonly string[]>;

  /**
   * Re-arm every dead batch for its single automatic recovery: status →
   * retry_wait, attempts reset to 1, `recoveryAttempt` pinned to 1, a fresh
   * outbox entry, and the stream's `activeBatchId` released. Called at boot
   * so pre-upgrade dead batches (which jammed their streams) resume instead
   * of waiting for manual repair. Returns the re-armed batch ids.
   */
  recoverDeadBatches(now: number): Promise<readonly string[]>;

  /**
   * Manual admin retry for a terminal batch (dead/skipped): re-arm with a
   * fresh full attempt budget (`recoveryAttempt` stays 1 so a repeated
   * terminal failure skips again instead of looping) and re-pin the batch to
   * `configSnapshotId` — the caller passes the CURRENT admission generation so
   * operators re-arm precisely to pick up settings changed since the original
   * admission (e.g. a raised `review.max_patch_bytes`). A remote publication
   * journal and its analysis payload survive this reset. Returns the updated
   * record, or undefined when the batch is unknown or not terminal.
   */
  requeueBatchForRecovery(
    batchId: string,
    now: number,
    configSnapshotId?: string | null,
  ): Promise<CommitBatchRecord | undefined>;

  /** Batches currently in one of `statuses`, newest first (admin listing). */
  readBatchesByStatus(
    statuses: readonly CommitBatchStatus[],
    limit: number,
    offset?: number,
    history?: { readonly maxCount: number; readonly before: number },
  ): Promise<readonly CommitBatchRecord[]>;

  /** Remove terminal history only; keep receipt/member deduplication and active streams. */
  pruneBatchHistory(maxCount: number, before: number, limit?: number): Promise<number>;

  /**
   * Queue timeout sweep: pending (never-batched) members whose eligibility
   * fell before `cutoff` become terminally skipped with reason
   * `queued_timeout`, and receipts that then own no non-terminal members and
   * were accepted before `cutoff` get `resolution = 'timeout'`. Returns the
   * receipt ids whose resolution this call set, so the caller can mirror the
   * state change onto the dashboard webhook event log. Optional
   * `workspaceId` scopes the sweep (per-workspace timeout policy).
   */
  timeoutStaleQueue(
    cutoff: number,
    now: number,
    workspaceId?: string,
  ): Promise<readonly string[]>;

  /**
   * Queue timeout sweep for batches: `dispatch_pending`/`queued`/`retry_wait`
   * batches whose creation fell before `cutoff` become terminally skipped
   * (reason `queued_timeout`), their members skipped, outbox entries removed
   * and streams released. Returns the affected batch/run ids so the caller can
   * mirror the outcome onto review run marker rows. Running batches stay under
   * the lease/retry lifecycle and are not timed out here.
   */
  timeoutStaleBatches(
    cutoff: number,
    workspaceId?: string,
  ): Promise<readonly { readonly batchId: string; readonly runId: string }[]>;

  /**
   * Operator-driven cancellation: terminal-skips non-terminal batches
   * matching the filter (see `CancelQueuedBatchesInput`). Callers terminate
   * genuinely running batches through the scheduler's in-process abort first
   * and use this only for the store side or force cleanup.
   */
  cancelQueuedBatches(
    input: CancelQueuedBatchesInput,
  ): Promise<readonly { readonly batchId: string; readonly runId: string }[]>;

  /**
   * Clear the retry backoff (and any dispatch claim) of a
   * retry_wait/queued/dispatch_pending batch so the next dispatch round picks
   * it up immediately. Terminal and running batches are rejected (undefined).
   */
  requeueStalledBatch(
    batchId: string,
    now: number,
  ): Promise<CommitBatchRecord | undefined>;

  /**
   * Routing-intake linkage for the queue-timeout mirror: returns the routing
   * receipt ids whose conversion created any of `receiptIds`. The webhook
   * events recorded at routing intake carry `detail.routingId` (no formal
   * receipt id exists at that point), so flipping them to the terminal
   * `timeout` decision needs this mapping when a converted formal receipt
   * times out.
   */
  listRoutingIntakeIdsForReceipts(
    receiptIds: readonly string[],
  ): Promise<readonly string[]>;

  readBatch(batchId: string): Promise<CommitBatchRecord | undefined>;

  getReceipt(receiptId: string): Promise<ReceiptQueryResult | undefined>;

  /** Raw earliest scheduling signal across heads, outbox, and leases. */
  readNextWake(): Promise<NextWake | undefined>;

  close?(): void;
}

export function computeMemberEligibility(
  firstAcceptedAt: number,
  delaySeconds: number,
): number {
  return firstAcceptedAt + delaySeconds * 1000;
}

/** Merge fresh evidence without downgrading known fields or clearing a conflict. */
export function mergeSourceEvidence(
  prior: SourceSnapshot,
  next: SourceSnapshot,
  preferNextRange = false,
): SourceSnapshot {
  const fields = { ...prior.fields };
  let conflict =
    prior.status === "conflicted" ||
    next.status === "conflicted" ||
    (prior.sourceKey !== null &&
      next.sourceKey !== null &&
      prior.sourceKey !== next.sourceKey);
  for (const key of [
    "authorName",
    "authorEmail",
    "committerName",
    "committerEmail",
    "user",
    "client",
    "svnAuthor",
  ] as const) {
    const a = prior.fields[key];
    const b = next.fields[key];
    if (a?.status === "conflicted") {
      conflict = true;
      continue;
    }
    if (a?.status === "known" && b?.status === "known" && a.value !== b.value) {
      fields[key] = {
        status: "conflicted",
        ...(b.value !== undefined ? { value: b.value } : {}),
        ...(a.value !== undefined ? { previousValue: a.value } : {}),
      };
      conflict = true;
    } else if (b?.status === "conflicted" || a?.status !== "known") {
      if (b) fields[key] = b;
      if (b?.status === "conflicted") conflict = true;
    }
  }
  const sourceKey = conflict
    ? null
    : deriveSourceKey(next.vcs, next.sourceNamespace, fields);
  const merged = {
    ...next,
    fields,
    sourceKey,
    status: conflict
      ? ("conflicted" as const)
      : sourceKey === null
        ? ("unavailable" as const)
        : ("known" as const),
  };
  // Range evidence belongs to the earliest covering receipt, independently
  // of which later observation completes the source fields.
  const range = preferNextRange ? next : prior;
  delete merged.historyRewrite;
  delete merged.historyBaseRevision;
  if (range.historyRewrite !== undefined)
    merged.historyRewrite = range.historyRewrite;
  if (range.historyBaseRevision !== undefined)
    merged.historyBaseRevision = range.historyBaseRevision;
  return merged;
}
