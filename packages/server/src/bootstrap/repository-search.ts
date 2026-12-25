import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { createSearchSnapshotLeases, findTgrepCandidatePaths,
  PINNED_TGREP_VERSION, TgrepIndexManager } from "@aicr/plugin-search-tgrep";
import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { CodeSearchToolOptions } from "@aicr/plugin-tools-search-and-mcp";

import type { configureRevisionSources } from "./revision-sources.js";

const execute = promisify(execFile);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const CLEANUP_AFTER_MS = 7 * 24 * HOUR_MS;

export function configureRepositorySearch(input: {
  readonly executable?: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateStore: StateStore;
  readonly vcs: ReturnType<typeof configureRevisionSources>;
  readonly isEnabled: (workspaceUid: string) => boolean;
  readonly isAuthorized: (workspaceUid: string) => boolean;
  readonly makeCall: () => Call;
  readonly now: () => number;
}) {
  const executable = input.executable && resolve(input.configDir, input.executable);
  const dataDir = join(input.dataDir, "search", "tgrep");
  const leases = createSearchSnapshotLeases(input.stateStore, input.makeCall, input.now);
  const manager = new TgrepIndexManager({
    config: { enabled: Boolean(executable), ...(executable ? { executable } : {}), dataDir, indexTtlMs: CLEANUP_AFTER_MS, cleanupAfterMs: CLEANUP_AFTER_MS,
      buildTimeoutMs: 2 * MINUTE_MS },
    snapshotLeases: leases,
    now: input.now,
    logger: ({ level, msg }) => console[level](msg),
  });
  let nextSweep = 0;
  let checkedVersion: Promise<boolean> | undefined;

  function verifyExecutable() {
    if (!executable) return Promise.resolve(false);
    checkedVersion ??= execute(executable, ["--version"], { windowsHide: true, timeout: 3_000, maxBuffer: 4096 })
      .then(({ stdout }) => stdout.trim() === PINNED_TGREP_VERSION, () => false)
      .then((valid) => {
        if (!valid) checkedVersion = undefined;
        return valid;
      });
    return checkedVersion;
  }

  return {
    pin(revisions: RevisionSet, call: Call): string | undefined {
      const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
      if (!executable || revisions.kind !== "git" || !input.isEnabled(workspace)) return undefined;
      return input.vcs.bindingDigest(revisions, call);
    },
    forReview(revisions: RevisionSet, binding: string): NonNullable<CodeSearchToolOptions["index"]> {
      function assertAccess(call: Call) {
        const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
        call.signal.throwIfAborted();
        if (!input.isAuthorized(workspace) || binding !== input.vcs.bindingDigest(revisions, call)) {
          throw createSdkError(ErrorCode.Denied, "errors.search_source_revoked");
        }
      }
      return {
        assertAccess,
        statMany: input.vcs.toolsFor(revisions).statMany,
        async findCandidates(request, call) {
          assertAccess(call);
          const workspaceId = call.scope.workspaceUid ?? call.scope.workspaceId;
          const sourceRoot = input.vcs.gitRoot(workspaceId, revisions.repositoryId);
          if (!executable || !sourceRoot || !input.isEnabled(workspaceId) || !await verifyExecutable()) return [];
          const instanceRoot = join(dataDir, binding);
          const handle = await manager.prepare({ workspaceId, sourceRoot, revision: revisions.headRevision, signal: call.signal,
            layout: { instanceRoot, sourceRoot, agentDir: instanceRoot, tmpDir: instanceRoot },
          });
          try {
            if (handle.state !== "ready") return [];
            return await findTgrepCandidatePaths({
              executable, checkoutDir: handle.checkoutDir, indexDir: handle.indexDir, signal: call.signal,
              timeoutMs: Math.max(1, Math.min(10_000, call.deadlineMs - input.now())), ...request,
            });
          } catch {
            call.signal.throwIfAborted();
            return [];
          } finally {
            await handle.release?.();
            assertAccess(call);
          }
        },
      };
    },
    async sweep() {
      if (input.now() < nextSweep) return;
      await manager.sweep();
      await leases.prune();
      nextSweep = input.now() + HOUR_MS;
    },
  };
}
