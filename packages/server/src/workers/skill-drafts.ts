import { generateMissingSkillDraft } from "@aicr/plugin-policy-skills";
import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type Page, type WorkspaceId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { SkillSuggestionSummary } from "@aicr/plugin-sdk/browser";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { OutboxEntry, StateMutation, StateRow, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import type { AgentResourceManager, ReviewRunRecord } from "@aicr/review";
import { compileRepositoryPathRule, evaluationFamilyGroup, redactSecrets, type TimelineStore } from "@aicr/runtime";

import type { PathAdviceEvidence, SkillImprovementSignal, DescriptionAdviceEvidence } from "./skill-audit.js";
import { suggestSkillDescription } from "./skill-description-advice.js";

const FAMILIES = "skill_draft_evidence";
const DRAFTS = "skill_draft";
const MINIMUM_WITNESSES = 2;

interface Witness {
  readonly runId: string;
  readonly proof: NonNullable<SkillImprovementSignal["proof"]>;
  readonly expiresAt: number;
}

interface DraftEvidence {
  readonly workspaceUid: WorkspaceUid;
  readonly modelRef: string;
  readonly kind: "draft" | "paths" | "description" | "summary" | "body";
  readonly witnesses: readonly Witness[];
  readonly expiresAt: number;
}

export interface SkillDraftJob {
  readonly kind: "skill_draft";
  readonly runId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly date: string;
  readonly draftId: string;
}

interface DraftRecord {
  readonly work: DraftEvidence;
  readonly ownerRunId: string;
  readonly expiresAt: number;
  readonly status?: "awaiting_review" | "maintainer_applied_verified";
  readonly verifiedAgainstTrustedDigest?: string;
}

const draftBody = (id: string) => `skill.draft.${id}`;
const unavailable = (error: unknown) => error instanceof SdkError &&
  (error.code === ErrorCode.Denied || error.code === ErrorCode.Expired || error.code === ErrorCode.NotFound);

export function configureSkillDrafts(input: {
  readonly store: StateStore;
  readonly timeline: TimelineStore;
  readonly resources: AgentResourceManager;
  readonly readRun: (runId: string, call: Call) => Promise<ReviewRunRecord | undefined>;
  readonly authorizeEvidence: (run: ReviewRunRecord, call: Call) => Promise<void>;
  readonly policy: (workspace: WorkspaceUid) => {
    readonly modelRef: string; readonly locale: "zh-CN" | "en"; readonly draftMissing: boolean; readonly propose: boolean;
  } | undefined;
  readonly model: (workspace: WorkspaceUid, authorize: (call: Call) => Promise<void>) => Pick<ModelProvider, "complete">;
  readonly now: () => number;
}) {
  async function authorizeWork(work: DraftEvidence, call: Call) {
    if (work.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
    }
    if (input.now() >= work.expiresAt) throw createSdkError(ErrorCode.Expired, "errors.skill_draft_expired");
    if (work.witnesses.some(({ proof }) => evaluationFamilyGroup(proof.patch) !== "optimize")) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_suggestion_sample_unavailable");
    }
    await Promise.all(work.witnesses.map(async ({ runId }) => {
      const run = await input.readRun(runId, call);
      if (!run?.report) throw createSdkError(ErrorCode.Expired, "errors.skill_draft_expired");
      await input.authorizeEvidence(run, call);
      if (input.now() >= await input.timeline.retentionCutoff(runId, run.report.committedAt, call)) {
        throw createSdkError(ErrorCode.Expired, "errors.skill_draft_expired");
      }
    }));
  }

  async function loadWitnesses(work: DraftEvidence, call: Call) {
    await authorizeWork(work, call);
    return Promise.all(work.witnesses.map(async ({ runId, proof }) => {
      const artifact = await input.timeline.readPrivateArtifact(runId, proof.artifact, call);
      const check = (artifact ? JSON.parse(artifact) as readonly KnowledgeObligation[] : []).find(({ id }) => id === proof.checkId);
      const path = check?.sourceRefs[0]?.path;
      if (!check?.expectedFact || !path) throw createSdkError(ErrorCode.Expired, "errors.skill_draft_expired");
      return { question: check.question, expectedFact: check.expectedFact, path };
    }));
  }

  async function suggestPaths(work: DraftEvidence, locale: "zh-CN" | "en", call: Call) {
    const points = await Promise.all(work.witnesses.map(async ({ runId, proof }) => {
      const body = proof.pathAdvice && await input.timeline.readPrivateArtifact(runId, proof.pathAdvice.artifact, call);
      return body ? JSON.parse(body) as PathAdviceEvidence : undefined;
    }));
    const first = points[0];
    if (!first || !first.rules.length || points.some((point) => !point || digestStructured(point) !== digestStructured(first)) ||
        first.rules.some((rule) => compileRepositoryPathRule(rule)(first.path))) return undefined;
    // Evidence covers this file. Keep the existing rules and add only that path.
    const updated = [...first.rules, first.path];
    const rationale = locale === "zh-CN" ? `${first.name} 的现有规则未覆盖 ${first.path}。`
      : `The current rules for ${first.name} did not match ${first.path}.`;
    const markdown = [`--- paths: ${JSON.stringify(first.rules)}`, `+++ paths: ${JSON.stringify(updated)}`].join("\n");
    return { rationale, markdown };
  }

  async function suggestDescription(work: DraftEvidence, owner: Witness, locale: "zh-CN" | "en",
    model: Pick<ModelProvider, "complete">, call: Call) {
    const points = await Promise.all(work.witnesses.map(async ({ runId, proof }) => {
      const body = proof.descriptionAdvice && await input.timeline.readPrivateArtifact(runId, proof.descriptionAdvice.artifact, call);
      return body ? JSON.parse(body) as DescriptionAdviceEvidence : undefined;
    }));
    const first = points[0];
    if (!first || points.some((point) => !point || point.id !== first.id || point.digest !== first.digest)) return undefined;
    const run = await input.readRun(owner.runId, call);
    if (!run) return undefined;
    return suggestSkillDescription({ evidence: first, run, resources: input.resources, model, modelRef: work.modelRef, locale }, call);
  }

  async function read(id: string, call: Call, actor?: string) {
    const row = await input.store.read<DraftRecord>({ collection: DRAFTS, key: id }, call);
    if (!row) return undefined;
    await loadWitnesses(row.value.work, call);
    const data = await input.timeline.readPrivateArtifact(row.value.ownerRunId, draftBody(id), call);
    if (!data) return undefined;
    const { rationale, markdown } = JSON.parse(data) as Awaited<ReturnType<typeof generateMissingSkillDraft>>;
    if (actor) {
      await loadWitnesses(row.value.work, call);
      await input.timeline.recordPrivateExport(row.value.ownerRunId, id, actor, call);
    }
    return {
      suggestionId: id,
      kind: row.value.work.kind,
      status: row.value.status ?? "awaiting_review",
      ...(row.value.verifiedAgainstTrustedDigest ? { verifiedAgainstTrustedDigest: row.value.verifiedAgainstTrustedDigest } : {}),
      rationale,
      diff: markdown,
    };
  }

  return {
    enabled: (workspaceUid: WorkspaceUid) => input.policy(workspaceUid)?.draftMissing === true,
    suggestionsEnabled: (workspaceUid: WorkspaceUid) => input.policy(workspaceUid)?.propose === true,
    async prepare(job: Pick<SkillDraftJob, "runId" | "workspaceUid" | "date">, topic: string,
      signals: readonly SkillImprovementSignal[], call: Call) {
      const pending = signals.flatMap(({ seed, proof }) =>
        proof && evaluationFamilyGroup(proof.patch) === "optimize" ? [{ seed, proof }] : []);
      const mutations: StateMutation[] = [];
      const outbox: OutboxEntry[] = [];
      const policy = input.policy(job.workspaceUid);
      if (!pending.length || !policy) return { mutations, outbox };
      const run = await input.readRun(job.runId, call);
      const bundle = run?.resourceSnapshot;
      const binding = run?.knowledgePlan?.binding;
      if (!run?.report || !bundle || !binding) return { mutations, outbox };
      await input.authorizeEvidence(run, call);
      const expiresAt = await input.timeline.retentionCutoff(run.runId, run.report.committedAt, call);
      if (input.now() >= expiresAt) return { mutations, outbox };
      const catalog = bundle.assets.filter(({ kind }) => kind === "skill" || kind === "skill_policy").map(({ id, digest }) => digestStructured([id, digest])).sort();
      const seen = new Set<string>();
      for (const { seed, proof } of pending) {
        const kind = proof.pathAdvice ? "paths" : proof.descriptionAdvice ? "description" : "draft";
        if (kind === "draft" ? !policy.draftMissing : !policy.propose) continue;
        const digest = digestStructured([job.workspaceUid, binding, bundle.manifest.revocationSeq, catalog, kind, policy.modelRef,
          proof.pathAdvice?.group ?? proof.descriptionAdvice?.group ?? seed]);
        const draftId = `skill-suggestion-${digest.slice(0, 32)}`;
        if (seen.has(draftId)) continue;
        seen.add(draftId);
        const key = { collection: FAMILIES, key: draftId };
        const latest = await input.store.read<DraftEvidence>(key, call);
        const stored = latest?.value.witnesses.filter(({ expiresAt, proof }) =>
          input.now() < expiresAt && evaluationFamilyGroup(proof.patch) === "optimize") ?? [];
        // Keep the original independent examples while they are available.
        if (stored.length >= MINIMUM_WITNESSES || stored.some((witness) => witness.proof.patch === proof.patch)) continue;
        const witnesses = [...stored, { runId: run.runId, proof, expiresAt }];
        const value = { workspaceUid: job.workspaceUid, modelRef: policy.modelRef, kind, witnesses,
          expiresAt: Math.min(...witnesses.map((entry) => entry.expiresAt)) };
        mutations.push({ ...key, op: "put", expectedVersion: latest?.version ?? null, value });
        if (witnesses.length >= MINIMUM_WITNESSES) {
          outbox.push({ key: digestStructured([draftId, witnesses.map(({ runId }) => runId)]), topic, dueAt: input.now(), priority: -45,
            payload: { kind: "skill_draft", workspaceUid: job.workspaceUid, runId: job.runId, date: job.date, draftId } satisfies SkillDraftJob });
        }
      }
      return { mutations, outbox };
    },
    async generate(job: SkillDraftJob, call: Call) {
      const key = { collection: DRAFTS, key: job.draftId };
      const existing = await input.store.read<DraftRecord>(key, call);
      if (existing && input.now() < existing.value.expiresAt) return;
      const row = await input.store.read<DraftEvidence>({ collection: FAMILIES, key: job.draftId }, call);
      if (!row || row.value.witnesses.length < MINIMUM_WITNESSES || !row.value.witnesses.some(({ runId }) => runId === job.runId)) return;
      const work = row.value;
      const policy = input.policy(job.workspaceUid);
      const allowed = (current: typeof policy) => current !== undefined && current.modelRef === work.modelRef &&
        (work.kind === "draft" ? current.draftMissing : current.propose);
      if (!policy || !allowed(policy)) return;
      const authorize = async (scope: Call) => {
        if (!allowed(input.policy(job.workspaceUid))) {
          throw createSdkError(ErrorCode.Denied, "errors.skill_draft_binding_changed");
        }
        return loadWitnesses(work, scope);
      };
      const evidence = await authorize(call);
      const owner = [...work.witnesses].sort((a, b) => a.expiresAt - b.expiresAt)[0]!;
      const artifactKey = draftBody(job.draftId);
      if (redactSecrets(JSON.stringify(evidence)).classes.length) return;
      const saved = await input.timeline.readPrivateArtifact(owner.runId, artifactKey, call);
      if (!saved) {
        const dirs = evidence.map(({ path }) => path.slice(0, path.lastIndexOf("/")));
        const first = dirs[0];
        const paths = first && dirs.every((dir) => dir === first) ? [`${first}/**`] : [];
        const model = input.model(job.workspaceUid, async (scope) => { await authorize(scope); });
        let draft: { readonly rationale: string; readonly markdown: string } | undefined;
        switch (work.kind) {
          case "paths":
            draft = await suggestPaths(work, policy.locale, call);
            break;
          case "description":
          case "summary":
          case "body":
            draft = await suggestDescription(work, owner, policy.locale, model, call);
            break;
          case "draft":
            draft = await generateMissingSkillDraft({
              model, modelRef: work.modelRef, locale: policy.locale, checks: evidence.map(({ question, expectedFact }) => ({ question, expectedFact })), paths,
            }, call);
            break;
        }
        if (!draft) return;
        const serialized = JSON.stringify(draft);
        if (redactSecrets(serialized).classes.length) return;
        await authorize(call);
        await input.timeline.savePrivateArtifact(owner.runId, artifactKey, serialized, call, { allowFinished: true });
      }
      await authorize(call);
      await input.store.commit({
        preconditions: [{ collection: FAMILIES, key: job.draftId, expectedVersion: row.version }],
        mutations: [{ ...key, op: "put", expectedVersion: existing?.version ?? null, value: { work, ownerRunId: owner.runId, expiresAt: work.expiresAt } satisfies DraftRecord }],
      }, call);
    },
    async list(_workspaceUid: WorkspaceUid, call: Call): Promise<readonly SkillSuggestionSummary[]> {
      const { items } = await input.store.scan<DraftRecord>({ collection: DRAFTS, limit: 50 }, call);
      const summaries: SkillSuggestionSummary[] = [];
      for (const { key, value } of items) {
        if (input.now() >= value.expiresAt) continue;
        try {
          const item = await read(key, call);
          if (item) {
            const { suggestionId, kind, status, rationale } = item;
            summaries.push({ suggestionId, kind, status, rationale });
          }
        } catch (error) {
          if (!unavailable(error)) throw error;
        }
      }
      return summaries;
    },
    async sweep(call: Call) {
      if (call.scope.workspaceId !== "system") throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
      // Retire the evidence receipt first so a late model reply cannot commit a draft.
      for (const collection of [FAMILIES, DRAFTS]) {
        let cursor: string | undefined;
        do {
          const page: Page<StateRow<DraftEvidence | DraftRecord>> = await input.store.scan<DraftEvidence | DraftRecord>({
            collection, limit: 100, ...(cursor ? { cursor } : {}),
          }, call);
          cursor = page.next;
          for (const row of page.items) {
            call.signal.throwIfAborted();
            const work = "work" in row.value ? row.value.work : row.value;
            const scoped: Call = { ...call, scope: { ...call.scope,
              workspaceId: work.workspaceUid as unknown as WorkspaceId, workspaceUid: work.workspaceUid } };
            try {
              if (input.now() < work.expiresAt) {
                try {
                  await authorizeWork(work, scoped);
                  continue;
                } catch (error) {
                  if (!unavailable(error)) throw error;
                }
              }
              if ("ownerRunId" in row.value) {
                await input.timeline.deletePrivateArtifact(row.value.ownerRunId, draftBody(row.key), scoped);
              }
              await input.store.commit({
                preconditions: [],
                mutations: [{ collection, key: row.key, op: "delete", expectedVersion: row.version }],
              }, scoped);
            } catch (error) {
              if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
            }
          }
        } while (cursor);
      }
    },
    read,
    async verifyManualEdit(
      suggestionId: string,
      actualTrustedContent: string,
      expectedContentDigest: string,
      call: Call,
    ): Promise<{ readonly matched: boolean; readonly status: string; readonly verifiedAgainstTrustedDigest: string }> {
      const key = { collection: DRAFTS, key: suggestionId };
      const row = await input.store.read<DraftRecord>(key, call);
      if (!row || input.now() >= row.value.expiresAt) {
        throw createSdkError(ErrorCode.NotFound, "errors.suggestion_not_found");
      }
      await loadWitnesses(row.value.work, call);
      const actualDigest = digestStructured({ content: actualTrustedContent });
      const matched = actualDigest === expectedContentDigest;
      const status = matched ? "maintainer_applied_verified" : "awaiting_review";
      await input.store.commit({
        preconditions: [{ ...key, expectedVersion: row.version }],
        mutations: [{
          ...key,
          op: "put",
          value: { ...row.value, status, verifiedAgainstTrustedDigest: actualDigest } satisfies DraftRecord,
        }],
      }, call);
      return { matched, status, verifiedAgainstTrustedDigest: actualDigest };
    },
  };
}
