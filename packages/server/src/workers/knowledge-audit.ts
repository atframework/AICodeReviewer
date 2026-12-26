import { buildKnowledgeScopeKey, computeAuditCoverageMetrics, PeriodicPartitionedAuditScheduler, type AuditSourceSlice, type AuditSourceUnit } from "@aicr/knowledge";
import { AUDIT_EXTRACTOR_VERSION, AUDIT_MAX_SOURCE_BYTES, createLlmWikiJudge, extractWikiAuditObligations, type LlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_AGENT_RESOURCES_LIMITS, type SourcePin } from "@aicr/plugin-sdk/agent-resources";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { redactSecrets, resolveBackgroundBudgetPolicy, withLeaseHeartbeat, type BackgroundBudgetLedger, type EffectiveWorkspacePlatformConfig, type ModelCapacityLedger } from "@aicr/runtime";

import { compareLabels, progress, type EvaluationSample } from "./chain-evaluation.js";
import type { BackgroundReplies } from "./background-replies.js";
import { BACKGROUND_MODEL_DEFERRED, createBudgetedBackgroundModel, type BackgroundModelPrice } from "./budgeted-model.js";
import { auditSourceSlices } from "./knowledge-audit-slices.js";

const SCHEDULE = "knowledge_audit_schedule";
const TOPIC = "knowledge.audit";
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const LEASE_MS = 180_000;
const MAX_REVIEW_AUDIT_PATHS = 24;
const MAX_EVALUATION_PATCH_BYTES = 8 * 1024 * 1024;
const textSource = /(?:\.(?:c|cc|cpp|cs|css|go|h|hpp|html|java|js|json|jsx|kt|lua|md|mjs|proto|py|rb|rs|sql|toml|ts|tsx|xml|yaml|yml)|(?:^|\/)(?:Makefile|Dockerfile))$/u;
const excludedSegment = /(?:^|\/)(?:\.git|\.svn|\.p4|node_modules|vendor|dist|build|coverage)(?:\/|$)/u;

export function isAuditSourcePath(path: string): boolean {
  return textSource.test(path) && !excludedSegment.test(path);
}

export async function readEvaluationPatchKey(source: RevisionSource, readBody: AuditSourceInput["readBody"],
  revisions: RevisionSet, call: Call): Promise<string | undefined> {
  const base = revisions.diffBaseRevision ?? revisions.baseRevision;
  if (!base || revisions.isFork) return undefined;
  const patch = await source.diff({ repo: revisions.repositoryId,
    ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    base, head: revisions.headRevision, limit: { currency: "USD", maxBytes: MAX_EVALUATION_PATCH_BYTES },
  }, call);
  const body = readBody(patch.id);
  if (body && body.byteLength === patch.byteLength && body.byteLength > 0 && body.byteLength < MAX_EVALUATION_PATCH_BYTES) return patch.digest;
  return undefined;
}

interface AuditSourceInput {
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly revisions: RevisionSet;
  readonly path: string;
  readonly scope: string;
}

async function loadPinnedAuditFile(input: Omit<AuditSourceInput, "scope">, call: Call) {
  const { revisions, path } = input;
  const source = await input.source.readRange({
    repo: revisions.repositoryId, ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    path, revision: revisions.headRevision,
  }, call);
  const body = input.readBody(source.id);
  if (!body || source.revision !== revisions.headRevision || source.path !== path) return undefined;
  return { source, body };
}

type AuditFile = Awaited<ReturnType<typeof loadPinnedAuditFile>>;

function checkedAuditText(file: AuditFile, scope: string, slice?: AuditSourceSlice) {
  if (!file || (slice && (slice.byteStart < 0 || slice.byteEnd <= slice.byteStart || slice.byteEnd > file.body.length))) {
    return { state: "pending" } as const;
  }
  const body = slice ? file.body.subarray(slice.byteStart, slice.byteEnd) : file.body;
  if (body.includes(0) || body.byteLength > AUDIT_MAX_SOURCE_BYTES) return { state: "pending" } as const;
  const decoded = body.toString("utf8");
  // An ending newline in a slice terminates the last owned line. The next line belongs to another unit.
  const text = slice ? decoded.replace(/\r?\n$/u, "") : decoded;
  if (redactSecrets(text).classes.length) return { state: "blocked_denied" } as const;
  const range = slice ? { unit: "lines" as const, start: slice.firstLine, end: slice.firstLine + text.split(/\r?\n/u).length - 1 } : undefined;
  return { state: "available", source: { ...file.source, scope, ...(range ? { range } : {}) }, text } as const;
}

