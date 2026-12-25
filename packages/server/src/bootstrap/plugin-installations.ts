import { randomUUID } from "node:crypto";

import type { PluginInstanceSpec } from "@aicr/plugin-host";
import { createSdkError, digestStructured, ErrorCode, Port, SdkError,
  type Call, type InstanceId, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { AdminPluginDataOperation, AdminPluginDataPreview, AdminPluginDataRequest } from "@aicr/plugin-sdk/browser";
import { HttpRequestBody } from "@aicr/plugin-sdk/contracts/ingress";
import { PluginDataBlob, type StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { PluginDataManager, PluginDatasetOwnership } from "@aicr/runtime";

const INSTALLATIONS = "plugin_installation";
const BINDINGS = "plugin_installation_binding";
const OPERATIONS = "plugin_installation_operation";
const DAY_MS = 86_400_000;

interface Installation {
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly pluginId: string;
  readonly installationId: string;
  readonly dataDeclaration?: string;
  readonly uninstalledAt?: number;
}
type BoundInstance = PluginInstanceSpec & { readonly installationId: string; readonly datasets: readonly PluginDatasetOwnership[] };

const bindingKey = (workspaceId: string, instanceId: string, pluginId: string) =>
  ({ collection: BINDINGS, key: digestStructured([workspaceId, instanceId, pluginId]) });
const installationKey = (workspaceId: string, installationId: string) =>
  ({ collection: INSTALLATIONS, key: digestStructured([workspaceId, installationId]) });
const operationKey = (workspaceId: string, operationId: string) =>
  ({ collection: OPERATIONS, key: digestStructured([workspaceId, operationId]) });

const SAFE_UNINSTALL_PORTS = new Set<string>([Port.Trigger, Port.RequestVerifier, Port.Output, Port.Scorer]);
const SAFE_UNINSTALL_REQUIRES = new Set<string>([Port.RequestBodyReader, Port.BlobStore, Port.Egress]);
const SAFE_UNINSTALL_PERMISSIONS = new Set(["ingress:webhook", HttpRequestBody.Permission, PluginDataBlob.Permission, "egress:http", "evaluation:score"]);

export function canUninstallTrigger(instance: BoundInstance, instances: readonly BoundInstance[]): boolean {
  const { manifest } = instance;
  const provided = new Set(manifest.provides.map(({ port }) => port));
  if (!provided.size || manifest.provides.some(({ port }) => !SAFE_UNINSTALL_PORTS.has(port)) ||
      manifest.requires.some(({ port }) => !SAFE_UNINSTALL_REQUIRES.has(port) || (port === Port.BlobStore && !instance.datasets.length)) ||
      manifest.hooks.length || manifest.data.length !== instance.datasets.length ||
      manifest.permissions.some((permission) => !SAFE_UNINSTALL_PERMISSIONS.has(permission))) return false;
  return !instances.some((spec) => spec !== instance && spec.workspaceId === instance.workspaceId &&
    spec.manifest.requires.some(({ port }) => provided.has(port)));
}

export function createPluginInstallations(store: StateStore, data: PluginDataManager, now: () => number, backendId: string) {
  const owner = (call: Call) => call.scope.workspaceUid ?? call.scope.workspaceId;
  const notFound = () => createSdkError(ErrorCode.NotFound, "errors.plugin_installation_not_found");
  const conflict = () => createSdkError(ErrorCode.Conflict, "errors.plugin_installation_version_changed");

  async function read(installationId: string, call: Call) {
    const row = await store.read<Installation>(installationKey(owner(call), installationId), call);
    if (!row || row.value.workspaceId !== owner(call) || row.value.installationId !== installationId) throw notFound();
    return row;
  }

  async function findBinding(workspaceId: string, instanceId: string, pluginId: string, call: Call) {
    const row = await store.read<{ readonly installationId: string }>(bindingKey(workspaceId, instanceId, pluginId), call);
    return row && read(row.value.installationId, call);
  }

  async function readOperation(id: string, call: Call) {
    return store.read<{ readonly inputDigest: string; readonly operation: AdminPluginDataOperation }>(operationKey(owner(call), id), call);
  }

  async function planUninstall(request: AdminPluginDataRequest, instances: readonly BoundInstance[], call: Call, at: number) {
    const row = await read(request.installationId, call);
    const instance = instances.find((spec) => spec.installationId === request.installationId && spec.workspaceId === owner(call));
    if (row.value.uninstalledAt !== undefined) throw conflict();
    if (!instance) throw notFound();
    if (!canUninstallTrigger(instance, instances)) {
      throw createSdkError(ErrorCode.Conflict, "errors.plugin_uninstall_requires_data_or_dependency_review");
    }
    const purge = await Promise.all(instance.datasets.map(({ ownershipKey }) =>
      data.prepareDatasetUninstall({ ownershipKey, backendIds: [backendId] }, call, at)));
    const retention = purge.map(({ ownership, purgeJob, transaction }) => ({ id: ownership.datasetId,
      retentionDays: (purgeJob.purgeAt - (ownership.uninstalledAt ?? at)) / DAY_MS, preconditions: transaction?.preconditions ?? [] }));
    const preview: AdminPluginDataPreview = {
      installationId: request.installationId, action: request.action, expectedVersion: row.version,
      fingerprint: digestStructured([row.key, row.version, request.action, instance.digest, instance.config, retention]),
      ...(retention.length ? { datasets: retention.map(({ id, retentionDays }) => ({ id, retentionDays })) } : {}),
    };
    return { preview, purge, row };
  }

  return {
    async loadable(workspace: string, instance: string, plugin: string, call: Call): Promise<boolean> {
      const scoped = { ...call, scope: { ...call.scope, workspaceId: workspace as WorkspaceId, workspaceUid: workspace as WorkspaceUid } };
      const row = await findBinding(workspace, instance, plugin, scoped);
      return row?.value.uninstalledAt === undefined;
    },
    async bind(instances: readonly PluginInstanceSpec[], systemCall: Call): Promise<readonly BoundInstance[]> {
      const bound = [];
      for (const instance of instances) {
        const { workspaceId, instanceId, manifest } = instance;
        const dataDeclaration = manifest.data.length ? digestStructured([...manifest.data].sort((a, b) => a.id.localeCompare(b.id))
          .map(({ id, storage, kind, schemaVersion }) => [id, storage, kind, schemaVersion])) : undefined;
        const call = { ...systemCall, scope: { ...systemCall.scope, workspaceId, workspaceUid: workspaceId as string as WorkspaceUid } };
        let row = await findBinding(workspaceId, instanceId, manifest.id, call);
        if (!row) {
          const installationId = randomUUID();
          const binding = bindingKey(workspaceId, instanceId, manifest.id);
          const key = installationKey(workspaceId, installationId);
          try {
            await store.commit({
              preconditions: [{ ...binding, expectedVersion: null }, { ...key, expectedVersion: null }],
              mutations: [{ ...binding, op: "put", value: { installationId } }, { ...key, op: "put", value: {
                workspaceId, instanceId, pluginId: manifest.id, installationId, ...(dataDeclaration ? { dataDeclaration } : {}),
              } satisfies Installation }],
            }, call);
            row = await read(installationId, call);
          } catch (error) {
            if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
            row = await findBinding(workspaceId, instanceId, manifest.id, call);
            if (!row) throw error;
          }
        }
        if (row.value.uninstalledAt === undefined) {
          if (row.value.dataDeclaration !== dataDeclaration) {
            throw createSdkError(ErrorCode.Conflict, "errors.plugin_dataset_declaration_changed", { args: { instanceId } });
          }
          const installationId = row.value.installationId;
          const owner = { collection: INSTALLATIONS, key: row.key, expectedVersion: row.version };
          const datasets: PluginDatasetOwnership[] = [];
          for (const declaration of manifest.data) {
            if (declaration.storage !== backendId || !manifest.requires.some(({ port }) => port === Port.BlobStore) ||
                !manifest.permissions.includes(PluginDataBlob.Permission)) {
              throw createSdkError(ErrorCode.Denied, "errors.plugin_dataset_binding_not_approved", { args: { instanceId, dataset: declaration.id } });
            }
            datasets.push(await data.registerDataset({
              workspaceUid: call.scope.workspaceUid, pluginId: manifest.id, instanceId, installationId, datasetId: declaration.id,
              kind: declaration.kind, schemaVersion: declaration.schemaVersion, storageLocations: [],
            }, call, owner));
          }
          bound.push({ ...instance, installationId, datasets });
        }
      }
      return bound;
    },
    async requireActive(installationId: string, call: Call) {
      const row = await read(installationId, call);
      if (row.value.uninstalledAt !== undefined) throw createSdkError(ErrorCode.Denied, "errors.plugin_installation_uninstalled");
      return { collection: INSTALLATIONS, key: row.key, expectedVersion: row.version };
    },
    async describe(installationId: string, call: Call) {
      const { value, version } = await read(installationId, call);
      const datasets = await data.listDatasetsForInstallation(installationId, call);
      return {
        ...value,
        version,
        status: value.uninstalledAt === undefined ? "active" : "uninstalled",
        datasets: datasets.map(({ ownership, purgeJob }) => ({
          id: ownership.datasetId,
          ownershipKey: ownership.ownershipKey,
          kind: ownership.kind,
          schemaVersion: ownership.schemaVersion,
          activeDataPointer: ownership.activeDataPointer,
          status: ownership.status,
          postSwitchWrites: ownership.postSwitchWrites,
          ...(ownership.uninstalledAt !== undefined ? { uninstalledAt: ownership.uninstalledAt } : {}),
          ...(ownership.purgeAt !== undefined ? { purgeAt: ownership.purgeAt } : {}),
          ...(purgeJob ? { purgeJob: { jobId: purgeJob.jobId, state: purgeJob.state, backendChecks: purgeJob.backendChecks, ...(purgeJob.lastError ? { lastError: purgeJob.lastError } : {}) } } : {}),
        })),
      };
    },
    async reinstall(workspaceId: WorkspaceId, instanceId: InstanceId, pluginId: string, call: Call) {
      const scoped = { ...call, scope: { ...call.scope, workspaceId, workspaceUid: workspaceId as string as WorkspaceUid } };
      const binding = bindingKey(workspaceId, instanceId, pluginId);
      const existingBinding = await store.read<{ readonly installationId: string }>(binding, scoped);
      if (existingBinding) {
        const prev = await read(existingBinding.value.installationId, scoped);
        if (prev.value.uninstalledAt === undefined) throw conflict();
      }
      const installationId = randomUUID();
      const key = installationKey(workspaceId, installationId);
      const record: Installation = { workspaceId, instanceId, pluginId, installationId };
      await store.commit({
        preconditions: [
          { ...binding, expectedVersion: existingBinding?.version ?? null },
          { ...key, expectedVersion: null },
        ],
        mutations: [
          { ...binding, op: "put", value: { installationId } },
          { ...key, op: "put", value: record },
        ],
      }, scoped);
      return record;
    },
    async shortenRetention(ownershipKey: string, newRetentionDays: number, call: Call) {
      return data.shortenRetention({ ownershipKey, newRetentionDays }, call);
    },
    async recoverDataset(ownershipKey: string, newInstallationId: string, call: Call) {
      return data.recoverSealedDataset({ ownershipKey, newInstallationId }, call);
    },
    async preview(request: AdminPluginDataRequest, instances: readonly BoundInstance[], call: Call) {
      return (await planUninstall(request, instances, call, now())).preview;
    },
    async operation(id: string, call: Call) {
      const row = await readOperation(id, call);
      if (!row) throw notFound();
      return row.value.operation;
    },
    async uninstall(request: AdminPluginDataOperation["request"], instances: readonly BoundInstance[], call: Call): Promise<AdminPluginDataOperation> {
      const inputDigest = digestStructured(request);
      const replay = (value: { readonly inputDigest: string; readonly operation: AdminPluginDataOperation }) => {
        if (inputDigest !== value.inputDigest) throw conflict();
        return value.operation;
      };
      const previous = await readOperation(request.operationId, call);
      if (previous) return replay(previous.value);
      try {
        const uninstalledAt = now();
        const { preview: plan, purge, row } = await planUninstall(request, instances, call, uninstalledAt);
        if (plan.expectedVersion !== request.expectedVersion || plan.fingerprint !== request.fingerprint) throw conflict();
        const key = installationKey(owner(call), request.installationId);
        const op = operationKey(owner(call), request.operationId);
        const operation = { request, state: "uninstalled", uninstalledAt,
          ...(purge.length ? { datasets: purge.map(({ ownership, purgeJob }) => ({ id: ownership.datasetId, purgeAt: purgeJob.purgeAt })) } : {}),
        } satisfies AdminPluginDataOperation;
        await store.commit({
          preconditions: [{ ...key, expectedVersion: request.expectedVersion }, { ...op, expectedVersion: null },
            ...purge.flatMap(({ transaction }) => transaction?.preconditions ?? [])],
          mutations: [
            { ...key, op: "put", value: { ...row.value, uninstalledAt } },
            { ...op, op: "put", value: { inputDigest, operation } },
            ...purge.flatMap(({ transaction }) => transaction?.mutations ?? []),
          ],
        }, call);
        return operation;
      } catch (error) {
        if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
        const winner = await readOperation(request.operationId, call);
        if (!winner) throw error;
        return replay(winner.value);
      }
    },
  };
}
