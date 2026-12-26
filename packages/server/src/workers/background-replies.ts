import { createHash } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { BlobStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";

const REPLIES = "background_model_reply";
const EXPIRY = "background_model_reply_expiry";
// Match the standalone dispatch journal in runtime/budget/model-retry.ts.
const RETAIN_MS = 7 * 86_400_000;

type Pointer = { version: string; expiresAt: number };
type Expiry = { key: string; expiresAt: number };
const scopeFor = (key: string) => "background-reply:" + key;

export type BackgroundReplies = ReturnType<typeof configureBackgroundReplies>;

/** Jobs without a review timeline still need private replies on lease takeover.
 * The state store carries only opaque references and the expiry index. */
export function configureBackgroundReplies(input: {
  store: StateStore;
  blobs: BlobStore;
  destroyScope: (scope: string) => Promise<unknown>;
  now: () => number;
}) {
  const { store, blobs, now } = input;
  function forCall(workspace: WorkspaceUid, logicalCallId: string) {
    function pointer(id: string, call: Call) {
      if ((call.scope.workspaceUid ?? call.scope.workspaceId) !== workspace) {
        throw createSdkError(ErrorCode.Denied, "errors.review_model_binding_denied");
      }
      return { collection: REPLIES, key: digestStructured([workspace, logicalCallId, id]) };
    }

    async function saveReply(id: string, content: string, call: Call) {
      const ref = pointer(id, call);
      const expiresAt = Math.max(call.deadlineMs, now() + RETAIN_MS);
      const expiry = { collection: EXPIRY, key: String(expiresAt).padStart(16, "0") + ":" + ref.key };
      // Register cleanup before the first blob write, including a crash between
      // key creation and publishing the pointer. BlobStore.sweep covers orphans.
      await store.commit({
        preconditions: [{ ...ref, expectedVersion: null }, { ...expiry, expectedVersion: null }],
        mutations: [{ ...expiry, op: "put", value: { key: ref.key, expiresAt } satisfies Expiry }],
      }, call);
      const body = Buffer.from(content, "utf8");
      const { uploadId } = await blobs.begin({ scope: scopeFor(ref.key), mediaType: "application/json", expiresAt }, call);
      let version: string;
      try {
        const digest = createHash("sha256").update(body).digest("hex");
        const part = await blobs.part({ uploadId, index: 1, digest, body }, call);
        version = (await blobs.complete({ uploadId, parts: [part.partRef] }, call)).version;
      } catch (error) {
        await blobs.abort(uploadId, call);
        throw error;
      }
      await store.commit({
        preconditions: [{ ...ref, expectedVersion: null }],
        mutations: [{ ...ref, op: "put", value: { version, expiresAt } satisfies Pointer }],
      }, call);
    }

    async function readReply(id: string, call: Call) {
      const ref = pointer(id, call);
      const row = await store.read<Pointer>(ref, call);
      if (!row) return undefined;
      const { version, expiresAt } = row.value;
      if (now() >= expiresAt) throw createSdkError(ErrorCode.Expired, "errors.content_expired");
      const meta = await blobs.head(version, call);
      if (meta?.scope !== scopeFor(ref.key) || meta.expiresAt !== expiresAt) {
        throw createSdkError(ErrorCode.Denied, "errors.review_node_checkpoint_binding_changed");
      }
      const chunks: Buffer[] = [];
      for await (const chunk of blobs.read({ version }, call)) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    }
    return { readReply, saveReply };
  }

  async function sweep(call: Call) {
    const page = await store.scan<Expiry>({ collection: EXPIRY, limit: 128 }, call);
    for (const item of page.items) {
      if (item.value.expiresAt > now()) break;
      const expiry = { collection: EXPIRY, key: item.key };
      const ref = { collection: REPLIES, key: item.value.key };
      const row = await store.read<Pointer>(ref, call);
      await input.destroyScope(scopeFor(ref.key));
      try {
        await store.commit({
          preconditions: [{ ...expiry, expectedVersion: item.version }, { ...ref, expectedVersion: row?.version ?? null }],
          mutations: [{ ...expiry, op: "delete" }, ...(row ? [{ ...ref, op: "delete" as const }] : [])],
        }, call);
      } catch (error) {
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
      }
    }
  }
  return { forCall, sweep };
}
