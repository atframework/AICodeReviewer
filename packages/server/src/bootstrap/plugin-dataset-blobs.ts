import type { PluginHost } from "@aicr/plugin-host";
import { createSdkError, ErrorCode, Port, type BindingId, type Call, type InstanceId, type WorkspaceId } from "@aicr/plugin-sdk";
import type { BlobStore } from "@aicr/plugin-sdk/contracts/storage";
import type { PluginDatasetOwnership } from "@aicr/runtime";

export function mountDatasetBlobs(input: {
  readonly host: PluginHost;
  readonly blobStore: BlobStore;
  readonly getUploadScope: (uploadId: string) => string | undefined;
  readonly dataset: PluginDatasetOwnership;
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly assertInstalled: (installation: string, call: Call) => Promise<unknown>;
  readonly recordWrite: (owner: string, call: Call) => Promise<void>;
}) {
  const { host, blobStore, dataset, workspaceId, instanceId } = input;
  const denied = () => createSdkError(ErrorCode.Denied, "errors.plugin_dataset_scope_denied");

  async function authorize(call: Call) {
    const generation = host.getGenerationState(call.scope.generation);
    if (call.scope.workspaceId !== workspaceId || call.scope.instanceId !== instanceId ||
        (generation !== "active" && generation !== "draining") || !host.isAuthorized(workspaceId, instanceId) || call.signal.aborted) throw denied();
    await input.assertInstalled(dataset.installationId, call);
    call.signal.throwIfAborted();
  }
  async function head(version: string, call: Call) {
    await authorize(call);
    const found = await blobStore.head(version, call);
    return found?.scope === dataset.keyScope ? { ...found, scope: dataset.datasetId } : null;
  }
  async function assertUpload(uploadId: string, call: Call) {
    await authorize(call);
    if (input.getUploadScope(uploadId) !== dataset.keyScope) throw denied();
  }

  const protocol: BlobStore = {
    async begin(meta, call) {
      await authorize(call);
      if (meta.scope !== dataset.datasetId) throw denied();
      const upload = await blobStore.begin({ ...meta, scope: dataset.keyScope }, call);
      return { ...upload, scope: dataset.datasetId };
    },
    async part(args, call) {
      await assertUpload(args.uploadId, call);
      return blobStore.part(args, call);
    },
    async complete(args, call) {
      await assertUpload(args.uploadId, call);
      // A migration must notice a concurrent write even if the process exits
      // between publishing the encrypted object and returning its receipt.
      await input.recordWrite(dataset.ownershipKey, call);
      const saved = await blobStore.complete(args, call);
      await authorize(call);
      return { ...saved, ref: { ...saved.ref, scope: dataset.datasetId } };
    },
    async abort(id, call) {
      await assertUpload(id, call);
      return blobStore.abort(id, call);
    },
    head,
    async *read(args, call) {
      if (!await head(args.version, call)) throw denied();
      for await (const chunk of blobStore.read(args, call)) {
        await authorize(call);
        yield chunk;
      }
    },
    async delete(version, call) {
      if (!await head(version, call)) throw denied();
      await input.recordWrite(dataset.ownershipKey, call);
      return blobStore.delete(version, call);
    },
    async sweep() { throw denied(); },
  };
  host.registerHostBinding({ workspaceId, instanceId, port: Port.BlobStore, binding: dataset.datasetId as BindingId, version: 1, impl: protocol });
}
