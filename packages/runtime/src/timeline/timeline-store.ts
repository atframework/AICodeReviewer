import { createHash, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ReusedAttemptOrigin, TimelineEventHeader, TimelineNodeState } from "@aicr/plugin-sdk/contracts/live";
import type { BlobStore, StateCommit, StatePrecondition, StateStore } from "@aicr/plugin-sdk/contracts/storage";

import { timelineSummary } from "./event-summary.js";

const RUN_TIMELINE_META = "timeline_run_meta";
const TIMELINE_EVENTS = "timeline_events";
const TIMELINE_AUDIT = "timeline_access_audit";
const PRIVATE_ARTIFACT_COMMIT_ATTEMPTS = 5;
const eventKeyFor = (runId: string, seq: number) => `${runId}:${String(seq).padStart(10, "0")}`;

const SECRET_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: "github_token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu },
  { name: "openai_key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/gu },
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/gu },
  { name: "bearer_token", regex: /Bearer\s+[A-Za-z0-9._-]{16,}/gu },
  { name: "private_key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu },
  { name: "generic_secret_kv", regex: /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["']?[A-Za-z0-9_/-]{12,}["']?/giu },
];

export function redactSecrets(text: string): { readonly redacted: string; readonly classes: readonly string[] } {
  let out = text;
  const matched = new Set<string>();
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.regex, () => {
      matched.add(rule.name);
      return `[REDACTED:${rule.name}]`;
    });
  }
  return { redacted: out, classes: [...matched].sort() };
}

/**
 * Streaming redactor that keeps a trailing overlap window so secrets split
 * across chunk boundaries are caught and redacted before emission (T04).
 */
export class StreamingChunkRedactor {
  private carry = "";
  private readonly overlapBytes: number;
  readonly matchedClasses = new Set<string>();

  constructor(overlapBytes = 128) {
    this.overlapBytes = overlapBytes;
  }

  push(chunk: string): string {
    const combined = this.carry + chunk;
    const { redacted, classes } = redactSecrets(combined);
    for (const c of classes) this.matchedClasses.add(c);
    if (redacted.length <= this.overlapBytes) {
      this.carry = redacted;
      return "";
    }
    const emitLen = redacted.length - this.overlapBytes;
    const out = redacted.slice(0, emitLen);
    this.carry = redacted.slice(emitLen);
    return out;
  }

  flush(): string {
    const { redacted, classes } = redactSecrets(this.carry);
    for (const c of classes) this.matchedClasses.add(c);
    this.carry = "";
    return redacted;
  }
}

export interface TimelineRunMeta {
  readonly runId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly retentionDays: number;
  readonly lastSeq: number;
  readonly analysisFinishedAt?: number;
  readonly expiresAt?: number;
  readonly expiresBy?: number;
  readonly purgedAt?: number;
  readonly compactedAt?: number;
  readonly compaction?: { readonly afterSeq: number; readonly pendingDeletes: readonly string[] };
  readonly producerSeqs: Readonly<Record<string, number>>;
  readonly contentVersions: readonly string[];
  readonly contentScopes?: readonly string[];
  /** Engine checkpoints share the expiry and encryption scope but cannot be read by the Admin body endpoint. */
  readonly privateVersions?: Readonly<Record<string, string>>;
}

type PurgeRun = (meta: TimelineRunMeta, condition: StatePrecondition, call: Call) => Promise<void>;

export interface TimelineAccessAuditRecord {
  readonly auditId: string;
  readonly runId: string;
  readonly workspaceUid: string;
  readonly actor: string;
  readonly action: "compact" | "list_timeline" | "read_content" | "stream_subscribe" | "export";
  readonly targetRef?: string;
  readonly allowed: boolean;
  readonly reasonCode: string;
  readonly at: number;
}

/**
 * Persistent Timeline & Content Store enforcing:
 * - strictly monotonic per-run `seq`
 * - producer deduplication `(producerId, localSeq)`
 * - mandatory secret redaction before blob persistence
 * - exact retention cutoff `expiresAt = analysisFinishedAt + retentionDays * 86400_000`
 * - delivery reconciliation / background maintenance / viewing NEVER extend `expiresAt` (T04, T94)
 * - mandatory access audit logging without storing raw content
 */