export async function readKnowledgeAuditSource(input: AuditSourceInput, call: Call) {
  return checkedAuditText(await loadPinnedAuditFile(input, call), input.scope);
}

export async function selectReviewAuditSource(input: {
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly revisions: RevisionSet;
  readonly paths: readonly string[];
  readonly scope: string;
}, call: Call) {
  const { revisions, scope } = input;
  const revision = revisions.baseRevision;
  const paths = [...new Set(input.paths.filter(isAuditSourcePath))].sort().slice(0, MAX_REVIEW_AUDIT_PATHS);
  if (!revision || revision.startsWith("@=") || !paths.length) return undefined;
  const proof = digestStructured([revisions.repositoryId, revision, revisions.viewDigest, scope]);
  const pin: SourcePin = {
    binding: "primary-vcs", repository: revisions.repositoryId, kind: revisions.kind, version: revision, viewDigest: revisions.viewDigest,
    ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    proof: { id: proof, kind: "review_audit_pin", digest: proof, scope, revision, byteLength: 0, mediaType: "application/json" },
  };
  const files = await input.source.statMany({ pin, paths, limit: { currency: "USD", maxCalls: MAX_REVIEW_AUDIT_PATHS } }, call);
  const file = files.find((item) => item.state === "ok" && item.value.type === "file" &&
    item.value.size !== undefined && item.value.size <= AUDIT_MAX_SOURCE_BYTES);
  if (file?.state !== "ok") return undefined;
  const evidence = await readKnowledgeAuditSource({ ...input, revisions: { ...revisions, headRevision: revision }, path: file.value.path }, call);
  return evidence.state === "available" ? evidence : undefined;
}

export interface AuditRepository {
  readonly workspaceUid: WorkspaceUid;
  readonly repo: string;
  readonly kind: RevisionSet["kind"];
}

interface Schedule {
  readonly nextAt: number;
  readonly pending?: string;
  readonly cycle?: { readonly id: string; readonly revisions: RevisionSet; readonly binding: string; readonly profile: string };
}

interface AuditJob extends AuditRepository {
  readonly modelRevision?: string | undefined;
  readonly shadow?: {
    readonly unit: AuditSourceUnit;
    readonly revisions: RevisionSet;
    readonly binding: string;
    readonly revision?: string | undefined;
    readonly scope: string;
    readonly labels: readonly string[];
    readonly expiresAt: number;
  };
  readonly key: string;
}

const scheduleKey = ({ workspaceUid, repo }: AuditRepository) => ({ collection: SCHEDULE, key: `${encodeURIComponent(workspaceUid)}:${encodeURIComponent(repo)}` });

