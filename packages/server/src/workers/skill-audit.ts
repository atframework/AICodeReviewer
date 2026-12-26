import { AUDIT_EXTRACTOR_VERSION, extractWikiAuditObligations } from "@aicr/plugin-knowledge-llm-wiki";
import { checkSkillAuditCoverage } from "@aicr/plugin-policy-skills";
import { digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { SkillAuditCandidate } from "@aicr/plugin-sdk/skills";
import { normalizedKnowledgeTextKey, type ReviewRunRecord, type SkillSelectionEvaluationCase } from "@aicr/review";
import { compileRepositoryPathRule, evaluationFamilyGroup, redactSecrets, type TimelineStore } from "@aicr/runtime";

import { readEvaluationPatchKey, selectReviewAuditSource } from "./knowledge-audit.js";

const MAX_CATALOG_BYTES = 48 * 1024;
type SkillImprovementStage = "missing_guidance" | "candidate_filtered" | "selection";
export interface SkillImprovementSignal {
  readonly seed: string;
  readonly stage: SkillImprovementStage;
  readonly proof?: { readonly artifact: string; readonly checkId: string; readonly patch: string;
    readonly pathAdvice?: { readonly artifact: string; readonly group: string };
    readonly descriptionAdvice?: { readonly artifact: string; readonly group: string } };
}

export interface PathAdviceEvidence {
  readonly name: string;
  readonly digest: string;
  readonly rules: readonly string[];
  readonly path: string;
}

export interface DescriptionAdviceEvidence {
  readonly id: string;
  readonly digest: string;
}

export async function auditSkillSelection(input: {
  readonly run: ReviewRunRecord;
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly timeline: TimelineStore;
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
  readonly authorize: () => Promise<void>;
  readonly collectDraftProofs?: boolean;
  readonly collectSuggestionProofs?: boolean;
  readonly cases: readonly {
    readonly study: SkillSelectionEvaluationCase;
    readonly rules: readonly string[];
    readonly routing: readonly string[];
  }[];
}, call: Call) {
  if (!input.cases.length || input.cases.some(({ study }) => !study.auditCatalog)) return undefined;
  const scope = `workspace:${input.run.workspaceUid}/reviews/${input.run.runId}/skill-audit`;
  await input.authorize();
  const evidence = await selectReviewAuditSource({
    source: input.source, readBody: input.readBody, revisions: input.run.revisions,
    paths: input.cases.flatMap(({ study }) => study.paths), scope,
  }, call);
  if (!evidence) return undefined;

  const checkpoint = `evaluation.skill-audit.checks.${digestStructured([
    input.run.resourceSnapshotId ?? null, evidence.source.path, evidence.source.revision, evidence.source.digest,
    input.modelRef, input.run.modelBindingsRevision ?? null, AUDIT_EXTRACTOR_VERSION,
  ])}`;
  const prior = await input.timeline.readPrivateArtifact(input.run.runId, checkpoint, call);
  const checks = prior ? JSON.parse(prior) as readonly KnowledgeObligation[] :
    await extractWikiAuditObligations({ model: input.model, modelRef: input.modelRef, source: evidence.source, text: evidence.text }, call);
  await input.authorize();
  if (redactSecrets(JSON.stringify(checks)).classes.length) return undefined;
  if (!prior) {
    await input.timeline.savePrivateArtifact(input.run.runId, checkpoint, JSON.stringify(checks), call, { allowFinished: true });
  }
  const catalog = new Map<string, SkillAuditCandidate>();
  const rules = new Set<string>();
  const routing = new Set<string>();
  for (const entry of input.cases) {
    entry.rules.forEach((id) => rules.add(id));
    entry.routing.forEach((id) => routing.add(id));
    for (const item of entry.study.auditCatalog!.candidates) {
      if (item.eligible || !catalog.has(item.id)) catalog.set(item.id, item);
    }
  }
  const shown: SkillAuditCandidate[] = [];
  let bytes = 0;
  for (const item of catalog.values()) {
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > MAX_CATALOG_BYTES || shown.length >= 96) break;
    shown.push(item);
  }
  const complete = shown.length === catalog.size && input.cases.every(({ study }) => study.auditCatalog?.complete);
  if (shown.some(({ description }) => redactSecrets(description).classes.length)) return undefined;
  const results = await checkSkillAuditCoverage({ model: input.model, modelRef: input.modelRef, checks, catalog: shown }, call);
  await input.authorize();
  const counts = { baselineOnly: 0, candidateOnly: 0, shared: 0, missedByBoth: 0, unresolvedObligations: 0, noGuidance: 0, filteredGuidance: 0 };
  const signals: SkillImprovementSignal[] = [];
  const facts = new Map(checks.map(({ id, expectedFact }) => [id, expectedFact]));
  let draftPatch: string | null | undefined;
  for (const { id, state, alternatives } of results) {
    if (state === "unresolved" || (state === "absent" && !complete)) {
      counts.unresolvedObligations++;
      continue;
    }
    const withRules = alternatives.some((set) => set.every((id) => rules.has(id)));
    const withRouting = alternatives.some((set) => set.every((id) => routing.has(id)));
    let stage: SkillImprovementStage | undefined;
    if (withRules && withRouting) counts.shared++;
    else if (withRules) counts.baselineOnly++;
    else if (withRouting) counts.candidateOnly++;
    else {
      counts.missedByBoth++;
      if (state === "absent") {
        counts.noGuidance++;
        // A manual or unauthorized skill may already cover this check.
        if (input.cases.every(({ study }) => study.auditCatalog?.guidanceKnown)) stage = "missing_guidance";
      } else if (!alternatives.some((set) => set.every((id) => catalog.get(id)?.eligible))) {
        counts.filteredGuidance++;
        stage = "candidate_filtered";
      } else stage = "selection";
    }
    if (withRules !== withRouting) stage = "selection";
    const fact = facts.get(id);
    if (stage && fact?.trim() && complete && input.cases.length === 1 && !input.run.revisions.isFork &&
        !input.run.report?.uncoveredNodes?.length && !input.run.report?.skippedReason) {
      const entry = input.collectSuggestionProofs && alternatives.length === 1 && alternatives[0]?.length === 1
        ? catalog.get(alternatives[0][0]!) : undefined;
      const path = evidence.source.path;
      const pathExclusion = stage === "candidate_filtered" ? entry?.pathExclusion : undefined;
      const canSuggestPath = pathExclusion && path && /^[A-Za-z0-9_./-]+$/u.test(path) && compileRepositoryPathRule(path)(path) &&
        !pathExclusion.rules.some((rule) => compileRepositoryPathRule(rule)(path));
      const canDraft = stage === "missing_guidance" && input.collectDraftProofs;
      const descriptionVersion = stage === "selection" && withRules && !withRouting ? entry?.descriptionVersion : undefined;
      if ((canDraft || canSuggestPath || descriptionVersion) && draftPatch === undefined) {
        draftPatch = null;
        if (evidence.source.path) {
          try {
            const patch = await readEvaluationPatchKey(input.source, input.readBody, input.run.revisions, call);
            if (patch && evaluationFamilyGroup(patch) === "optimize") draftPatch = patch;
          } catch (error) {
            call.signal.throwIfAborted();
            if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
          }
          await input.authorize();
        }
      }
      let pathAdvice: NonNullable<NonNullable<SkillImprovementSignal["proof"]>["pathAdvice"]> | undefined;
      let descriptionAdvice: NonNullable<NonNullable<SkillImprovementSignal["proof"]>["descriptionAdvice"]> | undefined;
      if (pathExclusion && canSuggestPath && path && draftPatch) {
        const group = digestStructured([entry!.id, pathExclusion.digest, path]);
        const artifact = `skill.path-proof.${group}`;
        const body = JSON.stringify({ ...pathExclusion, path } satisfies PathAdviceEvidence);
        if (!redactSecrets(body).classes.length) {
          await input.timeline.savePrivateArtifact(input.run.runId, artifact, body, call, { allowFinished: true });
          pathAdvice = { artifact, group };
        }
      }
      if (entry && descriptionVersion && draftPatch) {
        const group = digestStructured([entry.id, descriptionVersion, normalizedKnowledgeTextKey(fact)]);
        const artifact = "skill.description-proof." + group;
        const body = JSON.stringify({ id: entry.id, digest: descriptionVersion } satisfies DescriptionAdviceEvidence);
        if (!redactSecrets(body).classes.length) {
          await input.timeline.savePrivateArtifact(input.run.runId, artifact, body, call, { allowFinished: true });
          descriptionAdvice = { artifact, group };
        }
      }
      signals.push({
        stage, seed: digestStructured([normalizedKnowledgeTextKey(fact), alternatives.map((set) => digestStructured([...set].sort())).sort()]),
        ...(draftPatch && (canDraft || pathAdvice || descriptionAdvice) ? { proof: { artifact: checkpoint, checkId: id, patch: draftPatch,
          ...(pathAdvice ? { pathAdvice } : {}), ...(descriptionAdvice ? { descriptionAdvice } : {}) } } : {}),
      });
    }
  }
  const verifiedChecks = results.filter(({ state }) => state === "matched" || (state === "absent" && complete)).map(({ id }) => id);
  const labels = results.filter(({ state }) => state === "matched").map(({ alternatives }) => alternatives);
  return { counts: { ...counts, auditedObligations: results.length }, signals, verifiedChecks, labels };
}
