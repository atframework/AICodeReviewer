import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { readTemporaryScope, TEMP_SCOPE_COLLECTION } from "@aicr/knowledge";
import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type Call,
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
import type { StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";

export { createLlmWikiJudge, createWikiDecisionSet } from "./maintenance-judge.js";
export { ANCHORED_EXTRACTOR_VERSION, AUDIT_COVERAGE_VERSION, AUDIT_EXTRACTOR_VERSION, AUDIT_MAX_SOURCE_BYTES, checkAuditCoverage, extractWikiAuditObligations } from "./audit-extractor.js";

const LLM_WIKI_TEMPLATE_NAMES = ["maintenance", "audit-extraction", "audit-coverage"] as const;

export function listLlmWikiTemplates(): readonly {
  readonly owner: string;
  readonly name: string;
  readonly locales: readonly string[];
  readonly parityOk: boolean;
  readonly previews: Readonly<Record<string, string>>;
}[] {
  return LLM_WIKI_TEMPLATE_NAMES.map((name) => {
    const locales: string[] = [];
    const previews: Record<string, string> = {};
    const zhUrl = new URL(`../templates/${name}.zh-CN.system.md`, import.meta.url);
    const enUrl = new URL(`../templates/${name}.system.md`, import.meta.url);
    if (existsSync(zhUrl)) {
      const text = readFileSync(zhUrl, "utf8").trim();
      if (text) {
        locales.push("zh-CN");
        previews["zh-CN"] = text;
      }
    }
    if (existsSync(enUrl)) {
      const text = readFileSync(enUrl, "utf8").trim();
      if (text) {
        locales.push("en");
        previews["en"] = text;
      }
    }
    return {
      owner: "@aicr/plugin-knowledge-llm-wiki",
      name,
      locales,
      parityOk: locales.includes("zh-CN") && locales.includes("en"),
      previews,
    };
  });
}

const WIKI_HEAD_COLLECTION = "wiki_scope_head";
const WIKI_ENTRY_COLLECTION = "wiki_entry_latest";
const WIKI_HISTORY_COLLECTION = "wiki_entry_history";
const WIKI_OPERATIONS = "wiki_operations";

export interface LlmWikiConfig {
  readonly stateStore: StateStore;
  readonly now?: () => number;
}

interface ScopeHeadRecord {
  readonly scope: string;
  readonly headVersion: number;
  readonly updatedAt: number;
}

interface WikiVersion {
  readonly entry: KnowledgeEntry;
  readonly scopeVersion: number;
}

function assertScope(scope: string, call: Call): void {
  const workspace = encodeURIComponent(call.scope.workspaceUid ?? call.scope.workspaceId);
  if (!scope.startsWith(`${workspace}:formal:`) && !scope.startsWith(`${workspace}:temporary:`)) {
    throw createSdkError(ErrorCode.Denied, "errors.wiki_scope_denied");
  }
}

const entryKey = (scope: string, id: string) => `${scope}::${encodeURIComponent(id)}`;
const versionKey = (scope: string, id: string, version: number) => `${entryKey(scope, id)}:v${String(version).padStart(12, "0")}`;

export interface LlmWikiBundle {
  readonly store: KnowledgeStore;
  readonly retriever: Retriever;
  readonly inspection: Inspection;
  snapshotBeforeAddition(snapshot: KnowledgeSnapshot, entryId: string, call: Call): Promise<KnowledgeSnapshot | undefined>;
  purgeTemporaryScope(scope: string, call: Call): Promise<void>;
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

  async function authorizeScope(scope: string, call: Call) {
    assertScope(scope, call);
    if (!scope.includes(":temporary:")) return undefined;
    const [, run] = scope.split(":run:", 2);
    if (run && run !== encodeURIComponent(call.scope.rootRunId ?? call.scope.runId ?? "")) {
      throw createSdkError(ErrorCode.Denied, "errors.wiki_scope_denied");
    }
    const row = await readTemporaryScope(state, scope, call);
    if (row?.value.status !== "active" || now() >= row.value.expiresAt) {
      throw createSdkError(ErrorCode.Expired, "errors.knowledge_temporary_scope_unavailable");
    }
    return row;
  }

  async function readScopeHead(scope: string, call: Parameters<KnowledgeStore["snapshot"]>[1]): Promise<{ readonly version: number; readonly rowVersion: number | null }> {
    await authorizeScope(scope, call);
    const row = await state.read<ScopeHeadRecord>({ collection: WIKI_HEAD_COLLECTION, key: scope }, call);
    return { version: row?.value.headVersion ?? 0, rowVersion: row ? row.version : null };
  }

  async function* scanEntries<T>(collection: string, scope: string, call: Call) {
    await authorizeScope(scope, call);
    let cursor: string | undefined;
    do {
      const page: Page<StateRow<T>> = await state.scan<T>({
        collection, prefix: `${scope}::`, limit: 500, ...(cursor ? { cursor } : {}),
      }, call);
      for (const { value } of page.items) yield value;
      cursor = page.next;
    } while (cursor);
  }

  async function entriesAt(snapshot: KnowledgeSnapshot, call: Call, onlyEntryId?: string): Promise<readonly KnowledgeEntry[]> {
    await authorizeScope(snapshot.scope, call);
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 0 ||
        snapshot.snapshotId !== `wiki-snap:${snapshot.scope}:v${snapshot.version}`) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_snapshot_invalid");
    }
    const exact = onlyEntryId ? await state.read<WikiVersion>({
      collection: WIKI_ENTRY_COLLECTION, key: entryKey(snapshot.scope, onlyEntryId),
    }, call) : undefined;
    const versions = onlyEntryId ? (exact ? [exact.value] : []) : scanEntries<WikiVersion>(WIKI_ENTRY_COLLECTION, snapshot.scope, call);
    const entries = new Map<string, KnowledgeEntry>();
    for await (const version of versions) {
      if (version.scopeVersion <= snapshot.version) {
        entries.set(version.entry.id, version.entry);
        continue;
      }
      const key = `${entryKey(snapshot.scope, version.entry.id)}:v`;
      let cursor: string | undefined;
      do {
        const page = await state.scan<WikiVersion>({
          collection: WIKI_HISTORY_COLLECTION, prefix: key, limit: 500, ...(cursor ? { cursor } : {}),
        }, call);
        for (const { value } of page.items) {
          if (value.scopeVersion <= snapshot.version) entries.set(value.entry.id, value.entry);
        }
        cursor = page.next;
      } while (cursor);
    }
    await authorizeScope(snapshot.scope, call);
    return [...entries.values()].filter((entry) => entry.status === "active");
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

    async readLatest(input, call): Promise<KnowledgeEntry | null> {
      await authorizeScope(input.scope, call);
      const row = await state.read<WikiVersion>({ collection: WIKI_ENTRY_COLLECTION, key: entryKey(input.scope, input.id) }, call);
      await authorizeScope(input.scope, call);
      return row?.value.entry ?? null;
    },

    async readVersion(input, call): Promise<KnowledgeEntry | null> {
      await authorizeScope(input.scope, call);
      const row = await state.read<WikiVersion>({
        collection: WIKI_HISTORY_COLLECTION, key: versionKey(input.scope, input.id, input.version),
      }, call);
      await authorizeScope(input.scope, call);
      return row?.value.entry ?? null;
    },

    async history(input, call): Promise<Page<KnowledgeEntry>> {
      await authorizeScope(input.scope, call);
      const scanned = await state.scan<WikiVersion>(
        { collection: WIKI_HISTORY_COLLECTION, prefix: `${entryKey(input.scope, input.id)}:v`, ...(input.cursor ? { cursor: input.cursor } : {}), limit: 100 },
        call,
      );
      await authorizeScope(input.scope, call);
      return {
        items: scanned.items.map((r) => r.value.entry),
        ...(scanned.next ? { next: scanned.next } : {}),
        snapshot: scanned.snapshot,
        truncated: scanned.truncated,
      };
    },

    async commit(change, call): Promise<{ readonly head: number; readonly receipt: Receipt }> {
      const entry = change.payload;
      const scope = entry.scope;
      const temporary = await authorizeScope(scope, call);
      const headInfo = await readScopeHead(scope, call);
      const latestKey = entryKey(scope, entry.id);
      const operationKey = digestStructured([scope, change.operationId]);
      const operation = await state.read<{ readonly inputDigest: string; readonly head: number; readonly receipt: Receipt }>({
        collection: WIKI_OPERATIONS, key: operationKey,
      }, call);
      if (operation) {
        if (operation.value.inputDigest !== change.inputDigest) throw createSdkError(ErrorCode.Conflict, "errors.wiki_operation_conflict");
        return { head: operation.value.head, receipt: operation.value.receipt };
      }
      const existingLatest = await state.read<WikiVersion>({ collection: WIKI_ENTRY_COLLECTION, key: latestKey }, call);

      // Optimistic concurrency check on expectedVersion when provided
      const priorVersion = existingLatest?.value.entry.version;
      if (change.expectedVersion === null ? priorVersion !== undefined : String(priorVersion) !== String(change.expectedVersion)) {
        throw createSdkError(ErrorCode.Conflict, "errors.wiki_entry_version_conflict", {
          args: { id: entry.id, expected: String(change.expectedVersion), actual: priorVersion ?? 0 },
        });
      }

      const nextEntryVersion = (priorVersion ?? 0) + 1;
      const nextHead = headInfo.version + 1;
      const committed: KnowledgeEntry = {
        ...entry,
        version: nextEntryVersion,
        createdAt: entry.createdAt || now(),
      };
      const histKey = versionKey(scope, entry.id, nextEntryVersion);
      const version: WikiVersion = { entry: committed, scopeVersion: nextHead };
      const receipt: Receipt = {
        id: operationKey, operationId: change.operationId, state: "confirmed", at: now(),
        digest: digestStructured({ scope, id: entry.id, nextEntryVersion, nextHead, inputDigest: change.inputDigest }),
      };
      await authorizeScope(scope, call);
      await state.commit(
        {
          preconditions: [
            { collection: WIKI_HEAD_COLLECTION, key: scope, expectedVersion: headInfo.rowVersion },
            { collection: WIKI_ENTRY_COLLECTION, key: latestKey, expectedVersion: existingLatest ? existingLatest.version : null },
            { collection: WIKI_OPERATIONS, key: operationKey, expectedVersion: null },
            ...(temporary ? [{ collection: TEMP_SCOPE_COLLECTION, key: scope, expectedVersion: temporary.version }] : []),
          ],
          mutations: [
            {
              collection: WIKI_HEAD_COLLECTION,
              op: "put",
              key: scope,
              value: { scope, headVersion: nextHead, updatedAt: now() } satisfies ScopeHeadRecord,
            },
            { collection: WIKI_ENTRY_COLLECTION, op: "put", key: latestKey, value: version },
            { collection: WIKI_HISTORY_COLLECTION, op: "put", key: histKey, value: version },
            { collection: WIKI_OPERATIONS, op: "put", key: operationKey, value: { inputDigest: change.inputDigest, head: nextHead, receipt } },
          ],
        },
        call,
      );
      return { head: nextHead, receipt };
    },

    async restore(change, call): Promise<{ readonly head: number; readonly receipt: Receipt }> {
      const target = await store.readVersion(
        { scope: change.payload.scope, id: change.payload.id, version: change.payload.targetVersion },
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
      const latest = await store.readLatest(change.payload, call);
      if (!latest) {
        throw createSdkError(ErrorCode.NotFound, "errors.wiki_entry_not_found", { args: { id: change.payload.id } });
      }
      return store.commit(
        {
          operationId: change.operationId,
          expectedVersion: change.expectedVersion ?? latest.version,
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
      const entries = await entriesAt(input.snapshot, call);
      const queryTokens = tokenizeQuery(input.query);
      const maxItems = input.limit.maxCalls ?? 10;

      const scored: KnowledgeEvidence[] = [];
      for (const entry of entries) {
        const score = scoreEntry(entry, queryTokens);
        if (score > 0 || queryTokens.length === 0) {
          scored.push({
            entryId: entry.id,
            scope: entry.scope,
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
      if (!input.hit.scope || input.hit.backendId !== "llm-wiki" || input.limit.maxCalls === 0) return [];
      const entry = await store.readVersion({ scope: input.hit.scope, id: input.hit.entryId, version: input.hit.version }, call);
      return entry?.status === "active" ? [{
        ...input.hit, text: `# ${entry.title}\n${entry.fact}`, citations: entry.citations,
      }] : [];
    },

    async hydrate(hit, call): Promise<readonly Ref[]> {
      if (!hit.scope || hit.backendId !== "llm-wiki") return [];
      const entry = await store.readVersion({ scope: hit.scope, id: hit.entryId, version: hit.version }, call);
      return entry?.status === "active" ? entry.citations : [];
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
      if (input.exactEntryId) {
        const [known] = await entriesAt(input.snapshot, call, input.exactEntryId);
        return known
          ? { state: "present", entryIds: [known.id] }
          : { state: "missing", entryIds: [], reasonCode: "wiki_exact_entry_missing" };
      }
      const res = await retriever.search(
        { query: input.query, snapshot: input.snapshot, limit: { currency: "USD", maxCalls: 5 } },
        call,
      );
      return {
        state: "unknown",
        entryIds: res.items.map((i) => i.entryId),
        reasonCode: "wiki_text_matches_require_verification",
      };
    },

    async enumerate(input, call) {
      const entries = await entriesAt(input.snapshot, call);
      const cursor = Number(input.cursor ?? 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw createSdkError(ErrorCode.InvalidContract, "errors.wiki_cursor_invalid");
      const page = entries.slice(cursor, cursor + 200);
      const next = cursor + page.length;
      return {
        items: page.map((entry) => ({ id: entry.id, version: entry.version })),
        ...(next < entries.length ? { next: String(next) } : {}),
        snapshot: input.snapshot.snapshotId,
        truncated: next < entries.length,
      };
    },
  };

  return {
    store,
    retriever,
    inspection,
    async snapshotBeforeAddition(snapshot, entryId, call) {
      const head = await readScopeHead(snapshot.scope, call);
      if (snapshot.purpose !== "formal" || head.version !== snapshot.version || snapshot.version < 1) return undefined;
      const latest = await state.read<WikiVersion>({ collection: WIKI_ENTRY_COLLECTION, key: entryKey(snapshot.scope, entryId) }, call);
      if (latest?.value.scopeVersion !== snapshot.version || latest.value.entry.version !== 1 ||
          latest.value.entry.status !== "active") return undefined;
      const version = snapshot.version - 1;
      return { ...snapshot, version, snapshotId: `wiki-snap:${snapshot.scope}:v${version}` };
    },
    async purgeTemporaryScope(scope, call) {
      assertScope(scope, call);
      if (!scope.includes(":temporary:")) throw createSdkError(ErrorCode.Denied, "errors.wiki_scope_denied");
      const sealed = await readTemporaryScope(state, scope, call);
      if (!sealed || sealed.value.status === "active") throw createSdkError(ErrorCode.Denied, "errors.wiki_scope_denied");
      for (const collection of [WIKI_ENTRY_COLLECTION, WIKI_HISTORY_COLLECTION]) {
        for (;;) {
          const page = await state.scan({ collection, prefix: `${scope}::`, limit: 100 }, call);
          if (!page.items.length) break;
          await state.commit({
            preconditions: [{ collection: TEMP_SCOPE_COLLECTION, key: scope, expectedVersion: sealed.version }],
            mutations: page.items.map(({ key }) => ({ collection, key, op: "delete" })),
          }, call);
        }
      }
    },
    async findBySourcePath(scope, path, call) {
      const entries = [];
      for await (const { entry } of scanEntries<WikiVersion>(WIKI_ENTRY_COLLECTION, scope, call)) {
        if (entry.status === "active" && (entry.citations.some((cite) => cite.path === path) ||
          entry.applicablePaths?.some((p) => path.startsWith(p.replace(/\*.*$/u, ""))))) entries.push(entry);
      }
      await authorizeScope(scope, call);
      return entries;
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