export function configureKnowledgeAudit(input: {
  readonly repositories: readonly AuditRepository[];
  readonly resolveConfig: (workspaceUid: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly stateStore: StateStore;
  readonly queue: Queue;
  readonly source: RevisionSource;
  readonly bindingDigest: (revisions: RevisionSet, call: Call) => string;
  readonly isAuthorized: (workspace: WorkspaceId) => boolean;
  readonly readBody: (bodyRef: string) => Buffer | undefined;
  readonly wiki: LlmWikiBundle;
  readonly budgetLedger: BackgroundBudgetLedger;
  readonly modelCapacity: ModelCapacityLedger;
  readonly modelProvider: ModelProvider;
  readonly refreshConfig?: () => Promise<void>;
  readonly backgroundReplies?: BackgroundReplies;
  readonly modelPrice: BackgroundModelPrice;
  readonly modelRevision?: (workspace: WorkspaceUid) => string | undefined;
  readonly now: () => number;
}) {
  const scheduler = new PeriodicPartitionedAuditScheduler(input.stateStore, input.now);
  const policyFor = (repo: AuditRepository) => input.resolveConfig(repo.workspaceUid);
  const scopeCall = (repo: AuditRepository, call: Call): Call => ({
    ...call, scope: { ...call.scope, workspaceUid: repo.workspaceUid, workspaceId: repo.workspaceUid as unknown as WorkspaceId },
  });

  async function currentRevision(repo: AuditRepository, policy: EffectiveWorkspacePlatformConfig, call: Call) {
    const target = repo.kind === "git" ? { head: policy.knowledge.trusted_integration_ref }
      : repo.kind === "svn" ? { head: "HEAD" } : { latestSubmitted: true };
    const revisions = await input.source.resolve({ repo: repo.repo, target }, call);
    if (revisions.kind !== repo.kind || revisions.headRevision.startsWith("@=")) {
      throw createSdkError(ErrorCode.Denied, "errors.audit_trusted_revision_required");
    }
    return revisions;
  }

  async function enumerate(repo: AuditRepository, revisions: RevisionSet, scope: string, maxFileReadBytes: number, call: Call) {
    const version = revisions.headRevision;
    const proof = digestStructured([scope, revisions.viewDigest, version]);
    const pin: SourcePin = {
      binding: "primary-vcs", repository: repo.repo, version, viewDigest: revisions.viewDigest, kind: revisions.kind,
      ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
      proof: { id: proof, kind: "audit_pin", digest: proof, byteLength: 0, scope, revision: version, mediaType: "application/json" },
    };
    const units: AuditSourceUnit[] = [];
    const seenPaths = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let bytes = 0;
    do {
      call.signal.throwIfAborted();
      const page = await input.source.listTree({
        pin, root: ".", ...(cursor ? { cursor } : {}), limit: { currency: "USD", maxCalls: DEFAULT_AGENT_RESOURCES_LIMITS.page_size },
      }, call);
      if (page.snapshot !== version || (page.truncated && !page.next)) throw createSdkError(ErrorCode.Conflict, "errors.audit_tree_incomplete");
      for (const file of page.items) {
        if (file.type !== "file" || !isAuditSourcePath(file.path) || seenPaths.has(file.path)) continue;
        seenPaths.add(file.path);
        const common = { module: file.path.includes("/") ? file.path.split("/")[0]! : ".",
          path: file.path, revision: version, contentDigest: digestStructured([version, file.objectId]) };
        const size = file.size ?? 0;
        let sliced = false;
        if (size > AUDIT_MAX_SOURCE_BYTES && size <= maxFileReadBytes) {
          try {
            const loaded = await loadPinnedAuditFile({ source: input.source, readBody: input.readBody, revisions, path: file.path }, call);
            if (loaded?.body.length && loaded.body.length <= maxFileReadBytes && !loaded.body.includes(0)) {
              const slices = auditSourceSlices(loaded.body, AUDIT_MAX_SOURCE_BYTES);
              for (const { slice, bytes: ownedBytes } of slices) {
                units.push({ ...common, unitId: digestStructured([version, file.path, file.objectId, slice]), bytes: ownedBytes, slice });
              }
              bytes += loaded.body.length;
              sliced = true;
            }
          } catch (error) {
            call.signal.throwIfAborted();
            if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
          }
        }
        if (!sliced) {
          units.push({ ...common, unitId: digestStructured([version, file.path, file.objectId]), bytes: size });
          bytes += size;
        }
      }
      if (units.length > DEFAULT_AGENT_RESOURCES_LIMITS.max_entries || bytes > DEFAULT_AGENT_RESOURCES_LIMITS.max_bytes) {
        throw createSdkError(ErrorCode.QuotaExceeded, "errors.audit_tree_budget_exceeded");
      }
      cursor = page.next;
      if (cursor && cursors.has(cursor)) throw createSdkError(ErrorCode.Conflict, "errors.resource_tree_cursor_repeated");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return units;
  }

  async function evaluateExtraction(job: AuditJob, config: EffectiveWorkspacePlatformConfig, call: Call) {
    const data = job.shadow;
    const policy = config.knowledge.periodic_audit;
    if (!data || !policy.enabled || !policy.eval_candidates.length || !policy.extractor_chain || data.expiresAt <= input.now()) return;
    const { unit, revisions, binding, scope, labels } = data;
    const bindingRevision = () => input.modelRevision?.(job.workspaceUid);
    const beforeSend = (current: Call) => {
      if (!input.isAuthorized(current.scope.workspaceId) || input.bindingDigest(revisions, current) !== binding ||
          bindingRevision() !== data.revision) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
    };
    beforeSend(call);
    const file = await loadPinnedAuditFile({ ...input, revisions, path: unit.path }, call);
    if (!file || file.body.length > policy.max_file_read_bytes || redactSecrets(file.body.toString("utf8")).classes.length) return;
    const evidence = checkedAuditText(file, scope, unit.slice);
    if (evidence.state !== "available") return;
    const sample: EvaluationSample = { dimension: "knowledge_extraction", role: "extractor", sampleId: job.key };
    const model = createBudgetedBackgroundModel({ ...input, sample, workspaceUid: job.workspaceUid, purpose: "evaluation",
      config: config.background_budget, workspaceConfig: config, beforeSend, bindingRevision });
    const checks = await extractWikiAuditObligations({ model, modelRef: policy.extractor_chain, source: evidence.source, text: evidence.text }, call);
    const first = unit.slice?.firstOwnedLine;
    const ids = checks.filter((check) => first === undefined || check.sourceRefs.some(({ range }) =>
      range?.unit === "lines" && range.end >= first)).map((check) => digestStructured(check.expectedFact?.trim() ?? ""));
    // Only facts independently verified in the pinned wiki are labels. New
    // potential facts remain unjudged and cannot be counted as false positives.
    const known = new Set(labels);
    await progress(input.stateStore, sample, { completed: true, ...(known.size ? {
      comparison: compareLabels(labels, ids.filter((id) => known.has(id)), ids.filter((id) => !known.has(id)).length),
    } : {}) }, call);
  }

  async function inspect(
    job: AuditJob, cycleId: string, policy: EffectiveWorkspacePlatformConfig, revisions: RevisionSet, binding: string, scope: string, unit: AuditSourceUnit, call: Call,
    readSource: (unit: AuditSourceUnit) => Promise<ReturnType<typeof checkedAuditText>>,
  ) {
    function authorize(scope: Call) {
      if (!input.isAuthorized(scope.scope.workspaceId) || input.bindingDigest(revisions, scope) !== binding ||
          job.modelRevision !== input.modelRevision?.(job.workspaceUid)) {
        throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      }
    }
    authorize(call);
    const empty = { obligationsChecked: 0, obligationsTotal: 0, allMissingCount: 0, requiresPaidModel: false };
    const { extractor_chain: extractor } = policy.knowledge.periodic_audit;
    const judgeBinding = policy.knowledge.maintenance_chain;
    const model = extractor && judgeBinding ? createBudgetedBackgroundModel({
      ...input, workspaceUid: job.workspaceUid, purpose: "maintenance", config: policy.background_budget, workspaceConfig: policy, beforeSend: authorize,
    }) : undefined;
    const budget = model ? await input.budgetLedger.getSnapshot(job.workspaceUid, resolveBackgroundBudgetPolicy(policy.background_budget), call) : undefined;
    if (!model || !extractor || !judgeBinding || !budget?.availableForPurposeMicros.maintenance || !policy.background_budget.concurrency_ratio) {
      let sourceChecked = false;
      if (policy.knowledge.periodic_audit.run_free_checks_on_zero_budget) {
        const pin: SourcePin = {
          binding: "primary-vcs", repository: job.repo, kind: revisions.kind, version: unit.revision, viewDigest: revisions.viewDigest,
          ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
          proof: { id: unit.unitId, kind: "audit_unit", digest: unit.contentDigest, scope, byteLength: unit.bytes, mediaType: "application/octet-stream" },
        };
        const [file] = await input.source.statMany({ pin, paths: [unit.path], limit: { currency: "USD", maxCalls: 1 } }, call);
        sourceChecked = file?.state === "ok" && file.value.type === "file" &&
          digestStructured([revisions.headRevision, file.value.objectId]) === unit.contentDigest;
      }
      return { ...empty, sourceChecked, state: model ? "blocked_budget" as const : "pending" as const };
    }
    if (unit.bytes > AUDIT_MAX_SOURCE_BYTES) return { ...empty, state: "pending" as const };
    const evidence = await readSource(unit);
    if (evidence.state !== "available") return { ...empty, state: evidence.state };
    const { text, source } = evidence;
    const extracted = await extractWikiAuditObligations({ model, modelRef: extractor, source, text }, call);
    const firstOwnedLine = unit.slice?.firstOwnedLine;
    const obligations = firstOwnedLine === undefined ? extracted :
      extracted.filter(({ sourceRefs }) => sourceRefs.some(({ range }) => range?.unit === "lines" && range.end >= firstOwnedLine));
    if (!obligations.length && !policy.knowledge.periodic_audit.eval_candidates.length) return { ...empty, sourceChecked: true };

    // Extraction finishes before reading Wiki so a missing entry cannot
    // suppress its own check. Exact matches are already verified.
    const existing = await input.wiki.findBySourcePath(scope, unit.path, call);
    const facts = new Set(existing.map(({ fact }) => fact.trim()));
    if (policy.knowledge.periodic_audit.eval_candidates.length) {
      // The queue carries only a pin and label digests. Re-read under current
      // authorization. A deferred trial never stalls the maintenance cycle.
      const key = digestStructured(["extract-shadow", binding, unit.unitId, unit.contentDigest, cycleId]);
      const verified = obligations.flatMap(({ expectedFact }) =>
        expectedFact && facts.has(expectedFact.trim()) ? [digestStructured(expectedFact.trim())] : []);
      const payload: AuditJob = { ...job, key, shadow: { unit, revisions, binding, scope, revision: input.modelRevision?.(job.workspaceUid),
        expiresAt: input.now() + policy.knowledge.periodic_audit.cycle_days * DAY_MS,
        labels: [...new Set(verified)] } };
      await input.stateStore.commit({ preconditions: [], mutations: [], outbox: [
        { topic: TOPIC, key, dueAt: input.now(), priority: -40, payload },
      ] }, call);
    }
    const missing = new Map(obligations.filter(({ expectedFact }) => !facts.has(expectedFact ?? "")).map((check) => [check.id, check]));
    if (!missing.size) return { ...empty, sourceChecked: true, obligationsTotal: obligations.length, obligationsChecked: obligations.length };
    const judge = createLlmWikiJudge({ provider: model, modelRef: judgeBinding, scope, purpose: "formal", patch: text });
    const decisions = await judge.evaluateDelta({ obligations: [...missing.values()], entries: existing }, call);
    let gaps = 0;
    for (const decision of decisions) {
      const candidate = decision.proposedEntry;
      const supported = decision.citations[0] ? missing.get(decision.citations[0].id) : undefined;
      if (!candidate || !supported || supported.expectedFact !== candidate.fact || redactSecrets(`${candidate.title}\n${candidate.fact}`).classes.length) continue;
      const latest = await currentRevision(job, policy, call);
      if (latest.headRevision !== revisions.headRevision || input.bindingDigest(latest, call) !== binding) break;
      const prior = await input.wiki.store.readLatest({ scope, id: candidate.id }, call);
      if (decision.action === "add" && prior?.status === "active") continue;
      const entry = { ...candidate, createdAt: latest.headTimestampMs ?? input.now() };
      authorize(call);
      await input.wiki.store.commit({
        operationId: digestStructured(["audit-knowledge", scope, supported.id, entry.id]),
        expectedVersion: prior?.version ?? null, inputDigest: digestStructured(entry), payload: entry,
      }, call);
      const snapshot = await input.wiki.retriever.pin({ scope, revision: revisions.headRevision }, call);
      const confirmed = await input.wiki.inspection.probe({ snapshot, exactEntryId: entry.id, obligationId: supported.id, query: supported.question }, call);
      if (confirmed.state === "present") {
        if (decision.action === "add") gaps += 1;
        missing.delete(supported.id);
      }
    }
    return {
      ...empty, sourceChecked: true, obligationsChecked: obligations.length - missing.size, obligationsTotal: obligations.length, allMissingCount: gaps,
      ...(missing.size ? { state: "pending" as const } : {}),
    };
  }

  async function finish(job: AuditJob, call: Call, cycle?: Schedule["cycle"], dueAt?: number) {
    const key = scheduleKey(job);
    const current = await input.stateStore.read<Schedule>(key, call);
    if (current?.value.pending !== job.key) return;
    await input.stateStore.commit({
      preconditions: [{ ...key, expectedVersion: current.version }],
      mutations: [{ ...key, op: "put", value: { nextAt: dueAt ?? current.value.nextAt, ...(cycle ? { cycle } : current.value.cycle ? { cycle: current.value.cycle } : {}) } satisfies Schedule }],
    }, call);
  }

  return {
    async enqueueDue(call: Call) {
      for (const repo of input.repositories) {
        const policy = policyFor(repo)?.knowledge.periodic_audit;
        if (!policy?.enabled || !input.isAuthorized(repo.workspaceUid as unknown as WorkspaceId)) continue;
        const scoped = scopeCall(repo, call);
        const now = input.now();
        const key = scheduleKey(repo);
        const row = await input.stateStore.read<Schedule>(key, scoped);
        if (row?.value.pending || (row && row.value.nextAt > now)) continue;
        const job = { ...repo, modelRevision: input.modelRevision?.(repo.workspaceUid), key: digestStructured([key.key, row?.version ?? 0, now]) };
        try {
          await input.stateStore.commit({
            preconditions: [{ ...key, expectedVersion: row?.version ?? null }],
            mutations: [{ ...key, op: "put", value: {
              ...row?.value, nextAt: now + policy.interval_minutes * MINUTE_MS, pending: job.key,
            } satisfies Schedule }],
            outbox: [{ key: job.key, topic: TOPIC, dueAt: now, priority: -30, payload: job }],
          }, scoped);
        } catch (error) {
          if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        }
      }
    },
    async getProgress(workspaceUid: WorkspaceUid, call: Call) {
      if (!input.isAuthorized(call.scope.workspaceId)) return [];
      const progress = [];
      for (const repo of input.repositories.filter((binding) => binding.workspaceUid === workspaceUid)) {
        const row = await input.stateStore.read<Schedule>(scheduleKey(repo), call);
        if (!row?.value.cycle) continue;
        try {
          if (input.bindingDigest(row.value.cycle.revisions, call) !== row.value.cycle.binding) continue;
        } catch (error) {
          if (!(error instanceof SdkError) || error.code !== ErrorCode.Denied) throw error;
          continue;
        }
        const cycle = await scheduler.getCycle(row.value.cycle.id, call);
        if (cycle) progress.push({ repository: repo.repo, revision: cycle.revision, status: cycle.status, ...computeAuditCoverageMetrics(cycle) });
      }
      return progress;
    },
    async processNext(holderId: string, base: Call) {
      const { workspaceUid: _workspaceUid, ...workspaceAgnostic } = base.scope;
      const lease = await input.queue.claim({ holderId, ttlMs: LEASE_MS, allWorkspaces: true, topics: [TOPIC] }, { ...base, scope: workspaceAgnostic });
      if (!lease) return { processed: false };
      const job = lease.job.payload as AuditJob;
      const identity = { leaseId: lease.leaseId, fence: lease.fence };
      const signal = AbortSignal.timeout(LEASE_MS);
      const baseCall = scopeCall(job, {
        ...base, signal, deadlineMs: lease.expiresAt, fence: lease.fence,
        scope: { ...base.scope, signal, deadlineMs: lease.expiresAt },
        queueLease: { ...identity, holderId, jobId: lease.job.jobId },
      });
      return withLeaseHeartbeat({ queue: input.queue, lease, ttlMs: LEASE_MS, call: baseCall }, async (call) => {
        try {
          if (!input.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
          const row = await input.stateStore.read<Schedule>(scheduleKey(job), call);
          const config = policyFor(job);
          if (job.shadow) {
            if (config) await evaluateExtraction(job, config, call);
          } else if (row?.value.pending === job.key && job.modelRevision === undefined && input.modelRevision?.(job.workspaceUid)) {
            // A v1.1 timer has no approved model catalog. Release the timer
            // without sending so the next scheduler pass pins current authority.
            await finish(job, call, undefined, input.now());
          } else if (row?.value.pending === job.key && config?.knowledge.periodic_audit.enabled) {
            const policy = config.knowledge.periodic_audit;
            const scopeFor = (binding: string) => buildKnowledgeScopeKey({
              workspaceUid: job.workspaceUid, purpose: "formal", permissionDomain: binding, repositoryId: job.repo,
            });
            const profile = digestStructured([job.kind, config.knowledge.trusted_integration_ref, AUDIT_EXTRACTOR_VERSION,
              policy.extractor_chain, policy.max_file_read_bytes]);
            let record = row.value.cycle;
            let cycle = record && record.profile === profile ? await scheduler.getCycle(record.id, call) : undefined;
            if (record && input.bindingDigest(record.revisions, call) !== record.binding) cycle = undefined;
            if (!cycle || (cycle.status === "completed" && input.now() >= cycle.createdAt + policy.cycle_days * DAY_MS)) {
              const revisions = await currentRevision(job, config, call);
              const binding = input.bindingDigest(revisions, call);
              // A new scheduled pass checks the same revision again. Retries of this job keep its cycle ID.
              const id = digestStructured([job.key, binding, revisions.headRevision, profile]);
              cycle = await scheduler.getCycle(id, call) ?? await scheduler.startCycle({
                cycleId: id, workspaceUid: job.workspaceUid, repositoryId: job.repo, revision: revisions.headRevision,
                units: await enumerate(job, revisions, scopeFor(binding), policy.max_file_read_bytes, call),
              }, call);
              record = { id, revisions, binding, profile };
            }
            if (!record) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_cycle_pin_missing");
            const fixed = record.revisions;
            const { binding } = record;
            const scope = scopeFor(binding);
            if (cycle.status !== "completed") {
              let cached: { readonly path: string; readonly file: AuditFile; readonly sensitive: boolean } | undefined;
              const readSource = async (unit: AuditSourceUnit) => {
                const sourceInput = { ...input, revisions: fixed, path: unit.path, scope };
                if (!unit.slice) return readKnowledgeAuditSource(sourceInput, call);
                if (cached?.path !== unit.path) {
                  const loaded = await loadPinnedAuditFile(sourceInput, call);
                  const file = loaded && loaded.body.length <= policy.max_file_read_bytes ? loaded : undefined;
                  // Check the full file once so a multiline secret split across slices is still denied.
                  cached = { path: unit.path, file, sensitive: !!file && redactSecrets(file.body.toString("utf8")).classes.length > 0 };
                }
                if (cached.sensitive) return { state: "blocked_denied" as const };
                return checkedAuditText(cached.file, scope, unit.slice);
              };
              const result = await scheduler.runTick({
                cycleId: cycle.cycleId, maxUnitsThisTick: policy.units_per_tick, paidBudgetAvailable: true,
                inspectUnit: async (unit) => {
                  try {
                    return await inspect(job, record!.id, config, fixed, binding, scope, unit, call, readSource);
                  } catch (error) {
                    call.signal.throwIfAborted();
                    if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Denied)) throw error;
                    const state = error instanceof SdkError && error.messageKey === BACKGROUND_MODEL_DEFERRED ? "blocked_budget" : "failed";
                    return { state, obligationsChecked: 0, allMissingCount: 0, requiresPaidModel: false };
                  }
                },
              }, call);
              cycle = result.cycle;
            }
            await finish(job, call, record, cycle.status === "completed" ? cycle.createdAt + policy.cycle_days * DAY_MS : undefined);
          } else {
            await finish(job, call);
          }
          await input.queue.ack(identity, call);
        } catch (error) {
          if (call.signal.aborted || (error instanceof SdkError && error.code === ErrorCode.LostLease)) return { processed: true };
          const reasonCode = error instanceof SdkError ? error.messageKey : "errors.knowledge_audit_failed";
          if (job.shadow && reasonCode === BACKGROUND_MODEL_DEFERRED && job.shadow.expiresAt > input.now()) {
            await input.queue.retry({ ...identity, reasonCode, nextDueAt: input.now() + MINUTE_MS }, call);
          } else if (lease.job.attempts >= 5 || (error instanceof SdkError && error.code === ErrorCode.Denied)) {
            if (!job.shadow) await finish(job, call);
            await input.queue.deadLetter({ ...identity, reasonCode }, call);
          } else {
            await input.queue.retry({ ...identity, reasonCode, nextDueAt: input.now() + MINUTE_MS }, call);
          }
        }
        return { processed: true };
      });
    },
  };
}
