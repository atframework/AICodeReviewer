import { contentHashOf, createReviewEvent, isConfigError, projectEventResolution, type ConfigSecretSealing, type ReviewEvent } from "@aicr/core";
import type { createReviewApiRequestStore, createReviewApiSessionCheckpointStore } from "@aicr/store";
import {
  GitReviewTargetError, P4ReviewTargetError, SvnReviewTargetError,
  type BundleReceipt, type FixedGitReviewTarget, type FixedP4ReviewTarget, type FixedSvnReviewTarget,
  type GitVcsAdapter, type P4VcsAdapter, type SvnVcsAdapter,
} from "@aicr/vcs";

import { compileReviewApiTokenIndex, type ReviewApiScope, type ReviewApiTokenIndex } from "./review-api-auth.js";
import { createDurableReviewApiHandlers, type StoredReviewInput, type StoredReviewResolution } from "./review-api-requests-http.js";
import { createBuiltinReviewSessionRecovery } from "./builtin-review-session.js";
import type { createHostedReviewDag } from "./hosted-review-dag.js";
import type { createReviewApiGitArtifacts } from "./review-api-git-artifact-runtime.js";
import { createReviewApiWorker } from "./review-api-worker.js";
import { resolveReviewApiSource, type ReviewApiSource, type ReviewApiTarget } from "./review-api.js";
import { runReviewOrchestration, type ReviewOrchestrationContext, type ReviewOrchestrationResult, type ServerReviewOrchestrationOptions } from "./review-orchestrator.js";
import type { RuntimeConfigGeneration, RuntimeConfigManager } from "./runtime-config.js";

type FixedTarget = FixedGitReviewTarget | FixedP4ReviewTarget | FixedSvnReviewTarget;
type SourceAdapter = GitVcsAdapter | P4VcsAdapter | SvnVcsAdapter;

type FixedExecution = {
  readonly fileIdentity: string | null;
  readonly remoteIdentity: string;
} & ({ readonly git: FixedGitReviewTarget; readonly gitArtifact?: BundleReceipt } | { readonly svn: FixedSvnReviewTarget } | { readonly p4: FixedP4ReviewTarget });

function sourceProfile(generation: RuntimeConfigGeneration, name: string) {
  const profile = generation.config.triggers.find(trigger => trigger.enabled !== false && trigger.name === name);
  if (!profile) return undefined;
  if (profile.kind === "p4") {
    return typeof profile.port === "string" && profile.port.length > 0
      ? { provider: profile.kind, identity: contentHashOf([profile.kind, profile.port]) } : undefined;
  }
  if (profile.kind === "svn") {
    return typeof profile.repository_url === "string"
      ? { provider: profile.kind, identity: contentHashOf([profile.kind, profile.repository_url.replace(/\/+$/u, "")]) } : undefined;
  }
  if (profile.kind !== "github" && profile.kind !== "gitlab" && profile.kind !== "gitea" && profile.kind !== "forgejo") return;
  const base = profile.base_url ?? (profile.kind === "github" ? "https://github.com" : undefined);
  if (typeof base !== "string" || !URL.canParse(base)) return;
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  return { provider: profile.kind, identity: contentHashOf([profile.kind, url.href.replace(/\/+$/u, "")]) };
}

function configuredAlias(generation: RuntimeConfigGeneration, workspace: string, target: ReviewApiTarget) {
  if (target.kind !== "branch") return undefined;
  const aliases = generation.config.workspaces.instances[workspace]?.review_api?.branches;
  return aliases && Object.hasOwn(aliases, target.name) ? aliases[target.name] : undefined;
}

function fixedTarget(execution: FixedExecution): FixedTarget {
  if ("git" in execution) return execution.git;
  return "svn" in execution ? execution.svn : execution.p4;
}

