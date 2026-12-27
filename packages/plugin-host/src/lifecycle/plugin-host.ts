import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  Port,
  SDK_VERSION,
  type AfterHandler,
  type BindingId,
  type BeforeHandler,
  type Call,
  type ContributionId,
  type Dispose,
  type GenerationId,
  type HookOperation,
  type Hooks,
  type InstanceId,
  type Plugin,
  type PluginContext,
  type PortName,
  type Ports,
  type Scope,
  type WorkspaceId,
} from "@aicr/plugin-sdk";
import type { RequestBodyReader } from "@aicr/plugin-sdk/contracts/ingress";
import { MAX_PLUGIN_UNINSTALL_RETENTION_DAYS } from "@aicr/plugin-sdk/contracts/storage";
import type { PluginLockfile, PluginManifest } from "@aicr/plugin-sdk/manifest";

import {
  compileDependencyGraph,
  validateLock,
  type DependencyGraphNode,
  type PluginArtifactCandidate,
} from "../catalog/lock-validator.js";
import { createCordisGenerationScope, type GenerationScopeHandle } from "../composition/cordis-adapter.js";
import { HookRunner, REVIEW_HOOK_OPERATIONS, type PairedOperationOptions, type PairedOperationResult } from "../policy/hook-runner.js";
import { startIsolatedPlugin, type IsolatedPluginHandle } from "../transport/isolated-worker.js";

export type GenerationState = "staging" | "ready" | "active" | "draining" | "disposed";

export interface PluginInstanceSpec<C = Record<string, unknown>> {
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly installationId?: string;
  readonly manifest: PluginManifest;
  readonly digest: string;
  readonly config: C;
  readonly priority?: number;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
  /** Provide `plugin` for in-process trusted activation, or `entryPath` for isolated child-process execution. */
  readonly plugin?: Plugin<C>;
  readonly entryPath?: string;
}

export interface HostBindingRegistration<K extends keyof Ports = keyof Ports> {
  readonly workspaceId: WorkspaceId | "*";
  readonly instanceId?: InstanceId;
  readonly port: K;
  readonly binding: BindingId;
  readonly version: number;
  readonly impl: Ports[K];
}

export interface UninstallScheduleRecord {
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly installationId: string;
  readonly pluginId: string;
  readonly uninstalledAt: number;
  readonly purgeAt: number;
  readonly revocationSeq: number;
  readonly status: "sealed" | "purging" | "purged";
}

interface GenerationRecord {
  readonly generation: GenerationId;
  state: GenerationState;
  readonly scope: GenerationScopeHandle;
  readonly hookRunner: HookRunner;
  readonly contributions: Map<string, { readonly instanceId: InstanceId; readonly workspaceId: WorkspaceId; readonly impl: unknown }>;
  readonly isolatedHandles: IsolatedPluginHandle[];
  readonly pinnedRuns: Set<string>;
  readonly runControllers: Map<string, { readonly workspaceId: WorkspaceId; readonly controller: AbortController }>;
  readonly installationIds: Map<string, { readonly id: string; readonly pluginId: string; readonly revision: string; readonly bound: boolean }>;
}

export interface PluginHostOptions {
  readonly now?: () => number;
  readonly sdkVersion?: string;
  readonly assertHookInstallation?: (installationId: string, call: Call) => Promise<unknown>;
}

export interface ContributionListing<K extends keyof Ports = keyof Ports> {
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly contributionId: ContributionId;
  readonly installationRevision: string;
  readonly impl: Ports[K];
}

