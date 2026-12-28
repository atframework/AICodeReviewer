import { createHintSkillSelector, createSkillSummarizer, SKILL_SUMMARY_PROMPT_VERSION } from "@aicr/plugin-policy-skills";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import type { SkillSummaryRetention } from "@aicr/plugin-sdk/skills";
import { parseSkillResources, type AgentResourceManager, type ReviewPipelineOptions, type WorkspaceSkillSummaryManager } from "@aicr/review";
import { redactSecrets, withLeaseHeartbeat, type BackgroundBudgetLedger, type EffectiveWorkspacePlatformConfig, type ModelCapacityLedger } from "@aicr/runtime";

import type { BackgroundReplies } from "./background-replies.js";
import { BACKGROUND_MODEL_DEFERRED, createBudgetedBackgroundModel, type BackgroundModelPrice } from "./budgeted-model.js";
import { publicationTarget } from "./knowledge-scopes.js";

const TOPIC = "skills.refresh_summaries";
const INVENTORY = "skill_summary_publication";
const REFRESH_PROOF = "skill_summary_refresh_proof";
const JOB_WINDOW_MS = 30 * 60_000;
const RETRY_MS = 60 * 60_000;
const AUTHOR_CATALOG_SCOPE = ":skill-author:";
const TOOLS: ReadonlySet<string> = new Set(Object.values(BuiltinTool));

interface RefreshJob {
  readonly modelRevision?: string | undefined;
  readonly workspaceUid: WorkspaceUid;
  readonly revisions: RevisionSet;
  readonly snapshotId: string;
  readonly revision: string;
  readonly binding: string;
  readonly ref: string;
  readonly profile: string;
}

interface SummaryInventory {
  readonly publication: number;
  readonly entries: Readonly<Record<string, { readonly version: string; readonly generation: number }>>;
}

type SelectionInput = Parameters<NonNullable<ReviewPipelineOptions["skillSelection"]>["snapshot"]>[0];