export class TimelineStore {
  private readonly stateStore: StateStore;
  private readonly blobStore: BlobStore;
  private readonly now: () => number;
  private readonly retentionDays: (workspaceUid: WorkspaceUid) => number;
  private readonly compactFinished: (workspaceUid: WorkspaceUid) => boolean;
  private readonly detailCollections: readonly string[];
  private readonly onPurgeRun: PurgeRun | undefined;
  private readonly onSetRunScopeExpiry?: (scope: string, expiresAt: number) => void | Promise<unknown>;
  private readonly onDestroyRunScope?: (scope: string) => void | Promise<unknown>;
  private readonly authorizeContentScope?: (scope: string, call: Call) => Promise<void>;

  constructor(options: {
    readonly stateStore: StateStore;
    readonly blobStore: BlobStore;
    readonly now?: () => number;
    readonly retentionDays?: (workspaceUid: WorkspaceUid) => number;
    readonly compactFinished?: (workspaceUid: WorkspaceUid) => boolean;
    readonly detailCollections?: readonly string[];
    /** Conditional cleanup for associated rows which cannot be deleted solely by prefix. */
    readonly onPurgeRun?: PurgeRun;
    readonly onSetRunScopeExpiry?: (scope: string, expiresAt: number) => void | Promise<unknown>;
    readonly onDestroyRunScope?: (scope: string) => void | Promise<unknown>;
    readonly authorizeContentScope?: (scope: string, call: Call) => Promise<void>;
  }) {
    this.stateStore = options.stateStore;
    this.blobStore = options.blobStore;
    this.now = options.now ?? Date.now;
    this.retentionDays = options.retentionDays ?? (() => 7);
    this.compactFinished = options.compactFinished ?? (() => false);
    this.detailCollections = options.detailCollections ?? [];
    this.onPurgeRun = options.onPurgeRun;
    if (options.onSetRunScopeExpiry) {
      this.onSetRunScopeExpiry = options.onSetRunScopeExpiry;
    }
    if (options.onDestroyRunScope) {
      this.onDestroyRunScope = options.onDestroyRunScope;
    }
    if (options.authorizeContentScope) this.authorizeContentScope = options.authorizeContentScope;
  }

  private blobScopeForRun(workspaceUid: string, runId: string): string {
    return `timeline:${workspaceUid}:${runId}`;
  }