export interface PluginHost {
  registerHostBinding<K extends keyof Ports>(reg: HostBindingRegistration<K>): void;
  stage(input: {
    readonly generation: GenerationId;
    readonly lockfile: PluginLockfile;
    readonly instances: readonly PluginInstanceSpec[];
    readonly probe?: (resolve: <K extends keyof Ports>(port: K, id: ContributionId, workspaceId: WorkspaceId) => Ports[K]) => Promise<void>;
  }): Promise<{ readonly generation: GenerationId; readonly state: GenerationState }>;
  /** Commit a fully staged generation in the same synchronous step as its host bindings. */
  activatePrepared(input: { readonly generation: GenerationId; readonly expectedGeneration: GenerationId | null }): {
    readonly activeGeneration: GenerationId;
    readonly previousGeneration: GenerationId | null;
  };
  publish(input: { readonly generation: GenerationId; readonly expectedGeneration: GenerationId | null }): Promise<{
    readonly activeGeneration: GenerationId;
    readonly previousGeneration: GenerationId | null;
  }>;
  getActiveGeneration(): GenerationId | null;
  getGenerationState(generation: GenerationId): GenerationState | undefined;
  getHookGeneration(workspaceId: WorkspaceId, operations: readonly HookOperation[], generation?: GenerationId): GenerationId | undefined;
  getHookRevision(workspaceId: WorkspaceId, operations: readonly HookOperation[], generation?: GenerationId): string | undefined;
  acquireRunPin(runId: string, workspaceId: WorkspaceId, generation?: GenerationId): {
    readonly generation: GenerationId;
    readonly signal: AbortSignal;
    readonly revocationSeq: number;
  };
  releaseRunPin(runId: string): Promise<void>;
  resolve<K extends keyof Ports>(
    port: K,
    id: ContributionId,
    options: { readonly workspaceId: WorkspaceId; readonly generation?: GenerationId },
  ): Ports[K];
  listContributions<K extends keyof Ports>(
    port: K,
    options?: { readonly workspaceId?: WorkspaceId; readonly generation?: GenerationId },
  ): readonly ContributionListing<K>[];
  isAuthorized(workspaceId: WorkspaceId, instanceId?: InstanceId): boolean;
  runPairedOperation<I extends Record<string, unknown>, O>(
    operation: HookOperation,
    input: I,
    call: Call,
    execute: (effectiveInput: I) => Promise<O>,
    options?: PairedOperationOptions<I, O>,
  ): Promise<PairedOperationResult<O>>;
  revokeAuthorization(input: {
    readonly workspaceId: WorkspaceId;
    readonly instanceId?: InstanceId;
    readonly reason: string;
  }): { readonly revocationSeq: number; readonly abortedRuns: number };
  uninstallInstance(input: {
    readonly workspaceId: WorkspaceId;
    readonly instanceId: InstanceId;
    readonly pluginId: string;
    readonly retentionDays: number;
  }): Promise<UninstallScheduleRecord>;
  listUninstallSchedules(workspaceId?: WorkspaceId): readonly UninstallScheduleRecord[];
  drain(generation: GenerationId): Promise<void>;
  dispose(): Promise<void>;
  getDisposedLog(): readonly string[];
}