export function configureSkillSummaryRefresh(input: {
  readonly resolveConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly modelRevision?: (workspace: WorkspaceUid) => string | undefined;
  readonly isAuthorized: (workspace: WorkspaceId) => boolean;
  readonly resources: AgentResourceManager;
  readonly summaries: WorkspaceSkillSummaryManager;
  readonly retentionBackends?: readonly SkillSummaryRetention[];
  readonly bindingDigest: (revisions: RevisionSet, call: Call) => string;
  readonly source: RevisionSource;
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly modelProvider: ModelProvider;
  readonly refreshConfig?: () => Promise<void>;
  readonly backgroundReplies?: BackgroundReplies;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly modelPrice: BackgroundModelPrice;
  readonly now: () => number;
}): {
  schedule: NonNullable<ReviewPipelineOptions["scheduleSkillRefresh"]>;
  selection: NonNullable<ReviewPipelineOptions["skillSelection"]>;
  processNext(holderId: string, call: Call): Promise<{ readonly processed: boolean }>;
} {
  const keyFor = (binding: string) => ({ collection: INVENTORY, key: binding });
  function resolvePolicy(workspaceUid: string) {
    const config = input.resolveConfig(workspaceUid);
    if (!config) return undefined;
    const summary = config.skills.summary_generation;
    const ref = summary.trusted_ref ?? config.knowledge.trusted_integration_ref;
    // Do not generate new paid summaries when skill routing is disabled or model_routing_ratio is 0% (skill-summary-lifecycle.md).
    const routingActive = config.skills.routing_enabled && config.skills.model_routing_ratio > 0;
    return {
      config, ref, model: summary.enabled && routingActive ? summary.model_chain : undefined,
      profile: digestStructured([summary, ref, config.language, config.agent_resources, SKILL_SUMMARY_PROMPT_VERSION]),
    };
  }

  async function prepareSelection({ run, resourceSnapshotId, role, paths, candidates }: SelectionInput, call: Call) {
    const policy = resolvePolicy(run.workspaceUid);
    const modelBinding = policy?.config.skills.routing_chain;
    if (!policy?.config.skills.routing_enabled || !modelBinding || !resourceSnapshotId || !candidates.length ||
        !input.isAuthorized(call.scope.workspaceId)) return undefined;
    const { manifest: { revocationSeq } } = await input.resources.readSnapshot({
      workspaceUid: run.workspaceUid, manifestId: resourceSnapshotId,
    }, call);
    const scopeUid = input.bindingDigest(run.revisions, call);
    const inventory = policy.model ? await input.stateStore.read<SummaryInventory>(keyFor(scopeUid), call) : undefined;
    const catalog = [];
    const used = [];
    for (const { candidate, skill } of candidates) {
      const entry = inventory?.value.entries[skill.id];
      const hints = entry?.version === digestStructured([skill.digest, policy.profile, revocationSeq])
        ? await input.summaries.readActiveSummary({
            workspaceUid: run.workspaceUid, scopeUid, skillUid: skill.id, expectedSourceGen: entry.generation,
          }, call)
        : null;
      if (hints) used.push(hints);
      catalog.push(hints ? {
        ...candidate, preview: JSON.stringify({
          author: skill.author, generated: hints.hints.summary,
          applicable: hints.hints.applicableConditions, excluded: hints.hints.nonApplicableConditions,
        }),
      } : candidate);
    }
    if (redactSecrets(JSON.stringify(catalog)).classes.length) return undefined;
    const task = JSON.stringify({ role, changedPaths: paths.slice(0, 128) });
    if (Buffer.byteLength(task) + Buffer.byteLength(JSON.stringify(catalog)) > 48 * 1024) return undefined;
    // Persist only the fingerprint. The selector can use hints later only while every version still matches.
    const fingerprint = digestStructured([modelBinding, policy.profile, scopeUid, revocationSeq, task, catalog,
      used.map(({ skillUid, sourceGeneration, summaryGeneration }) => [skillUid, sourceGeneration, summaryGeneration])]);
    return { modelBinding, task, catalog, used, fingerprint };
  }

  return {
    selection: {
      async assertAccess(scope, call) {
        const workspaceUid = (call.scope.workspaceUid ?? call.scope.workspaceId) as WorkspaceUid;
        if (!input.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
        const marker = scope.lastIndexOf(AUTHOR_CATALOG_SCOPE);
        if (!scope.startsWith(`timeline:${workspaceUid}:`)) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
        const manifestId = marker < 0 ? await input.summaries.assertDisclosure(scope, call) : scope.slice(marker + AUTHOR_CATALOG_SCOPE.length);
        if (manifestId !== undefined) await input.resources.readSnapshot({ workspaceUid, manifestId }, call);
      },
      async snapshot(study, call) { return (await prepareSelection(study, call))?.fingerprint; },
      async select(study, call) {
        const prepared = await prepareSelection(study, call);
        if (!prepared || (study.expectedFingerprint && prepared.fingerprint !== study.expectedFingerprint)) return { aliases: [] };
        const { modelBinding, task, catalog, used } = prepared;
        const { run, send } = study;
        try {
          const scope = used.length ? await input.summaries.registerDisclosure(run.runId, used, call, study.resourceSnapshotId) :
            `timeline:${run.workspaceUid}:${run.runId}${AUTHOR_CATALOG_SCOPE}${study.resourceSnapshotId!}`;
          const selector = createHintSkillSelector({ modelBinding, readTask: async () => task, model: {
            complete: (request) => send(request, scope),
          } });
          const result = await selector.match({
            taskRef: { id: run.runId, kind: "skill_selection", scope, digest: digestStructured(task), byteLength: Buffer.byteLength(task), mediaType: "application/json" },
            catalog,
          }, call);
          return { aliases: result.map(({ id }) => id), scope };
        } catch (error) {
          call.signal.throwIfAborted();
          if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Conflict ||
              error.messageKey === BACKGROUND_MODEL_DEFERRED)) throw error;
          return { aliases: [] };
        }
      },
    },
    async schedule(run, call) {
      const policy = resolvePolicy(run.workspaceUid);
      const snapshot = run.resourceSnapshot;
      if (!snapshot || !policy) return [];
      const pin = snapshot.manifest.pins[0];
      if (!pin || pin.repository !== run.revisions.repositoryId || (policy.model && snapshot.gaps?.length)) return [];
      const binding = input.bindingDigest(run.revisions, call);
      if (!policy.model && !(await input.stateStore.read(keyFor(binding), call))) return [];
      return [{
        key: `skill-summary:${run.runId}`, topic: TOPIC, priority: -10, dueAt: input.now(),
        payload: {
          workspaceUid: run.workspaceUid, revisions: run.revisions, snapshotId: snapshot.manifest.id, revision: pin.version, binding,
          ref: policy.ref, profile: policy.profile, modelRevision: run.modelBindingsRevision,
        } satisfies RefreshJob,
      }];
    },
    async processNext(holderId, systemCall) {
      const { workspaceUid: _workspaceUid, ...schedulerScope } = systemCall.scope;
      const lease = await input.queue.claim({ holderId, ttlMs: JOB_WINDOW_MS, allWorkspaces: true, topics: [TOPIC] }, { ...systemCall, scope: schedulerScope });
      if (!lease) return { processed: false };
      const job = lease.job.payload as RefreshJob;
      const identity = { leaseId: lease.leaseId, fence: lease.fence };
      const signal = AbortSignal.timeout(JOB_WINDOW_MS - 30_000);
      const baseCall: Call = {
        ...systemCall, fence: lease.fence, signal, deadlineMs: lease.expiresAt - 30_000,
        scope: { ...systemCall.scope, workspaceUid: job.workspaceUid, workspaceId: job.workspaceUid as string as WorkspaceId, signal,
          deadlineMs: lease.expiresAt - 30_000 },
        queueLease: { ...identity, holderId, jobId: lease.job.jobId },
      };
      return withLeaseHeartbeat({ queue: input.queue, lease, ttlMs: JOB_WINDOW_MS, call: baseCall, now: input.now }, async (call) => {
        try {
          const policy = resolvePolicy(job.workspaceUid);
          if (!policy || policy.profile !== job.profile || policy.ref !== job.ref || !input.isAuthorized(call.scope.workspaceId) ||
              input.bindingDigest(job.revisions, call) !== job.binding) {
            await input.queue.deadLetter({ ...identity, reasonCode: "skill_summary_binding_changed" }, call);
            return { processed: true };
          }
          const resource = { workspaceUid: job.workspaceUid, manifestId: job.snapshotId };
          const snapshot = await input.resources.readSnapshot(resource, call);
          const rows = (await input.resources.loadAssets({ ...resource, kinds: ["skill", "skill_policy"] }, call))
            .filter(({ asset }) => asset.id.startsWith("skill:") || asset.id.startsWith("skill_policy:"));
          const resolveAuthority = async (scope: Call) => {
            const latest = await input.source.resolve({
              repo: job.revisions.repositoryId,
              target: {
                ...publicationTarget(job.revisions.kind, policy.ref, policy.config.skills.summary_generation.trusted_ref),
                ...(job.revisions.repositoryPath ? { subpath: job.revisions.repositoryPath } : {}),
              },
            }, scope);
            if (latest.kind !== job.revisions.kind || latest.headRevision.startsWith("@=") || !input.isAuthorized(scope.scope.workspaceId) ||
                input.bindingDigest(latest, scope) !== job.binding || resolvePolicy(job.workspaceUid)?.profile !== job.profile) {
              throw createSdkError(ErrorCode.Denied, "errors.skill_summary_source_denied");
            }
            await input.resources.assertSnapshotAccess(snapshot, job.workspaceUid, scope);
            return latest.headRevision;
          };
          if (policy.model) {
            const authoritative = await resolveAuthority(call);
            if (job.revision !== authoritative || rows.some(({ asset }) => asset.revision !== authoritative)) {
              await input.queue.ack(identity, call);
              return { processed: true };
            }
          }
          const proofKey = { collection: REFRESH_PROOF, key: digestStructured([job.binding, job.profile, job.revision, snapshot.manifest.revocationSeq]) };
          const proof = await input.stateStore.read<{ readonly holder: string; readonly until: number; readonly completed?: boolean }>(proofKey, call);
          if (proof?.value.completed) {
            await input.queue.ack(identity, call);
            return { processed: true };
          }
          if (proof && proof.value.holder !== lease.leaseId && proof.value.until > input.now()) {
            await input.queue.retry({ ...identity, nextDueAt: proof.value.until, reasonCode: "skill_summary_refresh_running" }, call);
            return { processed: true };
          }
          await input.stateStore.commit({
            preconditions: [{ ...proofKey, expectedVersion: proof?.version ?? null }],
            mutations: [{ ...proofKey, op: "put", value: { holder: lease.leaseId, until: call.deadlineMs } }],
          }, call);
          const { skills, invalid, bodies: sourceBodies } = parseSkillResources(rows, TOOLS);
          // A failed parse temporarily disables publication for this inventory. Do not
          // mistake a partial or invalid catalogue for a deletion of all its entries.
          if (policy.model && invalid.length) throw createSdkError(ErrorCode.InvalidContract, "errors.skill_summary_inventory_incomplete");
          const authorized = policy.model ? skills.filter(({ invocation }) => invocation.allowModelAuto) : [];
          const key = keyFor(job.binding);
          const old = await input.stateStore.read<SummaryInventory>(key, call);
          const publication = (old?.value.publication ?? 0) + 1;
          const entries = Object.fromEntries(authorized.map((skill) => {
            const version = digestStructured([skill.digest, policy.profile, snapshot.manifest.revocationSeq]);
            const previous = old?.value.entries[skill.id];
            return [skill.id, previous?.version === version ? previous : { version, generation: publication }];
          }));
          if (digestStructured(entries) !== digestStructured(old?.value.entries ?? {})) {
            if (policy.model && await resolveAuthority(call) !== job.revision) {
              await input.queue.ack(identity, call);
              return { processed: true };
            }
            for (const [skillUid, previous] of Object.entries(old?.value.entries ?? {})) {
              if (entries[skillUid]?.generation === previous.generation) continue;
              await input.summaries.revokeAndPurge({
                workspaceUid: job.workspaceUid, scopeUid: job.binding, skillUid, revokedUpToSourceGen: previous.generation,
                retentionBackends: input.retentionBackends ?? [],
              }, call);
            }
            await input.stateStore.commit({
              preconditions: [{ ...key, expectedVersion: old?.version ?? null }],
              mutations: [{ ...key, op: "put", value: { entries, publication } satisfies SummaryInventory }],
            }, call);
          }
          if (policy.model) {
            const bodies = new Map(rows.map(({ asset, content }) => [asset.blobVersion, { asset, content }]));
            const summarizer = createSkillSummarizer({
              model: createBudgetedBackgroundModel({ ...input, workspaceUid: job.workspaceUid, purpose: "maintenance", config: policy.config.background_budget, workspaceConfig: policy.config,
                async beforeSend(scope) {
                  if (input.modelRevision?.(job.workspaceUid) !== job.modelRevision || await resolveAuthority(scope) !== job.revision) {
                    throw createSdkError(ErrorCode.Denied, "errors.skill_summary_source_denied");
                  }
                },
              }),
              async readBody({ id }, scopedCall) {
                await input.stateStore.commit({ preconditions: [], mutations: [] }, scopedCall);
                const body = bodies.get(id);
                if (!body) throw createSdkError(ErrorCode.Denied, "errors.skill_summary_source_denied");
                return body.content;
              },
            });
            for (const skill of authorized) {
              call.signal.throwIfAborted();
              const entry = entries[skill.id]!;
              if (await input.summaries.readActiveSummary({
                workspaceUid: job.workspaceUid, scopeUid: job.binding, skillUid: skill.id, expectedSourceGen: entry.generation,
              }, call)) continue;
              const body = bodies.get(skill.bodyRef)!;
              if (redactSecrets(body.content).classes.length) continue;
              const bodyRef = { id: skill.bodyRef, kind: "skill_body", digest: body.asset.digest, byteLength: body.asset.byteLength,
                mediaType: "text/markdown", scope: `resources:${encodeURIComponent(job.workspaceUid)}:${encodeURIComponent(job.revisions.repositoryId)}` };
              const hints = await summarizer.generate({
                workspaceUid: job.workspaceUid, skillId: skill.id, sourceVersion: entry.version, locale: policy.config.language,
                author: skill.author, bodyRef, modelBinding: policy.model,
              }, call);
              if (await resolveAuthority(call) !== body.asset.revision) break;
              if (redactSecrets(JSON.stringify(hints)).classes.length) continue;
              await input.summaries.publishSummary({
                workspaceUid: job.workspaceUid, scopeUid: job.binding, skill, bodyMarkdown: sourceBodies.get(skill.id) ?? "",
                locale: policy.config.language, sourceGeneration: entry.generation, hints,
              }, call);
            }
          }
          await input.stateStore.commit({
            preconditions: [{ ...proofKey, expectedVersion: (proof?.version ?? 0) + 1 }],
            mutations: [{ ...proofKey, op: "put", value: { holder: lease.leaseId, until: input.now(), completed: true } }],
          }, call);
          await input.queue.ack(identity, call);
        } catch (error) {
          if (call.signal.aborted || (error instanceof SdkError && error.code === ErrorCode.LostLease)) return { processed: true };
          const reasonCode = error instanceof SdkError ? error.messageKey : "errors.skill_summary_refresh_failed";
          const denied = error instanceof SdkError && error.code === ErrorCode.Denied;
          if (denied || (lease.job.attempts >= 6 && reasonCode !== BACKGROUND_MODEL_DEFERRED)) {
            await input.queue.deadLetter({ ...identity, reasonCode }, call);
          } else await input.queue.retry({ ...identity, nextDueAt: input.now() + RETRY_MS, reasonCode }, call);
        }
        return { processed: true };
      });
    },
  };
}
