import { createHash } from "node:crypto";

import { buildKnowledgeScopeKey, computeAuditCoverageMetrics, PeriodicPartitionedAuditScheduler, type AuditSourceSlice, type AuditSourceUnit } from "@aicr/knowledge";
import { ANCHORED_EXTRACTOR_VERSION, AUDIT_MAX_SOURCE_BYTES, createLlmWikiJudge, extractWikiAuditObligations, type LlmWikiBundle } from "@aicr/plugin-knowledge-llm-wiki";
import { createSdkError, digestStructured, ErrorCode, RetryClass, SdkError, type Call, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import { DEFAULT_AGENT_RESOURCES_LIMITS, type SourcePin } from "@aicr/plugin-sdk/agent-resources";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import { readDiff, readSourceFile, type RevisionSet, type RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { Queue, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { redactSecrets, resolveBackgroundBudgetPolicy, withLeaseHeartbeat, type BackgroundBudgetLedger, type EffectiveWorkspacePlatformConfig, type ModelCapacityLedger } from "@aicr/runtime";

import { compareLabels, progress, type EvaluationSample } from "./chain-evaluation.js";
import { backgroundRetryAt } from "./background-deferral.js";
import type { BackgroundReplies } from "./background-replies.js";
import { BACKGROUND_MODEL_DEFERRED, createBudgetedBackgroundModel, type BackgroundModelPrice } from "./budgeted-model.js";
import { auditDigest, auditSourceSlices } from "./knowledge-audit-slices.js";
import { publicationTarget } from "./knowledge-scopes.js";

const SCHEDULE = "knowledge_audit_schedule";
const TOPIC = "knowledge.audit";
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const LEASE_MS = 180_000;
const MAX_REVIEW_AUDIT_PATHS = 24;
const textSource = /(?:\.(?:c|cc|cpp|cs|css|go|h|hpp|html|java|js|json|jsx|kt|lua|md|mjs|proto|py|rb|rs|sql|toml|ts|tsx|xml|yaml|yml)|(?:^|\/)(?:Makefile|Dockerfile))$/u;
const excludedSegment = /(?:^|\/)(?:\.git|\.svn|\.p4|node_modules|vendor|dist|build|coverage)(?:\/|$)/u;

export function isAuditSourcePath(path: string): boolean {
  return textSource.test(path) && !excludedSegment.test(path);
}

export async function readEvaluationPatchKey(source: RevisionSource, readBody: AuditSourceInput["readBody"],
  revisions: RevisionSet, call: Call): Promise<string | undefined> {
  const base = revisions.diffBaseRevision ?? revisions.baseRevision;
  if (!base || revisions.isFork) return undefined;
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of readDiff(source, { repo: revisions.repositoryId,
    ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    base, head: revisions.headRevision, limit: { currency: "USD" },
  }, call, readBody)) {
    call.signal.throwIfAborted();
    hash.update(chunk);
    bytes += chunk.byteLength;
  }
  return bytes ? hash.digest("hex") : undefined;
}

interface AuditSourceInput {
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly revisions: RevisionSet;
  readonly path: string;
  readonly scope: string;
}

async function loadPinnedAuditFile(input: Omit<AuditSourceInput, "scope">, call: Call, slice?: AuditSourceSlice) {
  const { revisions, path } = input;
  const source = await input.source.readRange({
    repo: revisions.repositoryId, ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    path, revision: revisions.headRevision,
    ...(slice ? { range: { unit: "bytes" as const, start: slice.byteStart, end: slice.byteEnd } } : {}),
  }, call);
  const body = input.readBody(source.id);
  if (!body || source.revision !== revisions.headRevision || source.path !== path) return undefined;
  return { source, body };
}

type AuditFile = Awaited<ReturnType<typeof loadPinnedAuditFile>>;

function checkedAuditText(file: AuditFile, scope: string, slice?: AuditSourceSlice) {
  if (!file) return { state: "pending" } as const;
  const { body } = file;
  // Legacy shadow jobs without a verified full-file manifest are never
  // inferred safe from the visible part of a multiline value.
  if (slice && (!slice.digest || body.length !== slice.byteEnd - slice.byteStart || auditDigest(body) !== slice.digest)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.audit_slice_changed");
  }
  if (body.includes(0) || body.byteLength > AUDIT_MAX_SOURCE_BYTES) return { state: "pending" } as const;
  const decoded = body.toString("utf8");
  // An ending newline in a slice terminates the last owned line. The next line belongs to another unit.
  const text = slice ? decoded.replace(/\r?\n$/u, "") : decoded;
  if (redactSecrets(text).classes.length) return { state: "blocked_denied" } as const;
  const range = slice?.fragment ? { unit: "bytes" as const, start: slice.byteStart, end: slice.byteEnd } : slice ? { unit: "lines" as const, start: slice.firstLine, end: slice.firstLine + text.split(/\r?\n/u).length - 1 } : undefined;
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

interface AuditJudgeInput {
  readonly missing: readonly string[];
  readonly entries: readonly { readonly id: string; readonly version: number }[];
}

// The model chain has already handled its bounded correction. Reclaiming
// the same job can only replay its settled response.
function extractionFailure(reason: string) {
  return ["errors.audit_extraction_evidence_invalid", "errors.audit_extraction_invalid",
    "errors.audit_extraction_truncated"].includes(reason);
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
    readonly extractorVersion?: string;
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
  readonly modelRevision: (workspace: WorkspaceUid) => string | undefined;
  readonly assertBindingRevision: (workspace: WorkspaceUid, revision: string) => void;
  readonly now: () => number;
}) {
  const scheduler = new PeriodicPartitionedAuditScheduler(input.stateStore, input.now);
  const policyFor = (repo: AuditRepository) => input.resolveConfig(repo.workspaceUid);
  const scopeCall = (repo: AuditRepository, call: Call): Call => ({
    ...call, scope: { ...call.scope, workspaceUid: repo.workspaceUid, workspaceId: repo.workspaceUid as unknown as WorkspaceId },
  });

  async function currentRevision(repo: AuditRepository, policy: EffectiveWorkspacePlatformConfig, call: Call) {
    const target = publicationTarget(repo.kind, policy.knowledge.trusted_integration_ref);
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
        const size = file.size;
        const unitId = digestStructured([version, file.path, file.objectId]);
        if (size !== undefined && size > maxFileReadBytes) {
          units.push({ ...common, unitId, bytes: size, sourceIssue: "audit_file_limit" });
        } else if (size === undefined || size > AUDIT_MAX_SOURCE_BYTES) {
          const parts = readSourceFile(input.source, { repo: repo.repo, revision: version, path: file.path,
            ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}) }, call, input.readBody);
          const manifest = await auditSourceSlices(parts, AUDIT_MAX_SOURCE_BYTES, maxFileReadBytes);
          if (manifest.reason || !manifest.slices.length) {
            units.push({ ...common, unitId, bytes: size ?? manifest.bytes, ...(manifest.reason ? { sourceIssue: manifest.reason } : {}) });
          } else {
            for (const { slice, bytes } of manifest.slices) {
              units.push({ ...common, unitId: digestStructured([unitId, slice]), bytes, slice });
            }
          }
        } else units.push({ ...common, unitId, bytes: size });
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
    if (data.extractorVersion !== undefined && data.extractorVersion !== ANCHORED_EXTRACTOR_VERSION) {
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
    }
    // Admission may wait past the original deadline. The budgeted model checks
    // this pin again immediately before capturing the provider or replaying.
    const bindingRevision = () => {
      if (data.expiresAt <= input.now()) throw createSdkError(ErrorCode.Expired, "errors.content_expired");
      return input.modelRevision(job.workspaceUid);
    };
    const beforeSend = (current: Call) => {
      if (!policyFor(job) || !input.isAuthorized(current.scope.workspaceId) || input.bindingDigest(revisions, current) !== binding ||
          job.modelRevision !== data.revision || bindingRevision() !== data.revision) {
        throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      }
    };
    beforeSend(call);
    if (unit.sourceIssue || unit.slice && !unit.slice.digest) return;
    const file = await loadPinnedAuditFile({ ...input, revisions, path: unit.path }, call, unit.slice);
    if (!file || file.body.length > (policy.max_file_read_bytes ?? Infinity) || redactSecrets(file.body.toString("utf8")).classes.length) return;
    const evidence = checkedAuditText(file, scope, unit.slice);
    if (evidence.state !== "available") return;
    const sample: EvaluationSample = { dimension: "knowledge_extraction", role: "extractor", sampleId: job.key };
    const model = createBudgetedBackgroundModel({ ...input, sample, workspaceUid: job.workspaceUid, purpose: "evaluation",
      budgetLedger: input.budgetLedger.forKnowledge(config.knowledge.budget_mode),
      config: config.background_budget, workspaceConfig: config, currentKnowledgeConfig: () => policyFor(job), beforeSend, bindingRevision });
    const checks = await extractWikiAuditObligations({ model, modelRef: policy.extractor_chain, source: evidence.source, text: evidence.text, firstLine: unit.slice?.firstLine, anchored: !!data.extractorVersion }, call);
    const first = unit.slice?.firstOwnedLine;
    const ids = checks.filter((check) => unit.slice?.fragment || first === undefined || check.sourceRefs.some(({ range }) =>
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
      if (!policyFor(job) || !input.isAuthorized(scope.scope.workspaceId) || input.bindingDigest(revisions, scope) !== binding ||
          job.modelRevision !== input.modelRevision(job.workspaceUid)) {
        throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
      }
    }
    authorize(call);
    const empty = { obligationsChecked: 0, obligationsTotal: 0, allMissingCount: 0, requiresPaidModel: false };
    if (unit.sourceIssue) return { ...empty, reason: unit.sourceIssue,
      state: unit.sourceIssue === "audit_sensitive" ? "blocked_denied" as const : "failed" as const };
    const { extractor_chain: extractor } = policy.knowledge.periodic_audit;
    const judgeBinding = policy.knowledge.maintenance_chain;
    const operationKey = digestStructured([cycleId, binding, unit.unitId]);
    const budgetLedger = input.budgetLedger.forKnowledge(policy.knowledge.budget_mode);
    const model = extractor && judgeBinding ? createBudgetedBackgroundModel({
      ...input, budgetLedger, workspaceUid: job.workspaceUid, purpose: "maintenance", config: policy.background_budget, workspaceConfig: policy, beforeSend: authorize,
      currentKnowledgeConfig: () => policyFor(job),
      // Each unit has one judge request. Bind it at admission, even if the
      // worker loses its lease before it can record an uncertain charge.
      operationKey, maintenancePart: () => ({ deltaKey: cycleId, index: 0 }),
    }) : undefined;
    const budget = model ? await budgetLedger.getSnapshot(job.workspaceUid, resolveBackgroundBudgetPolicy(policy.background_budget), call) : undefined;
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
    if (unit.bytes > AUDIT_MAX_SOURCE_BYTES || unit.bytes > (policy.knowledge.periodic_audit.max_file_read_bytes ?? Infinity)) {
      return { ...empty, state: "failed" as const, reason: "audit_source_unsliced" };
    }
    const evidence = await readSource(unit);
    if (evidence.state !== "available") return { ...empty, state: evidence.state };
    const { text, source } = evidence;
    const extracted = await extractWikiAuditObligations({ model, modelRef: extractor, source, text, firstLine: unit.slice?.firstLine, anchored: true }, call);
    const firstOwnedLine = unit.slice?.firstOwnedLine;
    const obligations = unit.slice?.fragment || firstOwnedLine === undefined ? extracted :
      extracted.filter(({ sourceRefs }) => sourceRefs.some(({ range }) => range?.unit === "lines" && range.end >= firstOwnedLine));
    if (!obligations.length) return { ...empty, sourceChecked: true };

    // Extraction finishes before reading Wiki so a missing entry cannot
    // suppress its own check. Exact matches are already verified.
    const existing = await input.wiki.findBySourcePath(scope, unit.path, call);
    const facts = new Set(existing.map(({ fact }) => fact.trim()));
    const missing = new Map(obligations.filter(({ expectedFact }) => !facts.has(expectedFact ?? "")).map((check) => [check.id, check]));
    let gaps = 0;
    if (missing.size) {
      // Our own first write can change both the entries and the missing facts.
      // Rebuild the original input to replay its protected model receipt, but
      // apply the verdict only to facts still missing from the current wiki.
      const receipts = input.backgroundReplies?.forCall(job.workspaceUid, operationKey);
      const saved = await receipts?.readReply("audit-judge-input-v1", call);
      let requested = [...missing.values()];
      let entries = existing;
      if (saved) {
        const original = JSON.parse(saved) as AuditJudgeInput;
        const ids = new Set(original.missing);
        requested = obligations.filter(({ id }) => ids.has(id));
        if (requested.length !== ids.size) throw createSdkError(ErrorCode.Conflict, "errors.review_node_checkpoint_binding_changed");
        const restored = [];
        for (const ref of original.entries) {
          const entry = await input.wiki.store.readVersion({ scope, id: ref.id, version: ref.version }, call);
          if (!entry) throw createSdkError(ErrorCode.NotFound, "errors.review_node_checkpoint_missing");
          restored.push(entry);
        }
        entries = restored;
      }
      const judge = createLlmWikiJudge({ provider: model, modelRef: judgeBinding, scope, purpose: "formal", patch: text });
      const decisions = await judge.evaluateDelta({ obligations: requested, entries }, call);
      if (receipts && !saved && decisions.some((decision) => decision.proposedEntry)) {
        authorize(call);
        await receipts.saveReply("audit-judge-input-v1", JSON.stringify({
          missing: requested.map(({ id }) => id), entries: entries.map(({ id, version }) => ({ id, version })),
        } satisfies AuditJudgeInput), call);
      }
      for (const decision of decisions) {
        const candidate = decision.proposedEntry;
        if (!candidate || redactSecrets(`${candidate.title}\n${candidate.fact}`).classes.length) continue;
        const supported = decision.citations.map((ref) => missing.get(ref.id)).filter((item) => item !== undefined);
        const first = supported[0];
        if (!first || supported.length !== decision.citations.length || supported.some((item) => item.expectedFact !== candidate.fact)) continue;
        const latest = await currentRevision(job, policy, call);
        if (latest.headRevision !== revisions.headRevision || input.bindingDigest(latest, call) !== binding) {
          throw createSdkError(ErrorCode.Conflict, "errors.audit_revision_superseded");
        }
        const prior = await input.wiki.store.readLatest({ scope, id: candidate.id }, call);
        // A new or tombstoned head is not permission to restore an old verdict.
        if (decision.action === "add" && prior) continue;
        if (decision.action === "update" && (prior?.status !== "active" ||
            prior.version !== entries.find(({ id }) => id === candidate.id)?.version)) continue;
        const entry = { ...candidate, createdAt: latest.headTimestampMs ?? input.now() };
        authorize(call);
        await input.wiki.store.commit({
          operationId: digestStructured(["audit-knowledge", scope, first.id, entry.id]),
          expectedVersion: prior?.version ?? null, inputDigest: digestStructured(entry), payload: entry,
        }, call);
        const snapshot = await input.wiki.retriever.pin({ scope, revision: revisions.headRevision }, call);
        for (const check of supported) {
          const confirmed = await input.wiki.inspection.probe({ snapshot, exactEntryId: entry.id, obligationId: check.id, query: check.question }, call);
          if (confirmed.state === "present") {
            if (decision.action === "add") gaps += 1;
            missing.delete(check.id);
          }
        }
      }
    }
    // A shadow cannot measure agreement without an independent Wiki label.
    // Include newly published facts only after their exact-entry probe succeeds.
    if (policy.knowledge.periodic_audit.eval_candidates.length && missing.size < obligations.length) {
      // The queue carries only a pin and label digests. Re-read under current
      // authorization. A deferred trial never stalls the maintenance cycle.
      const key = digestStructured(["extract-shadow", binding, unit.unitId, unit.contentDigest, cycleId]);
      const verified = obligations.flatMap(({ id, expectedFact }) =>
        expectedFact && !missing.has(id) ? [digestStructured(expectedFact.trim())] : []);
      // An in-flight sample cannot inherit a catalog published after extraction.
      const createdAt = input.now();
      const payload: AuditJob = { ...job, key, shadow: { unit, revisions, binding, scope, revision: job.modelRevision,
        expiresAt: createdAt + policy.knowledge.periodic_audit.cycle_days * DAY_MS,
        labels: [...new Set(verified)], extractorVersion: ANCHORED_EXTRACTOR_VERSION } };
      try {
        await input.stateStore.commit({ preconditions: [], mutations: [], outbox: [
          { topic: TOPIC, key, dueAt: createdAt, priority: -40, payload },
        ] }, call);
      } catch (error) {
        // Keep this a single-entry outbox. Only this workspace's existing
        // sample for the same VCS binding, cycle and unit can own this key.
        // A retry after publication must keep its original labels, pin and TTL.
        if (!(error instanceof SdkError && error.code === ErrorCode.Conflict && error.messageKey === "errors.queue_key_conflict")) throw error;
      }
    }
    return {
      ...empty, sourceChecked: true, obligationsChecked: obligations.length - missing.size, obligationsTotal: obligations.length, allMissingCount: gaps,
      ...(missing.size ? { state: "failed" as const, reason: "audit_evidence_unconfirmed" } : {}),
    };
  }

  function needsFreshTimer(job: AuditJob) {
    if (job.modelRevision === input.modelRevision(job.workspaceUid)) return false;
    if (job.modelRevision === undefined) return true; // v1.1 timer without a catalog pin.
    try {
      // v1.2.0 pinned the full binding but not the bundled capability version.
      // Only an unchanged binding may release a timer for immediate scheduling.
      input.assertBindingRevision(job.workspaceUid, job.modelRevision);
      return true;
    } catch (error) {
      if (!(error instanceof SdkError && error.code === ErrorCode.Denied)) throw error;
      throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
    }
  }

  async function finish(job: AuditJob, call: Call, cycle?: Schedule["cycle"], dueAt?: number) {
    const key = scheduleKey(job);
    const current = await input.stateStore.read<Schedule>(key, call);
    if (current?.value.pending !== job.key) return;
    await input.stateStore.commit({
      ...(call.queueLease ? { lease: call.queueLease } : {}),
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
        const job = { ...repo, modelRevision: input.modelRevision(repo.workspaceUid), key: digestStructured([key.key, row?.version ?? 0, now]) };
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
        if (!cycle) continue;
        const receipts = Object.values(cycle.receipts);
        const source = row.value.cycle.revisions.integrationSource;
        const trustedRef = repo.kind === "git" ? policyFor(repo)?.knowledge.trusted_integration_ref : undefined;
        progress.push({
          repository: repo.repo, revision: cycle.revision, status: cycle.status, ...computeAuditCoverageMetrics(cycle),
          cycleId: cycle.cycleId, ...(trustedRef ? { trustedRef } : {}),
          ...(source ? { sourceKind: source.kind, refreshedAt: source.refreshedAt } : {}),
          updatedAt: receipts.reduce((at, unit) => Math.max(at, unit.updatedAt), cycle.createdAt),
          nextDueAt: row.value.nextAt,
          failedUnits: receipts.filter(({ state }) => state === "failed").length,
          pendingUnits: receipts.filter(({ state }) => state === "pending").length,
          blockedDeniedUnits: receipts.filter(({ state }) => state === "blocked_denied").length,
          emptyUnits: receipts.filter((unit) => unit.state === "verified" && unit.obligationsTotal === 0).length,
          verified: receipts.filter((unit) => unit.state === "verified").map((unit) => ({
            unitId: unit.unitId, path: cycle.units[unit.unitId]!.path, facts: unit.obligationsChecked,
          })),
          failures: receipts.filter((unit) => unit.state !== "verified" && (unit.reason || unit.state !== "pending"))
            .map((unit) => ({ unitId: unit.unitId, path: cycle.units[unit.unitId]!.path, state: unit.state, reason: unit.reason ?? unit.state })),
        });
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
      return withLeaseHeartbeat({ queue: input.queue, lease, ttlMs: LEASE_MS, call: baseCall, now: input.now }, async (call) => {
        try {
          if (!input.isAuthorized(call.scope.workspaceId)) throw createSdkError(ErrorCode.Denied, "errors.knowledge_binding_changed");
          const row = await input.stateStore.read<Schedule>(scheduleKey(job), call);
          const config = policyFor(job);
          if (job.shadow) {
            // Older unlabeled samples may already have a terminal validation
            // failure. Keep its history without replaying the same paid reply.
            if (lease.job.lastReason === "errors.model_cost_unconfirmed" ||
                (!job.shadow.labels.length && lease.job.lastReason && extractionFailure(lease.job.lastReason))) {
              await input.queue.deadLetter({ ...identity, reasonCode: lease.job.lastReason }, call);
              return { processed: true };
            }
            if (config && job.shadow.labels.length) await evaluateExtraction(job, config, call);
          } else if (row?.value.pending === job.key && needsFreshTimer(job)) {
            // Preserve the cycle and its receipts. Only a newly authorized
            // timer may read source or spend against the current catalog.
            await finish(job, call, undefined, input.now());
          } else if (row?.value.pending === job.key && config?.knowledge.periodic_audit.enabled) {
            const policy = config.knowledge.periodic_audit;
            const scopeFor = (binding: string) => buildKnowledgeScopeKey({
              workspaceUid: job.workspaceUid, purpose: "formal", permissionDomain: binding, repositoryId: job.repo,
            });
            const profile = digestStructured(["manifest-v2", job.kind, config.knowledge.trusted_integration_ref, ANCHORED_EXTRACTOR_VERSION,
              policy.extractor_chain, policy.max_file_read_bytes]);
            let record = row.value.cycle;
            let cycle = record && record.profile === profile ? await scheduler.getCycle(record.id, call) : undefined;
            if (record && input.bindingDigest(record.revisions, call) !== record.binding) cycle = undefined;
            if (!cycle || input.now() >= cycle.createdAt + policy.cycle_days * DAY_MS ||
                Object.values(cycle.receipts).some(({ reason }) => reason === "errors.audit_revision_superseded")) {
              const revisions = await currentRevision(job, config, call);
              const binding = input.bindingDigest(revisions, call);
              // A new scheduled pass checks the same revision again. Retries of this job keep its cycle ID.
              const id = digestStructured([job.key, binding, revisions.headRevision, profile]);
              cycle = await scheduler.getCycle(id, call) ?? await scheduler.startCycle({
                cycleId: id, workspaceUid: job.workspaceUid, repositoryId: job.repo, revision: revisions.headRevision,
                units: await enumerate(job, revisions, scopeFor(binding), policy.max_file_read_bytes ?? Infinity, call),
              }, call);
              record = { id, revisions, binding, profile };
              // Publish the pin before the first billable unit. A successor
              // must find the same cycle even if the trusted head has moved.
              const key = scheduleKey(job);
              await input.stateStore.commit({
                preconditions: [{ ...key, expectedVersion: row.version }],
                mutations: [{ ...key, op: "put", value: { ...row.value, cycle: record } satisfies Schedule }],
                ...(call.queueLease ? { lease: call.queueLease } : {}),
              }, call);
            }
            if (!record) throw createSdkError(ErrorCode.InvalidContract, "errors.audit_cycle_pin_missing");
            const fixed = record.revisions;
            const { binding } = record;
            const scope = scopeFor(binding);
            if (cycle.status === "running") {
              const readSource = async (unit: AuditSourceUnit) => {
                const file = await loadPinnedAuditFile({ ...input, revisions: fixed, path: unit.path }, call, unit.slice);
                return checkedAuditText(file, scope, unit.slice);
              };
              const result = await scheduler.runTick({
                cycleId: cycle.cycleId, maxUnitsThisTick: policy.units_per_tick, paidBudgetAvailable: true,
                finishBeforeMs: Math.min(call.deadlineMs, baseCall.deadlineMs) - 5_000,
                inspectUnit: async (unit) => {
                  try {
                    return await inspect(job, record!.id, config, fixed, binding, scope, unit, call, readSource);
                  } catch (error) {
                    call.signal.throwIfAborted();
                    if (error instanceof SdkError && (error.code === ErrorCode.LostLease || error.code === ErrorCode.Denied)) throw error;
                    const state = error instanceof SdkError && error.messageKey === BACKGROUND_MODEL_DEFERRED ? "blocked_budget" :
                      error instanceof SdkError && error.retryClass === RetryClass.Transient ? "pending" : "failed";
                    return { state, reason: error instanceof SdkError ? error.messageKey : "audit_unit_failed", obligationsChecked: 0, allMissingCount: 0, requiresPaidModel: false };
                  }
                },
              }, call);
              cycle = result.cycle;
            }
            await finish(job, call, record, cycle.status !== "running" && !Object.values(cycle.receipts).some(({ reason }) => reason === "errors.audit_revision_superseded") ? cycle.createdAt + policy.cycle_days * DAY_MS : undefined);
          } else {
            await finish(job, call);
          }
          await input.queue.ack(identity, call);
        } catch (error) {
          if (call.signal.aborted || (error instanceof SdkError && error.code === ErrorCode.LostLease)) return { processed: true };
          const reasonCode = error instanceof SdkError ? error.messageKey : "errors.knowledge_audit_failed";
          const now = input.now();
          if (job.shadow && job.shadow.expiresAt <= now &&
              (reasonCode === BACKGROUND_MODEL_DEFERRED || (error instanceof SdkError && error.code === ErrorCode.Expired))) {
            await input.queue.ack(identity, call);
          } else if (!job.shadow && /^errors\.vcs_(?:p4_|git_trusted|git_history|git_command_failed$)/u.test(reasonCode)) {
            // Preserve the schedule's pending key. A fresh timer for the same
            // unavailable source would generate another dead letter each tick.
            await input.queue.retry({ ...identity, reasonCode, nextDueAt: input.now() +
              (policyFor(job)?.knowledge.periodic_audit.interval_minutes ?? 15) * MINUTE_MS }, call);
          } else if (job.shadow && reasonCode === BACKGROUND_MODEL_DEFERRED) {
            await input.queue.retry({ ...identity, reasonCode, nextDueAt: backgroundRetryAt(lease.job, now, job.shadow.expiresAt) }, call);
          } else if ((job.shadow && extractionFailure(reasonCode)) || lease.job.attempts >= 5 || (error instanceof SdkError && error.code === ErrorCode.Denied)) {
            // The original timer may already be overdue after retries. A
            // terminal failure starts a fresh interval, not an immediate loop.
            if (!job.shadow) await finish(job, call, undefined,
              now + (policyFor(job)?.knowledge.periodic_audit.interval_minutes ?? 15) * MINUTE_MS);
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