export function createHost(options: PluginHostOptions = {}): PluginHost {
  const now = options.now ?? Date.now;
  const sdkVersion = options.sdkVersion ?? SDK_VERSION;

  const hostBindings = new Map<string, HostBindingRegistration>();
  const hostPortVersions = new Map<PortName, number>();
  const generations = new Map<GenerationId, GenerationRecord>();
  let activeGeneration: GenerationId | null = null;
  let revocationSeq = 0;

  // Revocation registry applies immediately across ALL generations (both active and draining).
  const revokedWorkspaces = new Map<string, number>();
  const revokedInstances = new Map<string, number>();
  const uninstallSchedules = new Map<string, UninstallScheduleRecord>();
  const disposedLog: string[] = [];

  function checkNotRevoked(workspaceId: WorkspaceId, instanceId?: InstanceId): void {
    if (revokedWorkspaces.has(workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.authorization_revoked", { args: { workspaceId } });
    }
    if (instanceId && revokedInstances.has(`${workspaceId}/${instanceId}`)) {
      throw createSdkError(ErrorCode.Denied, "errors.instance_authorization_revoked", {
        args: { workspaceId, instanceId },
      });
    }
  }

  function findHostBinding(workspaceId: WorkspaceId, port: PortName, binding: string, instanceId?: InstanceId): HostBindingRegistration | undefined {
    return (instanceId && hostBindings.get(`${workspaceId}:${instanceId}:${port}:${binding}`)) ||
      hostBindings.get(`${workspaceId}:*:${port}:${binding}`) || hostBindings.get(`*:*:${port}:${binding}`);
  }

  async function finalizeGenerationDispose(record: GenerationRecord): Promise<void> {
    if (record.state === "disposed") return;
    record.state = "disposed";
    for (const handle of record.isolatedHandles) {
      await handle.dispose();
    }
    record.isolatedHandles.length = 0;
    await record.scope.dispose();
    record.contributions.clear();
    disposedLog.push(`generation:${record.generation}`);
  }

  return {
    registerHostBinding<K extends keyof Ports>(reg: HostBindingRegistration<K>): void {
      hostBindings.set(`${reg.workspaceId}:${reg.instanceId ?? "*"}:${reg.port}:${reg.binding}`, reg as HostBindingRegistration);
      hostPortVersions.set(reg.port, reg.version);
    },

    async stage(input) {
      if (generations.has(input.generation)) {
        throw createSdkError(ErrorCode.Conflict, "errors.generation_already_exists", {
          args: { generation: input.generation },
        });
      }

      const candidates: PluginArtifactCandidate[] = input.instances.map((spec) => ({
        manifest: spec.manifest,
        digest: spec.digest,
        workspaceId: spec.workspaceId,
        instanceId: spec.instanceId,
        ...(spec.priority !== undefined ? { priority: spec.priority } : {}),
        ...(spec.before ? { before: spec.before } : {}),
        ...(spec.after ? { after: spec.after } : {}),
      }));

      // 1. Validate lockfile digests, SDK/wire compatibility, permissions & workspaces.
      const lockValidation = validateLock(input.lockfile, candidates, sdkVersion);

      // 2. Compile deterministic dependency graph and catch cycles/missing/duplicate ports.
      const graphNodes: DependencyGraphNode[] = input.instances.map((spec) => ({
        nodeKey: `${spec.workspaceId}/${spec.instanceId}`,
        workspaceId: spec.workspaceId,
        instanceId: spec.instanceId,
        manifest: spec.manifest,
        priority: spec.priority ?? 0,
        before: spec.before ?? [],
        after: spec.after ?? [],
      }));
      const graph = compileDependencyGraph(graphNodes, hostPortVersions);

      // 3. Create isolated Cordis generation scope tree.
      const generationScope = createCordisGenerationScope(input.generation);
      const hookRunner = new HookRunner(now);
      const record: GenerationRecord = {
        generation: input.generation,
        state: "staging",
        scope: generationScope,
        hookRunner,
        contributions: new Map(),
        isolatedHandles: [],
        pinnedRuns: new Set(),
        runControllers: new Map(),
        installationIds: new Map(),
      };

      const specByNodeKey = new Map(input.instances.map((s) => [`${s.workspaceId}/${s.instanceId}`, s]));

      try {
        for (const node of graph.ordered) {
          const spec = specByNodeKey.get(node.nodeKey)!;
          const lockEntry = lockValidation.matchedEntries.get(node.nodeKey)!;
          const pluginScope = generationScope.createPluginScope(spec.instanceId);
          const installationId = spec.installationId ?? randomUUID();
          record.installationIds.set(node.nodeKey, { id: installationId, pluginId: spec.manifest.id, bound: !!spec.installationId,
            revision: digestStructured([installationId, spec.digest, spec.config ?? {}]) });

          const requiredPolicies = spec.manifest.hooks.filter((decl) => decl.required && decl.phase === "before" &&
            REVIEW_HOOK_OPERATIONS.has(decl.operation));
          if (lockEntry.trust === "isolated") {
            if (requiredPolicies.length) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.isolated_hooks_not_supported_inline");
            }
            if (!spec.entryPath) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.isolated_plugin_missing_entry", {
                args: { instanceId: spec.instanceId },
              });
            }
            const isolated = await startIsolatedPlugin({
              entryPath: spec.entryPath,
              manifest: spec.manifest,
              config: (spec.config ?? {}) as Record<string, unknown>,
              workspaceId: spec.workspaceId,
              instanceId: spec.instanceId,
              generation: input.generation,
              lockDigest: lockEntry.digest,
              fence: 1,
              resolveHostBinding: (port, binding) => {
                checkNotRevoked(spec.workspaceId, spec.instanceId);
                const reg = findHostBinding(spec.workspaceId, port, binding, spec.instanceId);
                if (reg) return reg.impl as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
                const intra = record.contributions.get(`${spec.workspaceId}:${port}:${binding}`);
                return intra?.impl as Record<string, (...args: unknown[]) => Promise<unknown>> | undefined;
              },
              checkAuthorized: () => checkNotRevoked(spec.workspaceId, spec.instanceId),
            });
            record.isolatedHandles.push(isolated);
            pluginScope.registerDisposer(async () => {
              await isolated.dispose();
              disposedLog.push(`isolated:${input.generation}:${spec.instanceId}`);
            });
            for (const [portAndId, proxyImpl] of isolated.exportedContributions.entries()) {
              record.contributions.set(`${spec.workspaceId}:${portAndId}`, {
                instanceId: spec.instanceId,
                workspaceId: spec.workspaceId,
                impl: proxyImpl,
              });
            }
            continue;
          }

          if (lockEntry.trust !== "in_process") {
            throw createSdkError(ErrorCode.InvalidContract, "errors.remote_plugin_transport_unavailable", { args: { instanceId: spec.instanceId } });
          }
          if (!spec.plugin) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.in_process_plugin_missing_impl", {
              args: { instanceId: spec.instanceId },
            });
          }

          const declaredRequires = new Set<PortName>(spec.manifest.requires.map((r) => r.port));
          const declaredProvides = new Set(spec.manifest.provides.map((p) => `${p.port}:${p.id}`));
          const declaredHooks = new Map(spec.manifest.hooks.map((h) => [`${h.operation}.${h.phase}`, h]));

          const stagedProvides: { readonly key: string; readonly impl: unknown }[] = [];
          let registrationSeq = 0;

          const pluginRunScope: Scope = {
            workspaceId: spec.workspaceId,
            instanceId: spec.instanceId,
            generation: input.generation,
            deadlineMs: now() + 60_000,
            signal: new AbortController().signal,
          };

          const ctx: PluginContext<Record<string, unknown>> = {
            config: Object.freeze({ ...(spec.config as Record<string, unknown>) }),
            scope: pluginRunScope,
            use: <K extends keyof Ports>(port: K, binding: BindingId): Ports[K] => {
              if (!declaredRequires.has(port)) {
                throw createSdkError(ErrorCode.Denied, "errors.undeclared_port_dependency", {
                  args: { instanceId: spec.instanceId, port, binding },
                });
              }
              const hostReg = findHostBinding(spec.workspaceId, port, binding, spec.instanceId);
              if (hostReg && port === Port.RequestBodyReader) {
                const reader = hostReg.impl as RequestBodyReader;
                const scoped: RequestBodyReader = {
                  read(ref, call) {
                    checkNotRevoked(spec.workspaceId, spec.instanceId);
                    if (call.scope.workspaceId !== spec.workspaceId || call.scope.instanceId !== spec.instanceId ||
                        call.scope.generation !== input.generation) {
                      throw createSdkError(ErrorCode.Denied, "errors.request_body_scope_mismatch");
                    }
                    return reader.read(ref, call);
                  },
                };
                return scoped as Ports[K];
              }
              if (hostReg) {
                return wrapWithRevocationGuard(hostReg.impl, () => checkNotRevoked(spec.workspaceId, spec.instanceId)) as Ports[K];
              }
              const intra = record.contributions.get(`${spec.workspaceId}:${port}:${binding}`);
              if (intra) {
                return wrapWithRevocationGuard(intra.impl, () => checkNotRevoked(spec.workspaceId, spec.instanceId)) as Ports[K];
              }
              throw createSdkError(ErrorCode.DependencyMissing, "errors.binding_not_found", {
                args: { port, binding },
              });
            },
            provide: <K extends keyof Ports>(port: K, id: ContributionId, impl: Ports[K]): Dispose => {
              if (!declaredProvides.has(`${port}:${id}`)) {
                throw createSdkError(ErrorCode.Denied, "errors.undeclared_contribution", {
                  args: { instanceId: spec.instanceId, port, id },
                });
              }
              const fullKey = `${spec.workspaceId}:${port}:${id}`;
              if (record.contributions.has(fullKey) || stagedProvides.some((p) => p.key === fullKey)) {
                throw createSdkError(ErrorCode.DuplicateRegistration, "errors.duplicate_contribution", {
                  args: { workspaceId: spec.workspaceId, port, id },
                });
              }
              stagedProvides.push({ key: fullKey, impl });
              let released = false;
              const release: Dispose = () => {
                if (released) return;
                released = true;
                record.contributions.delete(fullKey);
                disposedLog.push(`provide:${input.generation}:${spec.instanceId}:${port}:${id}`);
              };
              pluginScope.registerDisposer(release);
              return release;
            },
            on: <K extends keyof Hooks>(hook: K, handler: Hooks[K]): Dispose => {
              const decl = declaredHooks.get(hook);
              if (!decl) {
                throw createSdkError(ErrorCode.Denied, "errors.undeclared_hook", {
                  args: { instanceId: spec.instanceId, hook },
                });
              }
              const review = REVIEW_HOOK_OPERATIONS.has(decl.operation);
              let released = false;
              const authorize = <I, R>(invoke: (event: I, call: Call) => Promise<R>) => async (event: I, call: Call) => {
                if (released) throw createSdkError(ErrorCode.InvalidContract, "errors.required_hook_unavailable");
                if (review && spec.installationId && options.assertHookInstallation) {
                  await options.assertHookInstallation(spec.installationId, call);
                  call.signal.throwIfAborted();
                }
                if (review) checkNotRevoked(call.scope.workspaceId, call.scope.instanceId);
                checkNotRevoked(spec.workspaceId, spec.instanceId);
                return invoke(event, call);
              };
              const unregister = hookRunner.register({
                id: `${spec.workspaceId}:${spec.instanceId}:${hook}:${String(++registrationSeq).padStart(8, "0")}`,
                instanceId: spec.instanceId,
                version: spec.manifest.version,
                // Only an explicitly bound installation survives a host restart. Exclude
                // random activation IDs and grants for unrelated workspaces.
                revision: digestStructured({
                  installation: spec.installationId, config: spec.config, declaration: decl,
                  plugin: lockEntry.pluginId, version: lockEntry.version, code: lockEntry.digest,
                  trust: lockEntry.trust, permissions: [...lockEntry.allowedPermissions].sort(),
                  destinations: [...lockEntry.allowedDestinations].sort(),
                }),
                workspaceId: spec.workspaceId,
                hook,
                order: decl.order,
                before: decl.before ?? [],
                after: decl.after ?? [],
                timeoutMs: decl.timeoutMs,
                required: decl.required,
                composable: decl.composable === true,
                handler: decl.phase === "before" ? authorize(handler as BeforeHandler) : authorize(handler as AfterHandler),
              });
              const release: Dispose = () => {
                // Keep a released mandatory policy visible until the generation
                // is disposed. Its guard must fail closed even for new admissions.
                if (!review || !decl.required || decl.phase !== "before" || record.state === "disposed" ||
                    record.state === "staging") unregister();
                if (released) return;
                released = true;
                disposedLog.push(`hook:${input.generation}:${spec.instanceId}:${hook}`);
              };
              pluginScope.registerDisposer(release);
              return release;
            },
            effect: async (open) => {
              const release = await open();
              let released = false;
              pluginScope.registerDisposer(async () => {
                if (released) return;
                released = true;
                await release();
                disposedLog.push(`effect:${input.generation}:${spec.instanceId}`);
              });
            },
          };

          await spec.plugin.activate(ctx);
          for (const { operation } of requiredPolicies) {
            if (!hookRunner.listHooks(`${operation}.before`, spec.workspaceId).some((entry) =>
              entry.workspaceId === spec.workspaceId && entry.instanceId === spec.instanceId)) {
              throw createSdkError(ErrorCode.InvalidContract, "errors.required_hook_unavailable", { args: { operation } });
            }
          }
          // Commit contributions only after activate() completes cleanly.
          for (const item of stagedProvides) {
            record.contributions.set(item.key, {
              instanceId: spec.instanceId,
              workspaceId: spec.workspaceId,
              impl: item.impl,
            });
          }
        }

        // 4. Optional isolated readiness probe before marking candidate ready.
        if (input.probe) {
          await input.probe((port, id, workspaceId) => {
            const found = record.contributions.get(`${workspaceId}:${port}:${id}`);
            if (!found) {
              throw createSdkError(ErrorCode.NotFound, "errors.contribution_not_found", { args: { port, id, workspaceId } });
            }
            return found.impl as Ports[typeof port];
          });
        }

        record.state = "ready";
        generations.set(input.generation, record);
        return { generation: input.generation, state: record.state };
      } catch (error) {
        // Failed stage destroys ONLY the candidate generation in reverse order;
        // the active generation remains completely untouched.
        await finalizeGenerationDispose(record);
        throw error;
      }
    },

    async publish(input) { return this.activatePrepared(input); },

    activatePrepared(input) {
      const candidate = generations.get(input.generation);
      if (!candidate || candidate.state !== "ready") {
        throw createSdkError(ErrorCode.InvalidContract, "errors.generation_not_ready", {
          args: { generation: input.generation },
        });
      }
      if (activeGeneration !== input.expectedGeneration) {
        throw createSdkError(ErrorCode.Conflict, "errors.generation_cas_conflict", {
          args: {
            expected: input.expectedGeneration ?? "null",
            actual: activeGeneration ?? "null",
          },
        });
      }
      const previousGeneration = activeGeneration;
      if (previousGeneration) {
        const prev = generations.get(previousGeneration);
        if (prev && prev.state === "active") {
          prev.state = "draining";
        }
      }
      candidate.state = "active";
      activeGeneration = input.generation;
      return { activeGeneration, previousGeneration };
    },

    getActiveGeneration() {
      return activeGeneration;
    },

    getGenerationState(generation) {
      return generations.get(generation)?.state;
    },

    getHookGeneration(workspaceId, operations, generation) {
      const selected = generation ?? activeGeneration;
      const record = selected && generations.get(selected);
      if (!record || record.state === "disposed") return undefined;
      return operations.some((operation) => record.hookRunner.listHooks(`${operation}.before`, workspaceId).length ||
        record.hookRunner.listHooks(`${operation}.after`, workspaceId).length) ? record.generation : undefined;
    },

    getHookRevision(workspaceId, operations, generation) {
      const selected = generation ?? activeGeneration;
      const record = selected && generations.get(selected);
      if (!record || record.state === "disposed") return undefined;
      const subscriptions = [...new Set(operations)].sort().flatMap((operation) => [
        ...record.hookRunner.listHooks(`${operation}.before`, workspaceId),
        ...record.hookRunner.listHooks(`${operation}.after`, workspaceId),
      ]).map(({ hook, instanceId, revision }) => [hook, instanceId, revision]);
      return subscriptions.length ? digestStructured({ workspaceId, subscriptions }) : undefined;
    },

    acquireRunPin(runId, workspaceId, requestedGeneration) {
      checkNotRevoked(workspaceId);
      const genId = requestedGeneration ?? activeGeneration;
      if (!genId) {
        throw createSdkError(ErrorCode.NotFound, "errors.no_active_generation");
      }
      const record = generations.get(genId);
      if (!record || record.state === "disposed" || record.state === "staging") {
        throw createSdkError(ErrorCode.InvalidContract, "errors.generation_unavailable", { args: { generation: genId } });
      }
      if (record.state === "draining" && !requestedGeneration) {
        throw createSdkError(ErrorCode.Conflict, "errors.generation_draining", { args: { generation: genId } });
      }
      const controller = new AbortController();
      record.pinnedRuns.add(runId);
      record.runControllers.set(runId, { workspaceId, controller });
      return { generation: genId, signal: controller.signal, revocationSeq };
    },

    async releaseRunPin(runId) {
      for (const record of generations.values()) {
        if (!record.pinnedRuns.has(runId)) continue;
        record.pinnedRuns.delete(runId);
        record.runControllers.delete(runId);
        if (record.state === "draining" && record.pinnedRuns.size === 0) {
          await finalizeGenerationDispose(record);
        }
      }
    },

    resolve<K extends keyof Ports>(
      port: K,
      id: ContributionId,
      opts: { readonly workspaceId: WorkspaceId; readonly generation?: GenerationId },
    ): Ports[K] {
      checkNotRevoked(opts.workspaceId);
      const genId = opts.generation ?? activeGeneration;
      if (!genId) {
        throw createSdkError(ErrorCode.NotFound, "errors.no_active_generation");
      }
      const record = generations.get(genId);
      if (!record || record.state === "disposed") {
        throw createSdkError(ErrorCode.NotFound, "errors.generation_disposed", { args: { generation: genId } });
      }
      const found = record.contributions.get(`${opts.workspaceId}:${port}:${id}`);
      if (!found) {
        throw createSdkError(ErrorCode.NotFound, "errors.contribution_not_found", {
          args: { port, id, workspaceId: opts.workspaceId, generation: genId },
        });
      }
      checkNotRevoked(opts.workspaceId, found.instanceId);
      return wrapWithRevocationGuard(found.impl, () => checkNotRevoked(opts.workspaceId, found.instanceId)) as Ports[K];
    },

    listContributions<K extends keyof Ports>(
      port: K,
      opts: { readonly workspaceId?: WorkspaceId; readonly generation?: GenerationId } = {},
    ): readonly ContributionListing<K>[] {
      const genId = opts.generation ?? activeGeneration;
      if (!genId) return [];
      const record = generations.get(genId);
      if (!record || record.state === "disposed") return [];
      const out: ContributionListing<K>[] = [];
      for (const [key, entry] of record.contributions.entries()) {
        // key format: `${workspaceId}:${port}:${contributionId}`
        const prefix = `${entry.workspaceId}:${port}:`;
        if (!key.startsWith(prefix)) continue;
        if (opts.workspaceId && entry.workspaceId !== opts.workspaceId) continue;
        if (revokedWorkspaces.has(entry.workspaceId)) continue;
        if (revokedInstances.has(`${entry.workspaceId}/${entry.instanceId}`)) continue;
        const installation = record.installationIds.get(`${entry.workspaceId}/${entry.instanceId}`);
        if (!installation) continue;
        const contributionId = key.slice(prefix.length) as ContributionId;
        out.push({
          workspaceId: entry.workspaceId,
          instanceId: entry.instanceId,
          contributionId,
          installationRevision: installation.revision,
          impl: wrapWithRevocationGuard(entry.impl, () => checkNotRevoked(entry.workspaceId, entry.instanceId)) as Ports[K],
        });
      }
      return out;
    },

    isAuthorized(workspaceId: WorkspaceId, instanceId?: InstanceId): boolean {
      if (revokedWorkspaces.has(workspaceId)) return false;
      if (instanceId && revokedInstances.has(`${workspaceId}/${instanceId}`)) return false;
      return true;
    },

    async runPairedOperation(operation, input, call, execute, opts) {
      const review = REVIEW_HOOK_OPERATIONS.has(operation);
      // Review attempts have a durable started row already. Even a revocation
      // during that write must reach settlement without exposing data to a hook.
      if (!review) checkNotRevoked(call.scope.workspaceId, call.scope.instanceId);
      const record = generations.get(call.scope.generation);
      if (!record || record.state === "disposed") {
        throw createSdkError(ErrorCode.NotFound, "errors.generation_disposed", { args: { generation: call.scope.generation } });
      }
      if (!review) return record.hookRunner.runPaired(operation, input, call, execute, opts);
      const policies = record.hookRunner.listHooks(`${operation}.before`, call.scope.workspaceId);
      return record.hookRunner.runPaired(operation, input, call, async (effective) => {
        // A prior policy or the caller can lose access while another plugin is running.
        if (options.assertHookInstallation) {
          for (const entry of policies) {
            const installation = record.installationIds.get(`${entry.workspaceId}/${entry.instanceId}`);
            if (installation?.bound) await options.assertHookInstallation(installation.id, call);
          }
        }
        checkNotRevoked(call.scope.workspaceId, call.scope.instanceId);
        for (const entry of policies) checkNotRevoked(call.scope.workspaceId, entry.instanceId);
        return execute(effective);
      }, opts);
    },

    revokeAuthorization(input) {
      revocationSeq += 1;
      if (input.instanceId) {
        revokedInstances.set(`${input.workspaceId}/${input.instanceId}`, revocationSeq);
      } else {
        revokedWorkspaces.set(input.workspaceId, revocationSeq);
      }
      let abortedRuns = 0;
      for (const record of generations.values()) {
        for (const [, entry] of record.runControllers.entries()) {
          if (entry.workspaceId === input.workspaceId && !entry.controller.signal.aborted) {
            entry.controller.abort(`revoked:${input.reason}`);
            abortedRuns += 1;
          }
        }
      }
      return { revocationSeq, abortedRuns };
    },

    async uninstallInstance(input) {
      if (!Number.isInteger(input.retentionDays) || input.retentionDays < 0 || input.retentionDays > MAX_PLUGIN_UNINSTALL_RETENTION_DAYS) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_retention_days", {
          args: { retentionDays: input.retentionDays },
        });
      }
      const key = `${input.workspaceId}/${input.instanceId}`;
      const installation = activeGeneration ? generations.get(activeGeneration)?.installationIds.get(key) : undefined;
      if (!installation || installation.pluginId !== input.pluginId) {
        throw createSdkError(ErrorCode.NotFound, "errors.plugin_installation_not_found");
      }
      const { id: installationId } = installation;
      const existingSchedule = uninstallSchedules.get(installationId);
      if (existingSchedule) return existingSchedule;
      revocationSeq += 1;
      revokedInstances.set(key, revocationSeq);
      const uninstalledAt = now();
      const purgeAt = uninstalledAt + input.retentionDays * 86_400_000;
      const schedule: UninstallScheduleRecord = {
        workspaceId: input.workspaceId,
        instanceId: input.instanceId,
        installationId,
        pluginId: input.pluginId,
        uninstalledAt,
        purgeAt,
        revocationSeq,
        status: input.retentionDays === 0 ? "purging" : "sealed",
      };
      uninstallSchedules.set(installationId, schedule);
      return schedule;
    },

    listUninstallSchedules(workspaceId) {
      const list = [...uninstallSchedules.values()];
      return workspaceId ? list.filter((entry) => entry.workspaceId === workspaceId) : list;
    },

    async drain(generation) {
      const record = generations.get(generation);
      if (!record || record.state === "disposed") return;
      if (activeGeneration === generation) {
        activeGeneration = null;
      }
      record.state = "draining";
      if (record.pinnedRuns.size === 0) {
        await finalizeGenerationDispose(record);
      }
    },

    async dispose() {
      activeGeneration = null;
      const all = [...generations.values()].reverse();
      for (const record of all) {
        for (const entry of record.runControllers.values()) {
          entry.controller.abort("host_disposed");
        }
        record.pinnedRuns.clear();
        record.runControllers.clear();
        await finalizeGenerationDispose(record);
      }
      generations.clear();
    },

    getDisposedLog() {
      return [...disposedLog];
    },
  };
}

function wrapWithRevocationGuard<T>(impl: T, check: () => void): T {
  if (typeof impl !== "object" || impl === null) {
    return impl;
  }
  return new Proxy(impl as Record<string, unknown>, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        check();
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as T;
}
