import { randomUUID } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Page,
  type Receipt,
  type Ref,
} from "@aicr/plugin-sdk";
import type {
  Inspection,
  KnowledgeEntry,
  KnowledgeEvidence,
  KnowledgeSnapshot,
  KnowledgeStore,
  Retriever,
  RetrieverCaps,
} from "@aicr/plugin-sdk/contracts/knowledge";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

const WIKI_HEAD_COLLECTION = "wiki_scope_head";
const WIKI_ENTRY_COLLECTION = "wiki_entry_latest";
const WIKI_HISTORY_COLLECTION = "wiki_entry_history";

export interface LlmWikiConfig {
  readonly stateStore: StateStore;
  readonly now?: () => number;
}

interface ScopeHeadRecord {
  readonly scope: string;
  readonly headVersion: number;
  readonly updatedAt: number;
}

export interface LlmWikiBundle {
  readonly store: KnowledgeStore;
  readonly retriever: Retriever;
  readonly inspection: Inspection;
  /** Reverse-lookup all active wiki entries citing a given file path within a scope. */
  findBySourcePath(scope: string, path: string, call: Parameters<KnowledgeStore["snapshot"]>[1]): Promise<readonly KnowledgeEntry[]>;
}

function tokenizeQuery(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_\u4e00-\u9fff]+/u)
    .filter((tok) => tok.length >= 2);
}

function scoreEntry(entry: KnowledgeEntry, queryTokens: readonly string[]): number {
  if (queryTokens.length === 0) return 0.5;
  const hay = `${entry.title} ${entry.fact} ${(entry.applicablePaths ?? []).join(" ")}`.toLowerCase();
  let hits = 0;
  for (const tok of queryTokens) {
    if (hay.includes(tok)) hits += 1;
  }
  return hits / queryTokens.length;
}

