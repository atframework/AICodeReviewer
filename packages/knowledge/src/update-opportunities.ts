import { createSdkError, digestStructured, ErrorCode, type Call, type Page } from "@aicr/plugin-sdk";
import type { StateMutation, StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";

const UPDATE_COLLECTION = "wiki_update_by_path";
const pathPrefix = (scope: string, path: string) => `${digestStructured([scope, path])}:`;

export interface WikiUpdateVersion {
  readonly id: string;
  readonly entryId: string;
  readonly producerRunId: string;
  readonly changeIdentityDigest: string;
  readonly sourceRevision: string;
  readonly previous: number | null;
  readonly head: number;
  readonly committedAt: number;
  readonly standalone: boolean;
}

export async function indexWikiUpdate(
  store: StateStore, scope: string, paths: readonly string[], value: WikiUpdateVersion, call: Call,
): Promise<readonly StateMutation[]> {
  // One record per entry and exact path. The current entry version is checked
  // before use so changing the citations cannot keep an old association alive.
  const mutations: StateMutation[] = [];
  for (const path of new Set(paths)) {
    const key = { collection: UPDATE_COLLECTION, key: `${pathPrefix(scope, path)}${digestStructured(value.entryId)}` };
    const current = await store.read<WikiUpdateVersion>(key, call);
    if (current && current.value.head >= value.head) continue;
    mutations.push({ ...key, op: "put", value, expectedVersion: current?.version ?? null });
  }
  return mutations;
}

export async function findWikiUpdates(store: StateStore, scope: string, paths: readonly string[], call: Call): Promise<readonly WikiUpdateVersion[]> {
  const workspace = encodeURIComponent(call.scope.workspaceUid ?? call.scope.workspaceId);
  if (!scope.startsWith(`${workspace}:formal:`)) throw createSdkError(ErrorCode.Denied, "errors.wiki_scope_denied");
  const updates = new Map<string, WikiUpdateVersion>();
  for (const path of new Set(paths)) {
    let cursor: string | undefined;
    do {
      call.signal.throwIfAborted();
      const page: Page<StateRow<WikiUpdateVersion>> = await store.scan<WikiUpdateVersion>({
        collection: UPDATE_COLLECTION, prefix: pathPrefix(scope, path), limit: 128, ...(cursor ? { cursor } : {}),
      }, call);
      for (const { value } of page.items) updates.set(value.id, value);
      cursor = page.next;
    } while (cursor);
  }
  return [...updates.values()].sort((left, right) => left.id.localeCompare(right.id));
}
