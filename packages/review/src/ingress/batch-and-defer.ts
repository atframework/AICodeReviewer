import {
  digestStructured,
  type Call,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

const BATCH_COLLECTION = "commit_batch_buffer";
const DEFER_COLLECTION = "pr_defer_queue";

export interface CommitBatchEntry {
  readonly commitId: string;
  readonly parentId?: string;
  readonly committedAt: number;
}

export interface CommitBatchBuffer {
  readonly batchKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly branch: string;
  readonly commits: readonly CommitBatchEntry[];
  readonly flushAfterMs: number;
}

export interface DeferredPrTask {
  readonly deferKey: string;
  readonly workspaceUid: WorkspaceUid;
  readonly repositoryId: string;
  readonly targetId: string;
  readonly changeOpenSeq: number;
  readonly headRef: string;
  readonly dueAt: number;
  readonly status: "deferred" | "ready" | "superseded" | "cancelled";
}

/**
 * Persistent Auto-Commit Batcher & PR Deferral Coordinator (P06):
 * - Merges sequential or out-of-order commits on the same (workspace, repo, branch)
 *   into a single pinned range `[oldestParent..newestHead]`, deduplicating duplicate SHAs.
 * - Defers PR reviews during draft/check grace windows, superseding stale deferred heads
 *   when a force-push or new commit arrives, and isolating reopen cycles via `changeOpenSeq`.
 */
export class CommitBatcherAndPrDeferrer {
  private readonly store: StateStore;
  private readonly debounceMs: number;
  private readonly now: () => number;

  constructor(options: { readonly store: StateStore; readonly debounceMs?: number; readonly now?: () => number }) {
    this.store = options.store;
    this.debounceMs = options.debounceMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  async addCommit(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly branch: string;
    readonly commit: CommitBatchEntry;
  }, call: Call): Promise<CommitBatchBuffer> {
    const batchKey = `${input.workspaceUid}:${input.repositoryId}:${input.branch}`;
    const existing = await this.store.read<CommitBatchBuffer>({ collection: BATCH_COLLECTION, key: batchKey }, call);
    const prevCommits = existing?.value.commits ?? [];
    const deduped = prevCommits.some((c) => c.commitId === input.commit.commitId)
      ? prevCommits
      : [...prevCommits, input.commit].sort((a, b) => a.committedAt - b.committedAt || a.commitId.localeCompare(b.commitId));

    const updated: CommitBatchBuffer = {
      batchKey,
      workspaceUid: input.workspaceUid,
      repositoryId: input.repositoryId,
      branch: input.branch,
      commits: deduped,
      flushAfterMs: this.now() + this.debounceMs,
    };
    await this.store.commit(
      {
        preconditions: [{ collection: BATCH_COLLECTION, key: batchKey, expectedVersion: existing ? existing.version : null }],
        mutations: [{ collection: BATCH_COLLECTION, op: "put", key: batchKey, value: updated }],
      },
      call,
    );
    return updated;
  }

  async flushDueBatches(call: Call): Promise<readonly {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly branch: string;
    readonly baseRef?: string;
    readonly headRef: string;
    readonly commitCount: number;
    readonly batchDigest: string;
  }[]> {
    const currentMs = this.now();
    const scanned = await this.store.scan<CommitBatchBuffer>({ collection: BATCH_COLLECTION, limit: 500 }, call);
    const flushed: {
      readonly workspaceUid: WorkspaceUid;
      readonly repositoryId: string;
      readonly branch: string;
      readonly baseRef?: string;
      readonly headRef: string;
      readonly commitCount: number;
      readonly batchDigest: string;
    }[] = [];

    for (const row of scanned.items) {
      const buf = row.value;
      if (buf.commits.length === 0 || currentMs < buf.flushAfterMs) continue;
      const oldest = buf.commits[0]!;
      const newest = buf.commits[buf.commits.length - 1]!;
      await this.store.commit(
        {
          preconditions: [{ collection: BATCH_COLLECTION, key: row.key, expectedVersion: row.version }],
          mutations: [{ collection: BATCH_COLLECTION, op: "delete", key: row.key }],
        },
        call,
      );
      flushed.push({
        workspaceUid: buf.workspaceUid,
        repositoryId: buf.repositoryId,
        branch: buf.branch,
        ...(oldest.parentId ? { baseRef: oldest.parentId } : {}),
        headRef: newest.commitId,
        commitCount: buf.commits.length,
        batchDigest: digestStructured(buf.commits.map((c) => c.commitId)),
      });
    }
    return flushed;
  }

  async scheduleOrSupersedePrDeferral(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly repositoryId: string;
    readonly targetId: string;
    readonly changeOpenSeq: number;
    readonly headRef: string;
    readonly delayMs: number;
  }, call: Call): Promise<DeferredPrTask> {
    const deferKey = `${input.workspaceUid}:${input.repositoryId}:pr#${input.targetId}:open${input.changeOpenSeq}`;
    const existing = await this.store.read<DeferredPrTask>({ collection: DEFER_COLLECTION, key: deferKey }, call);
    const next: DeferredPrTask = {
      deferKey,
      workspaceUid: input.workspaceUid,
      repositoryId: input.repositoryId,
      targetId: input.targetId,
      changeOpenSeq: input.changeOpenSeq,
      headRef: input.headRef,
      dueAt: this.now() + input.delayMs,
      status: "deferred",
    };
    await this.store.commit(
      {
        preconditions: [{ collection: DEFER_COLLECTION, key: deferKey, expectedVersion: existing ? existing.version : null }],
        mutations: [{ collection: DEFER_COLLECTION, op: "put", key: deferKey, value: next }],
      },
      call,
    );
    return next;
  }

  async cancelPrDeferral(deferKey: string, call: Call): Promise<void> {
    const existing = await this.store.read<DeferredPrTask>({ collection: DEFER_COLLECTION, key: deferKey }, call);
    if (!existing) return;
    await this.store.commit(
      {
        preconditions: [{ collection: DEFER_COLLECTION, key: deferKey, expectedVersion: existing.version }],
        mutations: [{ collection: DEFER_COLLECTION, op: "put", key: deferKey, value: { ...existing.value, status: "cancelled" } satisfies DeferredPrTask }],
      },
      call,
    );
  }

  async claimDuePrDeferrals(call: Call): Promise<readonly DeferredPrTask[]> {
    const currentMs = this.now();
    const scanned = await this.store.scan<DeferredPrTask>({ collection: DEFER_COLLECTION, limit: 500 }, call);
    const ready: DeferredPrTask[] = [];
    for (const row of scanned.items) {
      if (row.value.status !== "deferred" || currentMs < row.value.dueAt) continue;
      const promoted: DeferredPrTask = { ...row.value, status: "ready" };
      await this.store.commit(
        {
          preconditions: [{ collection: DEFER_COLLECTION, key: row.key, expectedVersion: row.version }],
          mutations: [{ collection: DEFER_COLLECTION, op: "put", key: row.key, value: promoted }],
        },
        call,
      );
      ready.push(promoted);
    }
    return ready;
  }
}