function executionAdapter(adapter: SourceAdapter, target: FixedTarget, beforeRead: () => Promise<void>) {
  if (adapter.kind === "git" && target.vcs === "git") return adapter.forFixedReviewTarget(target, beforeRead);
  if (adapter.kind === "svn" && target.vcs === "svn") return adapter.forFixedReviewTarget(target, beforeRead);
  if (adapter.kind === "p4" && target.vcs === "p4") return adapter.forFixedReviewTarget(target, beforeRead);
  throw new Error("The fixed review source does not match the configured adapter.");
}

const eventName = "review_api.commit";
const gitSourceBinding = (source: ReviewApiSource, remote: string, file: string | null, snapshot: string | null) =>
  contentHashOf([source.trigger, source.repoRef, remote, file, snapshot]);
const fileIdentity = (generation: RuntimeConfigGeneration) => generation.fileDigest ?? contentHashOf(generation.config);

function eventFor(source: ReviewApiSource, target: ReviewApiTarget,
  profile: NonNullable<ReturnType<typeof sourceProfile>>, fixed?: FixedTarget): ReviewEvent {
  const ref = target.kind === "compare" ? target.head : target;
  const baseSha = fixed && (fixed.vcs === "p4" ? String(Number(fixed.head) - 1)
    : fixed.vcs === "git" && fixed.root ? undefined : fixed.base);
  return createReviewEvent({ triggerName: source.trigger, repoRef: source.repoRef, workspaceId: source.resolution.definitionId,
    provider: profile.provider, targetKind: "commit", author: {}, reason: eventName, rawEventName: eventName,
    resolution: projectEventResolution(source.resolution),
    ...(ref.kind === "branch" ? { branch: ref.name } : {}),
    ...(fixed ? { headSha: fixed.head } : {}),
    ...(baseSha === undefined ? {} : { baseSha }) });
}