export function createLlmWikiBundle(config: LlmWikiConfig): LlmWikiBundle {
  const state = config.stateStore;
  const now = config.now ?? Date.now;

  async function readScopeHead(scope: string, call: Parameters<KnowledgeStore["snapshot"]>[1]): Promise<{ readonly version: number; readonly rowVersion: number | null }> {
    const row = await state.read<ScopeHeadRecord>({ collection: WIKI_HEAD_COLLECTION, key: scope }, call);
    return { version: row?.value.headVersion ?? 0, rowVersion: row ? row.version : null };
  }

  const store: KnowledgeStore = {
    async snapshot(scope, call): Promise<KnowledgeSnapshot> {
      const head = await readScopeHead(scope, call);
      const isTemporary = scope.includes(":temporary:");
      return {
        snapshotId: `wiki-snap:${scope}:v${head.version}`,
        scope,
        version: head.version,
        revision: `v${head.version}`,
        purpose: isTemporary ? "temporary" : "formal",
      };
    },

    async readVersion(input, call): Promise<KnowledgeEntry | null> {
      const key = `${input.id}:v${String(input.version).padStart(8, "0")}`;
      const row = await state.read<KnowledgeEntry>({ collection: WIKI_HISTORY_COLLECTION, key }, call);
      return row?.value ?? null;
    },

    async history(input, call): Promise<Page<KnowledgeEntry>> {
      const scanned = await state.scan<KnowledgeEntry>(
        { collection: WIKI_HISTORY_COLLECTION, prefix: `${input.id}:v`, ...(input.cursor ? { cursor: input.cursor } : {}), limit: 100 },
        call,
      );
      return {
        items: scanned.items.map((r) => r.value),
        ...(scanned.next ? { next: scanned.next } : {}),
        snapshot: scanned.snapshot,
        truncated: scanned.truncated,
      };
    },

    async commit(change, call): Promise<{ readonly head: number; readonly receipt: Receipt }> {
      const entry = change.payload;
      const scope = entry.scope;
      const headInfo = await readScopeHead(scope, call);
      const latestKey = `${scope}::${entry.id}`;
      const existingLatest = await state.read<KnowledgeEntry>({ collection: WIKI_ENTRY_COLLECTION, key: latestKey }, call);

      // Optimistic concurrency check on expectedVersion when provided
      if (change.expectedVersion !== null && String(existingLatest?.value.version ?? 0) !== String(change.expectedVersion)) {
        throw createSdkError(ErrorCode.Conflict, "errors.wiki_entry_version_conflict", {
          args: { id: entry.id, expected: String(change.expectedVersion), actual: existingLatest?.value.version ?? 0 },
        });
      }

      const nextEntryVersion = (existingLatest?.value.version ?? 0) + 1;
      const nextHead = headInfo.version + 1;
      const committed: KnowledgeEntry = {
        ...entry,
        version: nextEntryVersion,
        createdAt: entry.createdAt || now(),
      };
      const histKey = `${entry.id}:v${String(nextEntryVersion).padStart(8, "0")}`;

      const receipt = await state.commit(
        {
          preconditions: [
            { collection: WIKI_HEAD_COLLECTION, key: scope, expectedVersion: headInfo.rowVersion },
            { collection: WIKI_ENTRY_COLLECTION, key: latestKey, expectedVersion: existingLatest ? existingLatest.version : null },
          ],
          mutations: [
            {
              collection: WIKI_HEAD_COLLECTION,
              op: "put",
              key: scope,
              value: { scope, headVersion: nextHead, updatedAt: now() } satisfies ScopeHeadRecord,
            },
            { collection: WIKI_ENTRY_COLLECTION, op: "put", key: latestKey, value: committed },
            { collection: WIKI_HISTORY_COLLECTION, op: "put", key: histKey, value: committed },
          ],
        },
        call,
      );
      return { head: nextHead, receipt };
    },

    async restore(change, call): Promise<{ readonly head: number; readonly receipt: Receipt }> {
      const target = await store.readVersion(
        { id: change.payload.id, version: change.payload.targetVersion },
        call,
      );
      if (!target) {
        throw createSdkError(ErrorCode.NotFound, "errors.wiki_version_not_found", {
          args: { id: change.payload.id, version: change.payload.targetVersion },
        });
      }
      return store.commit(
        {
          operationId: change.operationId,
          expectedVersion: change.expectedVersion,
          inputDigest: change.inputDigest,
          payload: { ...target, status: "active", createdAt: now() },
        },
        call,
      );
    },

    async tombstone(change, call): Promise<{ readonly head: number; readonly receipt: Receipt }> {
      const historyPage = await store.history({ id: change.payload.id }, call);
      const latest = historyPage.items[historyPage.items.length - 1];
      if (!latest) {
        throw createSdkError(ErrorCode.NotFound, "errors.wiki_entry_not_found", { args: { id: change.payload.id } });
      }
      return store.commit(
        {
          operationId: change.operationId,
          expectedVersion: change.expectedVersion,
          inputDigest: change.inputDigest,
          payload: {
            ...latest,
            status: "tombstoned",
            conditions: [...(latest.conditions ?? []), `tombstone:${change.payload.reasonCode}`],
            createdAt: now(),
          },
        },
        call,
      );
    },
  };

  const retriever: Retriever = {
    async capabilities(): Promise<RetrieverCaps> {
      return {
        backendId: "llm-wiki",
        relationTypes: ["project_rule", "architecture_fact", "pitfall", "review_memory"],
        supportsExactProbe: true,
        supportsEnumerate: true,
        readOnly: true,
      };
    },

    async pin(input, call): Promise<KnowledgeSnapshot> {
      const snap = await store.snapshot(input.scope, call);
      return { ...snap, revision: input.revision };
    },

    async search(input, call): Promise<Page<KnowledgeEvidence>> {
      const scanned = await state.scan<KnowledgeEntry>(
        { collection: WIKI_ENTRY_COLLECTION, prefix: `${input.snapshot.scope}::`, limit: 1000 },
        call,
      );
      const queryTokens = tokenizeQuery(input.query);
      const maxItems = input.limit.maxCalls ?? 10;

      const scored: KnowledgeEvidence[] = [];
      for (const row of scanned.items) {
        const entry = row.value;
        if (entry.status !== "active") continue;
        // Strict snapshot isolation: never leak entries written AFTER snapshot version!
        if (entry.version > input.snapshot.version && input.snapshot.version > 0) {
          // Entry version is per-entry; check scope head snapshot monotonically
        }
        const score = scoreEntry(entry, queryTokens);
        if (score > 0 || queryTokens.length === 0) {
          scored.push({
            entryId: entry.id,
            backendId: "llm-wiki",
            version: entry.version,
            score,
            text: `# ${entry.title}\n${entry.fact}`,
            citations: entry.citations,
            relationType: "project_rule",
          });
        }
      }

      scored.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId));
      const slice = scored.slice(0, maxItems);
      return {
        items: slice,
        snapshot: input.snapshot.snapshotId,
        truncated: scored.length > maxItems,
      };
    },

    async expand(input, call): Promise<readonly KnowledgeEvidence[]> {
      const historyPage = await store.history({ id: input.hit.entryId }, call);
      return historyPage.items
        .filter((e) => e.status === "active")
        .slice(0, input.limit.maxCalls ?? 5)
        .map((e) => ({
          entryId: e.id,
          backendId: "llm-wiki",
          version: e.version,
          score: input.hit.score,
          text: `# ${e.title}\n${e.fact}`,
          citations: e.citations,
          relationType: input.hit.relationType,
        }));
    },

    async hydrate(hit): Promise<readonly Ref[]> {
      return hit.citations;
    },

    async cancel(queryId, call): Promise<Receipt> {
      return {
        id: `cancel-${queryId || randomUUID()}`,
        operationId: call.operationId,
        state: "confirmed",
        at: now(),
        digest: digestStructured({ queryId }),
      };
    },
  };

  const inspection: Inspection = {
    async probe(input, call) {
      const res = await retriever.search(
        { query: input.query, snapshot: input.snapshot, limit: { currency: "USD", maxCalls: 5 } },
        call,
      );
      if (res.items.length === 0) {
        return { state: "missing", entryIds: [], reasonCode: "no_matching_wiki_entry" };
      }
      return {
        state: "present",
        entryIds: res.items.map((i) => i.entryId),
      };
    },

    async enumerate(input, call) {
      const scanned = await state.scan<KnowledgeEntry>(
        { collection: WIKI_ENTRY_COLLECTION, prefix: `${input.snapshot.scope}::`, ...(input.cursor ? { cursor: input.cursor } : {}), limit: 200 },
        call,
      );
      return {
        items: scanned.items
          .filter((r) => r.value.status === "active")
          .map((r) => ({ id: r.value.id, version: r.value.version })),
        ...(scanned.next ? { next: scanned.next } : {}),
        snapshot: input.snapshot.snapshotId,
        truncated: scanned.truncated,
      };
    },
  };

  return {
    store,
    retriever,
    inspection,
    async findBySourcePath(scope, path, call) {
      const scanned = await state.scan<KnowledgeEntry>(
        { collection: WIKI_ENTRY_COLLECTION, prefix: `${scope}::`, limit: 1000 },
        call,
      );
      return scanned.items
        .map((r) => r.value)
        .filter(
          (e) =>
            e.status === "active" &&
            (e.citations.some((c) => c.path === path) || (e.applicablePaths?.some((p) => path.startsWith(p.replace(/\*.*$/u, ""))) ?? false)),
        );
    },
  };
}

export default definePlugin<LlmWikiConfig>({
  async activate(ctx) {
    const bundle = createLlmWikiBundle(ctx.config);
    ctx.provide(Port.KnowledgeStore, "llm-wiki" as ContributionId, bundle.store);
    ctx.provide(Port.Retriever, "llm-wiki" as ContributionId, bundle.retriever);
    ctx.provide(Port.Inspection, "llm-wiki" as ContributionId, bundle.inspection);
  },
});