  prepareNewRun(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly retentionDays?: number;
    readonly expiresBy?: number;
  }) {
    const meta: TimelineRunMeta = {
      runId: input.runId,
      workspaceUid: input.workspaceUid,
      retentionDays: input.retentionDays ?? this.retentionDays(input.workspaceUid),
      ...(input.expiresBy === undefined ? {} : { expiresBy: input.expiresBy }),
      lastSeq: 0,
      producerSeqs: {},
      contentVersions: [],
    };
    return {
      meta,
      preconditions: [{ collection: RUN_TIMELINE_META, key: input.runId, expectedVersion: null }],
      mutations: [{ collection: RUN_TIMELINE_META, op: "put" as const, key: input.runId, value: meta }],
    };
  }

  async prepareNewRunWithInput(input: Parameters<TimelineStore["prepareNewRun"]>[0] & {
    readonly key: string;
    readonly content: string;
    readonly deadlineAt: number;
  }, call: Call) {
    if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.timeline_private_write_denied");
    }
    const prepared = this.prepareNewRun(input);
    // The initial object needs its own cutoff even if admission never commits.
    const expiresAt = Math.min(input.expiresBy ?? Infinity, input.deadlineAt + prepared.meta.retentionDays * 86_400_000);
    const version = await this.writePrivateBody(input.workspaceUid, input.runId, input.content, call, expiresAt);
    const meta = { ...prepared.meta, privateVersions: { [input.key]: version } };
    return { ...prepared, meta, mutations: prepared.mutations.map((mutation) => ({ ...mutation, value: meta })) };
  }

  async retentionCutoff(runId: string, finishedAt: number, call: Call): Promise<number> {
    return (await this.retentionInfo(runId, finishedAt, call)).expiresAt;
  }

  async retentionInfo(runId: string, finishedAt: number, call: Call) {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: runId }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.NotFound, "errors.timeline_not_found");
    }
    return {
      expiresAt: row.value.expiresAt ?? Math.min(row.value.expiresBy ?? Infinity, finishedAt + row.value.retentionDays * 86_400_000),
      compact: row.value.compactedAt !== undefined || row.value.compaction !== undefined,
    };
  }

  async initRun(input: Parameters<TimelineStore["prepareNewRun"]>[0], call: Call): Promise<TimelineRunMeta> {
    const existing = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (existing) return existing.value;
    const { meta, preconditions, mutations } = this.prepareNewRun(input);
    await this.stateStore.commit({ preconditions, mutations }, call);
    return meta;
  }

  async appendEvent(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly producerId: string;
    readonly localSeq: number;
    readonly executionId: string;
    readonly attemptId: string;
    readonly nodeId: string;
    readonly nodeState?: TimelineNodeState;
    readonly reusedFrom?: ReusedAttemptOrigin;
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly parentId?: string;
    readonly type: string;
    readonly content?: string;
    readonly mediaType?: string;
    readonly bodyScope?: string;
  }, call: Call): Promise<TimelineEventHeader> {
    let currentRow = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!currentRow) {
      await this.initRun({ runId: input.runId, workspaceUid: input.workspaceUid }, call);
      currentRow = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    }
    const latestMeta = currentRow!.value;
    const expiresAt = latestMeta.expiresAt ?? latestMeta.expiresBy;
    if (latestMeta.workspaceUid !== input.workspaceUid) throw createSdkError(ErrorCode.NotFound, "errors.timeline_not_found");
    if (latestMeta.purgedAt !== undefined || (expiresAt !== undefined && this.now() >= expiresAt)) {
      throw createSdkError(ErrorCode.Expired, "errors.timeline_expired");
    }

    // Producer deduplication
    const lastProducerSeq = latestMeta.producerSeqs[input.producerId] ?? 0;
    if (input.localSeq <= lastProducerSeq) {
      let cursor: string | undefined;
      do {
        const page = await this.stateStore.scan<TimelineEventHeader>(
          { collection: TIMELINE_EVENTS, prefix: `${input.runId}:`, ...(cursor ? { cursor } : {}), limit: 1000 }, call,
        );
        const existing = page.items.find((e) => e.value.eventId === `${input.producerId}:${input.localSeq}`);
        if (existing) return existing.value;
        cursor = page.next;
      } while (cursor);
      throw createSdkError(ErrorCode.Conflict, "errors.timeline_producer_sequence_reused");
    }

    let bodyRef: string | undefined;
    let digest: string | undefined;
    let redactions: readonly string[] | undefined;
    let summary: TimelineEventHeader["summary"];
    const contentVersions = [...latestMeta.contentVersions];
    const contentScopes = new Set(latestMeta.contentScopes);

    if (input.content !== undefined) {
      const baseScope = this.blobScopeForRun(latestMeta.workspaceUid, input.runId);
      if (input.bodyScope) {
        if (!input.bodyScope.startsWith(`${baseScope}:`) || !this.authorizeContentScope) {
          throw createSdkError(ErrorCode.Denied, "errors.timeline_content_scope_invalid");
        }
        await this.authorizeContentScope(input.bodyScope, call);
        contentScopes.add(input.bodyScope);
      }
      const scrubbed = redactSecrets(input.content);
      // A scoped body can be revoked independently of the enclosing run.
      if (!input.bodyScope) summary = timelineSummary(input.type, scrubbed.redacted);
      const buf = Buffer.from(scrubbed.redacted, "utf8");
      digest = createHash("sha256").update(buf).digest("hex");
      // A deferred shadow can wake many times after the formal report is committed.
      // Keep its progress but never rebuild a compacted transcript.
      if (latestMeta.analysisFinishedAt === undefined ||
          (!latestMeta.compaction && latestMeta.compactedAt === undefined && !this.compactFinished(latestMeta.workspaceUid))) {
        const upload = await this.blobStore.begin(
          {
            scope: input.bodyScope ?? baseScope,
            mediaType: input.mediaType ?? "text/plain; charset=utf-8",
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          },
          call,
        );
        const part = await this.blobStore.part({ uploadId: upload.uploadId, index: 1, digest, body: buf }, call);
        const completed = await this.blobStore.complete({ uploadId: upload.uploadId, parts: [part.partRef] }, call);
        bodyRef = completed.version;
        contentVersions.push(completed.version);
      }
      if (scrubbed.classes.length > 0) redactions = scrubbed.classes;
    }

    const nextSeq = latestMeta.lastSeq + 1;
    const header: TimelineEventHeader = {
      runId: input.runId,
      seq: nextSeq,
      eventId: `${input.producerId}:${input.localSeq}`,
      executionId: input.executionId,
      attemptId: input.attemptId,
      nodeId: input.nodeId,
      ...(input.nodeState ? { nodeState: input.nodeState } : {}),
      ...(input.reusedFrom ? { reusedFrom: input.reusedFrom } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      type: input.type,
      at: this.now(),
      ...(bodyRef ? { bodyRef } : {}),
      ...(digest ? { digest } : {}),
      ...(redactions ? { redactions } : {}),
      ...(summary ? { summary } : {}),
    };

    const eventKey = eventKeyFor(input.runId, nextSeq);
    const updatedMeta: TimelineRunMeta = {
      ...latestMeta,
      lastSeq: nextSeq,
      producerSeqs: { ...latestMeta.producerSeqs, [input.producerId]: input.localSeq },
      contentVersions,
      ...(contentScopes.size ? { contentScopes: [...contentScopes] } : {}),
    };

    await this.stateStore.commit(
      {
        preconditions: [{ collection: RUN_TIMELINE_META, key: input.runId, expectedVersion: currentRow!.version }],
        mutations: [
          { collection: RUN_TIMELINE_META, op: "put", key: input.runId, value: updatedMeta },
          { collection: TIMELINE_EVENTS, op: "put", key: eventKey, value: header },
        ],
      },
      call,
    );
    return header;
  }

  /**
   * Freeze `analysisFinishedAt` ONCE — subsequent retries, delivery reconciliations,
   * background maintenance, or manual views NEVER alter or extend `expiresAt` (T04, T94).
   */
  async markAnalysisFinished(runId: string, call: Call, finishedAt = this.now()): Promise<TimelineRunMeta> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: runId }, call);
    if (!row) {
      throw createSdkError(ErrorCode.NotFound, "errors.timeline_run_not_found", { args: { runId } });
    }
    if (row.value.analysisFinishedAt !== undefined) {
      return row.value;
    }
    const expiresAt = Math.min(row.value.expiresBy ?? Infinity, finishedAt + row.value.retentionDays * 86_400_000);
    await this.onSetRunScopeExpiry?.(this.blobScopeForRun(row.value.workspaceUid, runId), expiresAt);
    for (const scope of row.value.contentScopes ?? []) await this.onSetRunScopeExpiry?.(scope, expiresAt);
    const updated: TimelineRunMeta = {
      ...row.value,
      analysisFinishedAt: finishedAt,
      expiresAt,
    };
    await this.stateStore.commit(
      {
        preconditions: [{ collection: RUN_TIMELINE_META, key: runId, expectedVersion: row.version }],
        mutations: [{ collection: RUN_TIMELINE_META, op: "put", key: runId, value: updated }],
      },
      call,
    );
    return updated;
  }

  async readTimeline(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly actor: string;
    readonly afterSeq?: number;
    readonly limit?: number;
    readonly continuation?: boolean;
  }, call: Call): Promise<{ readonly events: readonly TimelineEventHeader[]; readonly expiresAt?: number; readonly finished: boolean; readonly hasMore: boolean }> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!row || row.value.workspaceUid !== input.workspaceUid) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, false, "not_found_or_cross_workspace", call);
      throw createSdkError(ErrorCode.NotFound, "errors.timeline_not_found", { args: { runId: input.runId } });
    }
    const expiresAt = row.value.expiresAt ?? row.value.expiresBy;
    if (row.value.purgedAt !== undefined || (expiresAt !== undefined && this.now() >= expiresAt)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, false, "expired_410", call);
      throw createSdkError(ErrorCode.Expired, "errors.timeline_expired", { args: { runId: input.runId } });
    }

    const afterSeq = Number.isSafeInteger(input.afterSeq) && (input.afterSeq ?? 0) > 0 ? input.afterSeq! : 0;
    const scanned = await this.stateStore.scan<TimelineEventHeader>(
      { collection: TIMELINE_EVENTS, prefix: `${input.runId}:`, cursor: eventKeyFor(input.runId, afterSeq), limit: input.limit ?? 500 },
      call,
    );
    const events = scanned.items.map((r) => r.value);
    if (!input.continuation || events.length) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, true, "ok", call);
    }
    return {
      events, finished: row.value.analysisFinishedAt !== undefined, hasMore: scanned.next !== undefined,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  async savePrivateArtifact(runId: string, key: string, content: string, call: Call,
    { allowFinished = false, prepareReceipt }: {
      readonly allowFinished?: boolean;
      readonly prepareReceipt?: () => Promise<Pick<StateCommit, "preconditions" | "mutations"> | undefined>;
    } = {}): Promise<void> {
    const params = { collection: RUN_TIMELINE_META, key: runId };
    let pendingVersion: string | undefined;
    try {
      for (let attempt = 1; ; attempt++) {
        const row = await this.stateStore.read<TimelineRunMeta>(params, call);
        const expiresAt = row?.value.expiresAt ?? row?.value.expiresBy;
        if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId) || row.value.purgedAt !== undefined ||
            (row.value.analysisFinishedAt !== undefined && !allowFinished) || (expiresAt !== undefined && this.now() >= expiresAt)) {
          throw createSdkError(ErrorCode.Denied, "errors.timeline_private_write_denied");
        }
        if (Object.hasOwn(row.value.privateVersions ?? {}, key)) return;
        pendingVersion ??= await this.writePrivateBody(row.value.workspaceUid, runId, content, call, expiresAt);
        // Re-read the ledger on each CAS retry. The private reply pointer and
        // its receipt must become visible together, even if the job is cancelled next.
        const receipt = await prepareReceipt?.();
        if (expiresAt !== undefined && this.now() >= expiresAt) throw createSdkError(ErrorCode.Expired, "errors.content_expired");
        try {
          await this.stateStore.commit({
            preconditions: [{ ...params, expectedVersion: row.version }, ...(receipt?.preconditions ?? [])],
            mutations: [{ ...params, op: "put", value: { ...row.value, privateVersions: { ...row.value.privateVersions, [key]: pendingVersion } } },
              ...(receipt?.mutations ?? [])],
          }, call);
          pendingVersion = undefined;
          return;
        } catch (error) {
          // Report completion and other artifact writers can change the timeline row.
          if (attempt >= PRIVATE_ARTIFACT_COMMIT_ATTEMPTS || !(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
          call.signal.throwIfAborted();
        }
      }
    } finally {
      if (pendingVersion) await this.blobStore.delete(pendingVersion, call);
    }
  }

  private async writePrivateBody(workspaceUid: WorkspaceUid, runId: string, content: string, call: Call, expiresAt?: number) {
    const body = Buffer.from(content, "utf8");
    const upload = await this.blobStore.begin({
      scope: this.blobScopeForRun(workspaceUid, runId), mediaType: "application/json",
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }, call);
    try {
      const part = await this.blobStore.part({ uploadId: upload.uploadId, index: 1, digest: createHash("sha256").update(body).digest("hex"), body }, call);
      const { version } = await this.blobStore.complete({ uploadId: upload.uploadId, parts: [part.partRef] }, call);
      return version;
    } catch (error) {
      await this.blobStore.abort(upload.uploadId, call);
      throw error;
    }
  }

  async readPrivateArtifact(runId: string, key: string, call: Call): Promise<string | undefined> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: runId }, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) return undefined;
    const expiresAt = row.value.expiresAt ?? row.value.expiresBy;
    if (row.value.purgedAt !== undefined || (expiresAt !== undefined && this.now() >= expiresAt)) {
      throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    }
    const version = row.value.privateVersions?.[key];
    if (!version) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobStore.read({ version }, call)) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  async recordPrivateExport(runId: string, targetRef: string, actor: string, call: Call): Promise<void> {
    const workspaceUid = call.scope.workspaceUid ?? call.scope.workspaceId;
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: runId }, call);
    if (!row || row.value.workspaceUid !== workspaceUid) throw createSdkError(ErrorCode.NotFound, "errors.timeline_not_found");
    const expiresAt = row.value.expiresAt ?? row.value.expiresBy;
    if (row.value.purgedAt !== undefined || (expiresAt !== undefined && this.now() >= expiresAt)) {
      throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    }
    await this.recordAudit(runId, workspaceUid, actor, "export", targetRef, true, "authorized", call);
  }

  async deletePrivateArtifact(runId: string, key: string, call: Call): Promise<void> {
    const params = { collection: RUN_TIMELINE_META, key: runId };
    const row = await this.stateStore.read<TimelineRunMeta>(params, call);
    if (!row || row.value.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) return;
    const versions = row.value.privateVersions;
    if (!versions?.[key]) return;
    await this.blobStore.delete(versions[key], call);
    const retained = { ...versions };
    delete retained[key];
    await this.stateStore.commit({
      preconditions: [{ ...params, expectedVersion: row.version }],
      mutations: [{ ...params, op: "put", value: { ...row.value, privateVersions: retained } }],
    }, call);
  }

  async readContent(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly actor: string;
    readonly bodyRef: string;
  }, call: Call): Promise<string> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!row || row.value.workspaceUid !== input.workspaceUid) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "not_found_or_unauthorized", call);
      throw createSdkError(ErrorCode.NotFound, "errors.content_not_found");
    }
    const expiresAt = row.value.expiresAt ?? row.value.expiresBy;
    if (row.value.purgedAt !== undefined || (expiresAt !== undefined && this.now() >= expiresAt)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "expired_410", call);
      throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    }
    if (!row.value.contentVersions.includes(input.bodyRef)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "not_found_or_unauthorized", call);
      throw createSdkError(ErrorCode.NotFound, "errors.content_not_found");
    }
    const meta = await this.blobStore.head(input.bodyRef, call);
    if (!meta) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "content_deleted", call);
      throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    }
    const protectedScope = row.value.contentScopes?.includes(meta.scope) ? meta.scope : undefined;
    const checkScope = async () => {
      if (!protectedScope) return;
      try {
        if (!this.authorizeContentScope) throw createSdkError(ErrorCode.Denied, "errors.timeline_content_scope_invalid");
        await this.authorizeContentScope(protectedScope, call);
      } catch (error) {
        await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "content_scope_revoked", call);
        throw error;
      }
    };
    await checkScope();
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobStore.read({ version: input.bodyRef }, call)) {
      chunks.push(Buffer.from(chunk));
    }
    await checkScope();
    await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, true, "ok", call);
    return Buffer.concat(chunks).toString("utf8");
  }

  // Pre-summary releases stored the tool name only in the encrypted event.
  // Never copy revocable content or raw arguments into a public header.
  private async legacyTool(meta: TimelineRunMeta, event: TimelineEventHeader, call: Call) {
    if (event.summary?.tool || !event.bodyRef || (event.type !== "tool.call" && event.type !== "tool.completed")) return event.summary;
    const blob = await this.blobStore.head(event.bodyRef, call);
    if (!blob || blob.scope !== this.blobScopeForRun(meta.workspaceUid, meta.runId) || blob.byteLength > 8 * 1024 * 1024) return event.summary;
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobStore.read({ version: event.bodyRef }, call)) chunks.push(Buffer.from(chunk));
    const data = timelineSummary(event.type, Buffer.concat(chunks).toString("utf8"));
    if (!data?.tool) return event.summary;
    const { tool, callKey, failed, skipped } = data;
    return { ...event.summary, tool, ...(callKey && { callKey }), ...(failed !== undefined && { failed }), ...(skipped && { skipped }) };
  }

  /** Keep recent activity, plans, model answers and downstream work. The original expiry still applies. */
  async compactFinishedRuns(call: Call, budgetMs = Infinity): Promise<string[]> {
    const completed: string[] = [];
    const until = Date.now() + budgetMs;
    let cursor: string | undefined;
    do {
      const page = await this.stateStore.scan<TimelineRunMeta>({
        collection: RUN_TIMELINE_META, ...(cursor && { cursor }), limit: 50,
      }, call);
      cursor = page.next;
      for (const item of page.items) {
        const params = { collection: RUN_TIMELINE_META, key: item.key };
        let row = item;
        for (;;) {
          const { compaction, ...meta } = row.value;
          const expires = meta.expiresAt ?? meta.expiresBy;
          if (meta.analysisFinishedAt === undefined || meta.purgedAt !== undefined || meta.compactedAt !== undefined ||
              (expires !== undefined && expires <= this.now()) || (!compaction && !this.compactFinished(meta.workspaceUid))) break;
          if (Date.now() >= until) return completed;
          call.signal.throwIfAborted();
          if (!compaction) await this.recordAudit(meta.runId, meta.workspaceUid, "retention", "compact", undefined, true, "finished", call);
          // Persist removal of references and the deletion list in one CAS. A crash
          // or a simultaneous shadow append can only repeat idempotent deletes.
          for (const version of compaction?.pendingDeletes ?? []) await this.blobStore.delete(version, call);
          const removed = new Set<string>();
          let afterSeq = compaction?.afterSeq ?? 0;
          const mutations: StateCommit["mutations"][number][] = [];
          if (afterSeq < meta.lastSeq) {
            const events = await this.stateStore.scan<TimelineEventHeader>({
              collection: TIMELINE_EVENTS, prefix: meta.runId + ":", cursor: eventKeyFor(meta.runId, afterSeq), limit: 400,
            }, call);
            const owned = new Set(meta.contentVersions);
            for (const { key, value: event } of events.items) {
              afterSeq = event.seq;
              if (!event.bodyRef || !owned.has(event.bodyRef) || event.type === "plan.saved" || event.type === "model.response") continue;
              const summary = await this.legacyTool(meta, event, call);
              const { bodyRef, ...header } = event;
              removed.add(bodyRef);
              mutations.push({ collection: TIMELINE_EVENTS, key, op: "put", value: { ...header, ...(summary && { summary }) } });
            }
            if (!events.next) afterSeq = meta.lastSeq;
          }
          const privateVersions = { ...meta.privateVersions };
          if (afterSeq >= meta.lastSeq) {
            // Pi saves the session under its digest and the pipeline saves the
            // resume record under the paired key. Other hashes include paid
            // replies and evidence still required by asynchronous consumers.
            for (const key of Object.keys(privateVersions)) {
              if (removed.size >= 400) break;
              if (!/^[a-f0-9]{64}$/u.test(key)) continue;
              const pair = digestStructured(["node", key]);
              if (!privateVersions[pair]) continue;
              removed.add(privateVersions[key]!);
              removed.add(privateVersions[pair]);
              delete privateVersions[key];
              delete privateVersions[pair];
            }
          }
          const done = afterSeq >= meta.lastSeq && !removed.size;
          const next: TimelineRunMeta = {
            ...meta, privateVersions, contentVersions: meta.contentVersions.filter(v => !removed.has(v)),
            ...(done ? { compactedAt: this.now() } : { compaction: { afterSeq, pendingDeletes: [...removed] } }),
          };
          mutations.push({ ...params, op: "put", value: next });
          await this.stateStore.commit({ preconditions: [{ ...params, expectedVersion: row.version }], mutations }, call);
          if (done) {
            completed.push(meta.runId);
            break;
          }
          await setImmediate();
          const current = await this.stateStore.read<TimelineRunMeta>(params, call);
          if (!current) break;
          row = current;
        }
      }
    } while (cursor);
    return completed;
  }

  /**
   * Purge expired runs: destroys per-run data encryption key, deletes all blobs
   * and event rows, and records `purgedAt` while retaining audit records.
   */
  async purgeExpired(call: Call): Promise<{ readonly purgedRunIds: readonly string[] }> {
    const currentMs = this.now();
    const purgedRunIds: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.stateStore.scan<TimelineRunMeta>(
        { collection: RUN_TIMELINE_META, ...(cursor ? { cursor } : {}), limit: 1000 },
        call,
      );
      cursor = page.next;
      for (const { value: meta, version } of page.items) {
        const expiresAt = meta.expiresAt ?? meta.expiresBy;
        if (meta.purgedAt !== undefined || expiresAt === undefined || currentMs < expiresAt) continue;
        await this.onDestroyRunScope?.(this.blobScopeForRun(meta.workspaceUid, meta.runId));
        for (const scope of meta.contentScopes ?? []) await this.onDestroyRunScope?.(scope);
        for (const blobVersion of [...meta.contentVersions, ...Object.values(meta.privateVersions ?? {}), ...(meta.compaction?.pendingDeletes ?? [])]) {
          await this.blobStore.delete(blobVersion, call);
        }
        try {
          // Drafts and the input journal share the detail cutoff with the transcript.
          const condition = { collection: RUN_TIMELINE_META, key: meta.runId, expectedVersion: version };
          for (const collection of this.detailCollections) {
            for (;;) {
              const rows = await this.stateStore.scan({ collection, prefix: `${meta.runId}:`, limit: 1000 }, call);
              if (!rows.items.length) break;
              await this.stateStore.commit({
                preconditions: [condition],
                mutations: rows.items.map(({ key }) => ({ collection, key, op: "delete" })),
              }, call);
              if (!rows.next) break;
            }
          }
          await this.onPurgeRun?.(meta, condition, call);
          // Earlier batches are safe to delete again after a crash. Only the final batch marks completion.
          for (;;) {
            const events = await this.stateStore.scan<TimelineEventHeader>(
              { collection: TIMELINE_EVENTS, prefix: `${meta.runId}:`, limit: 1000 }, call,
            );
            await this.stateStore.commit({
              preconditions: [condition],
              mutations: [
                ...events.items.map((ev) => ({ collection: TIMELINE_EVENTS, op: "delete" as const, key: ev.key })),
                ...(events.next ? [] : [{
                  collection: RUN_TIMELINE_META, op: "put" as const, key: meta.runId,
                  value: { ...meta, compaction: undefined, contentVersions: [], privateVersions: {}, purgedAt: currentMs },
                }]),
              ],
            }, call);
            if (!events.next) break;
          }
          purgedRunIds.push(meta.runId);
        } catch (error) {
          if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        }
      }
    } while (cursor);
    return { purgedRunIds };
  }

  async listAuditEvents(runId: string, call: Call): Promise<readonly TimelineAccessAuditRecord[]> {
    const scanned = await this.stateStore.scan<TimelineAccessAuditRecord>(
      { collection: TIMELINE_AUDIT, prefix: `${runId}:`, limit: 1000 },
      call,
    );
    return scanned.items.map((r) => r.value);
  }

  private async recordAudit(
    runId: string,
    workspaceUid: string,
    actor: string,
    action: TimelineAccessAuditRecord["action"],
    targetRef: string | undefined,
    allowed: boolean,
    reasonCode: string,
    call: Call,
  ): Promise<void> {
    const auditId = `aud-${randomUUID()}`;
    const record: TimelineAccessAuditRecord = {
      auditId,
      runId,
      workspaceUid,
      actor,
      action,
      ...(targetRef ? { targetRef } : {}),
      allowed,
      reasonCode,
      at: this.now(),
    };
    await this.stateStore.commit(
      {
        preconditions: [],
        mutations: [{ collection: TIMELINE_AUDIT, op: "put", key: `${runId}:${this.now()}:${auditId}`, value: record }],
      },
      call,
    );
  }
}