export function createReviewApiRuntime(options: {
  readonly namespace: string;
  readonly store: ReturnType<typeof createReviewApiRequestStore>;
  readonly config: RuntimeConfigManager;
  readonly sessionCheckpoints?: ReturnType<typeof createReviewApiSessionCheckpointStore>;
  readonly sessionSealing?: ConfigSecretSealing;
  readonly gitArtifacts?: ReturnType<typeof createReviewApiGitArtifacts>;
  readonly pathPrefix?: string;
  readonly resolveEnv: (key: string) => string | undefined;
  readonly adapterFor: (generation: RuntimeConfigGeneration, event: ReviewEvent) => Promise<SourceAdapter>;
  readonly orchestration: ServerReviewOrchestrationOptions;
  readonly useDag?: (generation: RuntimeConfigGeneration, event: ReviewEvent, resumePublication: boolean) => boolean;
  readonly hostedReview?: ReturnType<typeof createHostedReviewDag>;
  readonly nextAllowedAt: (workspaceId: string) => number | undefined;
  readonly onResult: (result: ReviewOrchestrationResult, context: ReviewOrchestrationContext, startedAt: number) => Promise<void>;
  readonly onError: () => void;
}) {
  const { config, namespace, store, gitArtifacts } = options;
  const indexes = new WeakMap<RuntimeConfigGeneration, ReviewApiTokenIndex>();
  const currentAuthorized = async (principalId: string, workspace: string, source: ReviewApiSource, scope: ReviewApiScope,
    target: ReviewApiTarget, remoteIdentity?: string) => {
    const current = await config.admission();
    if (current.config.review_api?.enabled !== true) return false;
    const index = indexes.get(current) ?? compileReviewApiTokenIndex(current.config, namespace, options.resolveEnv);
    if (!index?.authorizes(principalId, scope, workspace, source.repoRef, Date.now())) return false;
    indexes.set(current, index);
    try {
      if (resolveReviewApiSource(current, workspace, source.trigger, source.repoRef, target)?.vcs !== source.vcs) return false;
      if (source.vcs !== "git" && target.kind === "branch" &&
          contentHashOf(configuredAlias(current, workspace, target) ?? null) !== contentHashOf(source.branchAlias ?? null)) return false;
    } catch (error) {
      if (isConfigError(error) && error.code === "no_route") return false;
      throw error;
    }
    return remoteIdentity === undefined || sourceProfile(current, source.trigger)?.identity === remoteIdentity;
  };
  const handlers = createDurableReviewApiHandlers({
    namespace, store, ...(options.pathPrefix ? { pathPrefix: options.pathPrefix } : {}),
    supportsSource: (access, source) => sourceProfile(access.generation, source.trigger) !== undefined,
    retainSnapshot: (id, accept) => config.withAdmissionPin(id, accept),
    stillAuthorized: (access, source, scope, target, resolution) => currentAuthorized(access.principal.id, access.workspace, source, scope, target,
      (resolution?.executionTarget as FixedExecution | undefined)?.remoteIdentity ?? sourceProfile(access.generation, source.trigger)?.identity),
    async resolve(access, source, target, reservation) {
      const profile = sourceProfile(access.generation, source.trigger);
      if (!profile) {
        throw new GitReviewTargetError("source_unavailable", "No fixed review executor is available for the bound source.");
      }
      const adapter = await options.adapterFor(access.generation, eventFor(source, target, profile));
      const identity = { remoteIdentity: profile.identity,
        fileIdentity: access.generation.snapshotId === null ? fileIdentity(access.generation) : null };
      const alias = source.branchAlias;
      if (adapter.kind === "svn") {
        const svnTarget = target.kind === "revision" ? target
          : target.kind === "branch" && alias && "svn_path" in alias ? { kind: "branch" as const, relativePath: alias.svn_path } : undefined;
        if (!svnTarget) throw new SvnReviewTargetError("invalid_target", "The target is incompatible with the configured SVN source.");
        const svn = await adapter.resolveFixedReviewTarget(svnTarget);
        return { publicTarget: { vcs: svn.vcs, base: svn.base, head: svn.head, scope_url: svn.scopeUrl },
          executionTarget: { ...identity, svn } satisfies FixedExecution };
      }
      if (adapter.kind === "p4") {
        const p4Target = target.kind === "changelist" ? target
          : target.kind === "branch" && alias && "p4_depot" in alias ? { kind: "branch" as const, depotScope: alias.p4_depot }
          : target.kind === "branch" && alias && "p4_stream" in alias ? { kind: "stream" as const, name: alias.p4_stream } : undefined;
        if (!p4Target) throw new P4ReviewTargetError("invalid_target", "The target is incompatible with the configured P4 depot.");
        const p4 = await adapter.resolveFixedReviewTarget(p4Target, undefined, true);
        return { publicTarget: { vcs: p4.vcs, head: p4.head, depot_scope: p4.depotScope, ...(p4.stream ? { stream: p4.stream.name } : {}) },
          executionTarget: { ...identity, p4 } satisfies FixedExecution };
      }
      if (target.kind === "revision" || target.kind === "changelist") {
        throw new GitReviewTargetError("invalid_target", "The target is incompatible with the configured Git source.");
      }
      const git = await adapter.resolveFixedReviewTarget(target, ref => {
        const branch = ref.startsWith("refs/heads/");
        const endpoint = branch ? { kind: "branch" as const, name: ref.slice(11) } : { kind: "tag" as const, name: ref.slice(10) };
        return resolveReviewApiSource(access.generation, access.workspace, source.trigger, source.repoRef, endpoint)?.vcs === "git";
      });
      const retained = await gitArtifacts?.capture({ adapter, target: git, lease: reservation.lease,
        identity: { namespace, requestId: reservation.requestId, workspaceId: access.workspace },
        sourceBinding: gitSourceBinding(source, profile.identity, identity.fileIdentity, access.generation.snapshotId),
        async authorize() {
          if (!await currentAuthorized(access.principal.id, access.workspace, source, "review:create", target, profile.identity)) {
            throw new Error("The fixed Git source grant has changed.");
          }
        },
      }).catch(() => undefined);
      return { publicTarget: { vcs: git.vcs, base: git.base, head: git.head },
        executionTarget: { ...identity, git, ...(retained ? { gitArtifact: retained } : {}) } satisfies FixedExecution };
    },
  });
  const sessionCheckpoints = options.sessionCheckpoints;
  const prepareFixedWork = async (generation: RuntimeConfigGeneration, key: {
    readonly requestId: string;
    readonly workspaceId: string;
    readonly runId?: string;
    readonly event?: ReviewEvent;
    readonly allowDryRun?: boolean;
    readonly diagnoseHostedReview?: boolean;
    readonly signal: AbortSignal;
  }) => {
    const { requestId, workspaceId, runId, signal } = key;
    const readBoundRequest = async () => {
      signal.throwIfAborted();
      const request = await store.read(namespace, requestId);
      if (!request?.runId || (runId !== undefined && request.runId !== runId) || request.definitionId !== workspaceId ||
        request.snapshotId !== generation.snapshotId || !request.resolution || !request.input) return undefined;
      return request;
    };
    const request = await readBoundRequest();
    if (!request) return "unavailable_source" as const;
    const input = request.input as StoredReviewInput;
    const resolution = request.resolution as StoredReviewResolution;
    const { source } = resolution;
    const fixed = resolution.executionTarget as FixedExecution;
    const profile = sourceProfile(generation, source.trigger);
    if (input.version !== 1 || (input.dryRun && !key.allowDryRun) || !profile || profile.identity !== fixed.remoteIdentity ||
      (fixed.fileIdentity !== null && fixed.fileIdentity !== fileIdentity(generation))) return "unavailable_source" as const;
    const target = fixedTarget(fixed);
    const event = eventFor(source, input.target, profile, target);
    if (key.event && contentHashOf(event) !== contentHashOf(key.event)) return "unavailable_source" as const;
    const authorized = async () => {
      const active = await readBoundRequest();
      if (!active) return false;
      if (key.diagnoseHostedReview) {
        if (!["succeeded", "skipped", "failed", "cancelled", "publication_unknown"].includes(active.state)) return false;
      } else {
        if (active.cancelRequestedAt !== null || !["running", "publishing", "succeeded", "skipped"].includes(active.state)) return false;
        if (input.dryRun && active.state !== "succeeded" && active.state !== "skipped") return false;
      }
      return currentAuthorized(active.principalId, active.definitionId, source, "review:create", input.target, fixed.remoteIdentity);
    };
    if (!await authorized()) return "disabled" as const;
    const checkGrant = async () => {
      if (!await authorized()) throw new Error("The API review grant has changed.");
    };
    return { event, runId: request.runId, revision: target.head, dryRun: input.dryRun, authorized, async vcsFactory() {
      await checkGrant();
      return executionAdapter(await options.adapterFor(generation, event), target, checkGrant);
    } };
  };

  const worker = createReviewApiWorker({ namespace, store,
    ...(sessionCheckpoints ? { pruneSessionCheckpoints: () => sessionCheckpoints.pruneTerminal(namespace) } : {}),
    ...(gitArtifacts ? { pruneGitArtifacts: () => gitArtifacts.prune(namespace) } : {}),
    nextAllowedAt: request => options.nextAllowedAt(request.definitionId),
    authorized: (request, input, resolution) =>
      currentAuthorized(request.principalId, request.definitionId, resolution.source, "review:create", input.target,
        (resolution.executionTarget as FixedExecution).remoteIdentity),
    execute: async (request, execution) => {
      const { source } = execution.resolution;
      const fixed = execution.resolution.executionTarget as FixedExecution;
      const generation = await config.resolveGeneration(request.snapshotId);
      const profile = sourceProfile(generation, source.trigger);
      if (!profile || profile.identity !== fixed.remoteIdentity ||
        (fixed.fileIdentity !== null && fixed.fileIdentity !== fileIdentity(generation))) {
        throw new GitReviewTargetError("source_unavailable", "The fixed configuration generation for this request is unavailable.");
      }
      const target = fixedTarget(fixed);
      const reviewEvent = createReviewEvent({ ...eventFor(source, execution.input.target, profile, target),
        requestOrigin: { kind: "api_request", requestId: request.requestId, keyId: request.keyId,
          principalId: request.principalId, dryRun: execution.input.dryRun } });
      const context: ReviewOrchestrationContext = { reviewEvent, provider: profile.provider, eventName, payload: null,
        runId: request.runId!, runSource: "review_api", attempt: request.executionAttempts, configSnapshotId: request.snapshotId,
        signal: execution.signal, publicationRecovery: execution.publicationRecovery };
      const run = async () => {
        await execution.checkCurrentGrant();
        const startedAt = Date.now();
        const adapter = await options.adapterFor(generation, reviewEvent);
        const vcs = executionAdapter(adapter, target, execution.checkCurrentGrant);
        const recovery = sessionCheckpoints && (options.sessionSealing || request.executionAttempts > 1) ? createBuiltinReviewSessionRecovery({
          store: sessionCheckpoints, ...(options.sessionSealing ? { sealing: options.sessionSealing } : {}), lease: execution.lease,
          identity: { namespace, requestId: request.requestId, workspaceId: request.definitionId,
            runId: request.runId!, snapshotId: request.snapshotId },
          sourceBinding: contentHashOf(fixed), checkCurrentGrant: execution.checkCurrentGrant,
        }) : undefined;
        const useDag = options.useDag?.(generation, reviewEvent, execution.resumePublication !== undefined);
        if (useDag && !options.hostedReview) throw new Error("The v2 review requires persistent orchestration and request storage.");
        const attachDag = useDag ? await options.hostedReview?.({ owner: "review_api", requestId: request.requestId, runId: request.runId!,
          admissionId: request.digest, revision: target.head, fixedSource: target, event: reviewEvent, generation,
          fence: execution.lease.fence, authorize: execution.checkCurrentGrant, preview: execution.input.dryRun,
          resumePublication: execution.resumePublication !== undefined }) : undefined;
        const result = await runReviewOrchestration({ ...context, ...(attachDag ? { hostedDag: true } : {}) }, { ...options.orchestration,
          ...(recovery ? { builtinSessionRecovery: recovery } : {}),
          ...(execution.resumePublication ? { resumePublication: execution.resumePublication } : {}),
          async optionsResolver(active) {
            const configured = await options.orchestration.optionsResolver?.(active);
            return { ...configured, ...attachDag?.optionsFor(configured), async vcsFactory(_sourceRoot, _context, scratch) {
              if (adapter.kind !== "git" || !("git" in fixed) || !fixed.gitArtifact || !gitArtifacts) return vcs;
              const local = adapter.forFixedReviewTarget(fixed.git, execution.checkCurrentGrant, true);
              try {
                await local.listChanges(reviewEvent);
                return local;
              } catch (error) {
                if (!(error instanceof GitReviewTargetError) || error.code !== "source_unavailable") throw error;
              }
              const retained = await gitArtifacts.restore({ target: fixed.git, receipt: fixed.gitArtifact, scratch,
                identity: { namespace, requestId: request.requestId, workspaceId: request.definitionId }, lease: execution.lease,
                sourceBinding: gitSourceBinding(source, profile.identity, fixed.fileIdentity, request.snapshotId),
                authorize: execution.checkCurrentGrant,
              });
              return retained?.forFixedReviewTarget(fixed.git, execution.checkCurrentGrant) ?? vcs;
            }, dryRun: execution.input.dryRun,
              onAnalysisComplete: execution.onAnalysisComplete };
          },
        });
        await options.onResult(result, context, startedAt);
        return result;
      };
      const concurrency = options.orchestration.executionConcurrency;
      return concurrency ? concurrency.run(request.definitionId, run, execution.signal) : run();
    },
    onError: options.onError,
  });
  return { handlers, worker, prepareFixedWork,
    prepareShadow: (generation: RuntimeConfigGeneration, key: {
      readonly requestId: string; readonly runId: string; readonly event: ReviewEvent; readonly signal: AbortSignal;
    }) => prepareFixedWork(generation, { ...key, workspaceId: key.event.workspaceId }),
  };
}
