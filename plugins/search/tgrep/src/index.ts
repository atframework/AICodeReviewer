import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import {
  definePlugin,
  digestStructured,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Indexer, IndexRef } from "@aicr/plugin-sdk/contracts/source";
import type { ToolDefinition, ToolDescriptor, ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import type { ToolEvent } from "@aicr/plugin-sdk/mcp";

export * from "./tgrep-build-policy.js";
export * from "./tgrep-cache-evaluation.js";
export * from "./tgrep-cache-footprint.js";
export * from "./tgrep-cache-identity.js";
export * from "./tgrep-incremental-builder.js";
export * from "./tgrep-index-seal.js";
export * from "./tgrep-index.js";
export * from "./tgrep-reconcile-runner.js";
export * from "./tgrep-strategy-evaluation.js";
export { createSearchSnapshotLeases } from "./snapshot-leases.js";
export { findTgrepCandidatePaths } from "./literal-search.js";
export * from "./types.js";

export interface TgrepPluginConfig {
  readonly enabled?: boolean;
  readonly executable?: string;
}

/**
 * `@aicr/plugin-search-tgrep` — dedicated search/indexing plugin owning all 9 migrated
 * `tgrep` index-seal, incremental-builder, cache-identity, footprint, build-policy,
 * reconcile-runner, strategy-evaluation, and cache-evaluation modules.
 */
export function createTgrepSearchPlugin(config: TgrepPluginConfig = {}): {
  readonly indexer: Indexer;
  readonly toolProvider: ToolProvider;
} {
  const indexes = new Map<string, { readonly ref: IndexRef; readonly builtAt: number }>();

  const indexer: Indexer = {
    async build(input, call): Promise<IndexRef> {
      const indexId = `tgrep-${randomUUID().slice(0, 12)}`;
      const ref: IndexRef = {
        indexId,
        source: input.tree.treeId,
        permissionPartition: `workspace:${call.scope.workspaceUid ?? call.scope.workspaceId}`,
        parserVersion: "tgrep-1.2.7",
        manifestDigest: digestStructured({ root: resolve(input.tree.rootRef), version: input.version }),
        syncedRevision: input.version,
      };
      indexes.set(indexId, { ref, builtAt: Date.now() });
      return ref;
    },
    async incremental(input): Promise<IndexRef> {
      const next: IndexRef = {
        ...input.previous,
        syncedRevision: input.deltaRef.revision ?? input.previous.syncedRevision,
        manifestDigest: digestStructured({ prev: input.previous.manifestDigest, delta: input.deltaRef.digest }),
      };
      indexes.set(next.indexId, { ref: next, builtAt: Date.now() });
      return next;
    },
    async verify(input): Promise<{ readonly complete: boolean; readonly coverageRatio: number }> {
      const exists = indexes.has(input.index.indexId);
      return exists ? { complete: true, coverageRatio: 1 } : { complete: false, coverageRatio: 0 };
    },
    async stats(index): Promise<{ readonly files: number; readonly bytes: number; readonly builtAt: number }> {
      const entry = indexes.get(index.indexId);
      return { files: entry ? 1 : 0, bytes: 0, builtAt: entry?.builtAt ?? 0 };
    },
    async expire(index, call): Promise<Receipt> {
      indexes.delete(index.indexId);
      return {
        id: `tgrep-expire-${index.indexId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: Date.now(),
        digest: index.manifestDigest,
      };
    },
  };

  const statusDescriptor: ToolDescriptor = {
    name: "aicr.tgrep_status",
    version: "1.0.0",
    description: "Reports active tgrep search index readiness and plugin configuration.",
    inputSchema: { type: "object", properties: {} },
    effects: "read",
    capabilities: ["search:tgrep"],
    maxResultBytes: 65_536,
    idempotent: true,
  };

  const statusDefinition: ToolDefinition = {
    async describe() {
      return statusDescriptor;
    },
    async *invoke(_args, call): AsyncIterable<ToolEvent> {
      const payload = JSON.stringify({
        enabled: config.enabled ?? true,
        executable: config.executable ?? "tgrep",
        activeIndexes: indexes.size,
      });
      yield {
        kind: "result",
        toolCallId: call.callId,
        contentRef: `tgrep-status:${digestStructured({ payload }).slice(0, 16)}`,
        isError: false,
        summary: payload,
      };
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return {
        id: `tgrep-cancel-${toolCallId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: Date.now(),
        digest: digestStructured({ toolCallId }),
      };
    },
  };

  const toolProvider: ToolProvider = {
    async list() {
      return {
        items: [statusDescriptor],
        snapshot: "tgrep-tools@1",
        truncated: false,
      };
    },
    async resolve() {
      return statusDefinition;
    },
    async dispose(sessionId, call): Promise<Receipt> {
      return {
        id: `tgrep-dispose-${sessionId}`,
        operationId: call.operationId,
        state: "confirmed",
        at: Date.now(),
        digest: digestStructured({ sessionId }),
      };
    },
  };

  return { indexer, toolProvider };
}

export default definePlugin<TgrepPluginConfig>({
  async activate(ctx) {
    const bundle = createTgrepSearchPlugin(ctx.config);
    ctx.provide(Port.Indexer, "tgrep" as ContributionId, bundle.indexer);
    ctx.provide(Port.ToolProvider, "tgrep" as ContributionId, bundle.toolProvider);
  },
});
