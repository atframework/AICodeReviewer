import { createHash, randomUUID } from "node:crypto";

import {
  createSdkError,
  ErrorCode,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { TimelineEventHeader } from "@aicr/plugin-sdk/contracts/live";
import type { BlobStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";

const RUN_TIMELINE_META = "timeline_run_meta";
const TIMELINE_EVENTS = "timeline_events";
const TIMELINE_AUDIT = "timeline_access_audit";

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
  readonly purgedAt?: number;
  readonly producerSeqs: Readonly<Record<string, number>>;
  readonly contentVersions: readonly string[];
}

export interface TimelineAccessAuditRecord {
  readonly auditId: string;
  readonly runId: string;
  readonly workspaceUid: string;
  readonly actor: string;
  readonly action: "list_timeline" | "read_content" | "stream_subscribe" | "export";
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
  private readonly onSetRunScopeExpiry?: (scope: string, expiresAt: number) => void;
  private readonly onDestroyRunScope?: (scope: string) => void;

  constructor(options: {
    readonly stateStore: StateStore;
    readonly blobStore: BlobStore;
    readonly now?: () => number;
    readonly onSetRunScopeExpiry?: (scope: string, expiresAt: number) => void;
    readonly onDestroyRunScope?: (scope: string) => void;
  }) {
    this.stateStore = options.stateStore;
    this.blobStore = options.blobStore;
    this.now = options.now ?? Date.now;
    if (options.onSetRunScopeExpiry) {
      this.onSetRunScopeExpiry = options.onSetRunScopeExpiry;
    }
    if (options.onDestroyRunScope) {
      this.onDestroyRunScope = options.onDestroyRunScope;
    }
  }

  private blobScopeForRun(workspaceUid: string, runId: string): string {
    return `timeline:${workspaceUid}:${runId}`;
  }

  async initRun(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly retentionDays?: number;
  }, call: Call): Promise<TimelineRunMeta> {
    const existing = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (existing) return existing.value;
    const meta: TimelineRunMeta = {
      runId: input.runId,
      workspaceUid: input.workspaceUid,
      retentionDays: input.retentionDays ?? 7,
      lastSeq: 0,
      producerSeqs: {},
      contentVersions: [],
    };
    await this.stateStore.commit(
      {
        preconditions: [{ collection: RUN_TIMELINE_META, key: input.runId, expectedVersion: null }],
        mutations: [{ collection: RUN_TIMELINE_META, op: "put", key: input.runId, value: meta }],
      },
      call,
    );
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
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly parentId?: string;
    readonly type: string;
    readonly content?: string;
    readonly mediaType?: string;
  }, call: Call): Promise<TimelineEventHeader> {
    let currentRow = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!currentRow) {
      await this.initRun({ runId: input.runId, workspaceUid: input.workspaceUid }, call);
      currentRow = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    }
    const latestMeta = currentRow!.value;

    // Producer deduplication
    const lastProducerSeq = latestMeta.producerSeqs[input.producerId] ?? 0;
    if (input.localSeq <= lastProducerSeq) {
      // Return previously recorded event header for idempotency
      const existingEvents = await this.stateStore.scan<TimelineEventHeader>(
        { collection: TIMELINE_EVENTS, prefix: `${input.runId}:`, limit: 1000 },
        call,
      );
      const dup = existingEvents.items.find((e) => e.value.eventId === `${input.producerId}:${input.localSeq}`);
      if (dup) return dup.value;
    }

    let bodyRef: string | undefined;
    let digest: string | undefined;
    let redactions: readonly string[] | undefined;
    const contentVersions = [...latestMeta.contentVersions];

    if (input.content !== undefined) {
      const scrubbed = redactSecrets(input.content);
      const buf = Buffer.from(scrubbed.redacted, "utf8");
      digest = createHash("sha256").update(buf).digest("hex");
      const upload = await this.blobStore.begin(
        {
          scope: this.blobScopeForRun(latestMeta.workspaceUid, input.runId),
          mediaType: input.mediaType ?? "text/plain; charset=utf-8",
          ...(latestMeta.expiresAt !== undefined ? { expiresAt: latestMeta.expiresAt } : {}),
        },
        call,
      );
      const part = await this.blobStore.part({ uploadId: upload.uploadId, index: 1, digest, body: buf }, call);
      const completed = await this.blobStore.complete({ uploadId: upload.uploadId, parts: [part.partRef] }, call);
      bodyRef = completed.version;
      contentVersions.push(completed.version);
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
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      type: input.type,
      at: this.now(),
      ...(bodyRef ? { bodyRef } : {}),
      ...(digest ? { digest } : {}),
      ...(redactions ? { redactions } : {}),
    };

    const eventKey = `${input.runId}:${String(nextSeq).padStart(10, "0")}`;
    const updatedMeta: TimelineRunMeta = {
      ...latestMeta,
      lastSeq: nextSeq,
      producerSeqs: { ...latestMeta.producerSeqs, [input.producerId]: input.localSeq },
      contentVersions,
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
  async markAnalysisFinished(runId: string, call: Call): Promise<TimelineRunMeta> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: runId }, call);
    if (!row) {
      throw createSdkError(ErrorCode.NotFound, "errors.timeline_run_not_found", { args: { runId } });
    }
    if (row.value.analysisFinishedAt !== undefined) {
      return row.value;
    }
    const finishedAt = this.now();
    const expiresAt = finishedAt + row.value.retentionDays * 86_400_000;
    this.onSetRunScopeExpiry?.(this.blobScopeForRun(row.value.workspaceUid, runId), expiresAt);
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
  }, call: Call): Promise<{ readonly events: readonly TimelineEventHeader[]; readonly expiresAt?: number }> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!row || row.value.workspaceUid !== input.workspaceUid) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, false, "not_found_or_cross_workspace", call);
      throw createSdkError(ErrorCode.NotFound, "errors.timeline_not_found", { args: { runId: input.runId } });
    }
    if (row.value.purgedAt !== undefined || (row.value.expiresAt !== undefined && this.now() >= row.value.expiresAt)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, false, "expired_410", call);
      throw createSdkError(ErrorCode.Expired, "errors.timeline_expired", { args: { runId: input.runId } });
    }

    const scanned = await this.stateStore.scan<TimelineEventHeader>(
      { collection: TIMELINE_EVENTS, prefix: `${input.runId}:`, limit: input.limit ?? 500 },
      call,
    );
    const afterSeq = input.afterSeq ?? 0;
    const events = scanned.items.map((r) => r.value).filter((e) => e.seq > afterSeq);
    await this.recordAudit(input.runId, input.workspaceUid, input.actor, "list_timeline", undefined, true, "ok", call);
    return { events, ...(row.value.expiresAt !== undefined ? { expiresAt: row.value.expiresAt } : {}) };
  }

  async readContent(input: {
    readonly runId: string;
    readonly workspaceUid: WorkspaceUid;
    readonly actor: string;
    readonly bodyRef: string;
  }, call: Call): Promise<string> {
    const row = await this.stateStore.read<TimelineRunMeta>({ collection: RUN_TIMELINE_META, key: input.runId }, call);
    if (!row || row.value.workspaceUid !== input.workspaceUid || !row.value.contentVersions.includes(input.bodyRef)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "not_found_or_unauthorized", call);
      throw createSdkError(ErrorCode.NotFound, "errors.content_not_found");
    }
    if (row.value.purgedAt !== undefined || (row.value.expiresAt !== undefined && this.now() >= row.value.expiresAt)) {
      await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, false, "expired_410", call);
      throw createSdkError(ErrorCode.Expired, "errors.content_expired");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobStore.read({ version: input.bodyRef }, call)) {
      chunks.push(Buffer.from(chunk));
    }
    await this.recordAudit(input.runId, input.workspaceUid, input.actor, "read_content", input.bodyRef, true, "ok", call);
    return Buffer.concat(chunks).toString("utf8");
  }

  /**
   * Purge expired runs: destroys per-run data encryption key, deletes all blobs
   * and event rows, and records `purgedAt` while retaining audit records.
   */
  async purgeExpired(call: Call): Promise<{ readonly purgedRunIds: readonly string[] }> {
    const currentMs = this.now();
    const metas = await this.stateStore.scan<TimelineRunMeta>({ collection: RUN_TIMELINE_META, limit: 1000 }, call);
    const purgedRunIds: string[] = [];

    for (const row of metas.items) {
      const meta = row.value;
      if (meta.purgedAt !== undefined) continue;
      if (meta.expiresAt === undefined || currentMs < meta.expiresAt) continue;

      this.onDestroyRunScope?.(this.blobScopeForRun(meta.workspaceUid, meta.runId));
      for (const ver of meta.contentVersions) {
        await this.blobStore.delete(ver, call);
      }

      const events = await this.stateStore.scan<TimelineEventHeader>(
        { collection: TIMELINE_EVENTS, prefix: `${meta.runId}:`, limit: 1000 },
        call,
      );
      await this.stateStore.commit(
        {
          preconditions: [{ collection: RUN_TIMELINE_META, key: meta.runId, expectedVersion: row.version }],
          mutations: [
            ...events.items.map((ev) => ({ collection: TIMELINE_EVENTS, op: "delete" as const, key: ev.key })),
            {
              collection: RUN_TIMELINE_META,
              op: "put" as const,
              key: meta.runId,
              value: { ...meta, contentVersions: [], purgedAt: currentMs },
            },
          ],
        },
        call,
      );
      purgedRunIds.push(meta.runId);
    }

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
