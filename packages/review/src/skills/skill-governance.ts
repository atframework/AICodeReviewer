import { createHash } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  SdkError,
  type Call,
  type Receipt,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
  DEFAULT_SKILL_ROUTE_CONFIG,
  parseSkillFrontmatter,
  type AuthorDescription,
  type AutomaticSkill,
  type PathDecision,
  type PurgeCheck,
  type PurgeTarget,
  type Skill,
  type SkillHints,
  type SkillSummaryRetention,
  type VisibleSkill,
} from "@aicr/plugin-sdk/skills";
import type { BlobStore, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { compileRepositoryPathRule, type PurgeBackendAdapter } from "@aicr/runtime";

const SUMMARY_COLLECTION = "skill_private_summary";
const SUMMARY_REVOCATION_COLLECTION = "skill_summary_revocation";
const SUMMARY_SCOPE_COLLECTION = "skill_summary_scope";
const SUMMARY_DISCLOSURE_COLLECTION = "skill_summary_disclosure";
const SUMMARY_CONSUMER_COLLECTION = "skill_summary_consumer";
const ORPHAN_STAGE_MS = 30 * 60_000;
const INVOCATION_COLLECTION = "skill_manual_invocation";
const workspaceFor = (call: Call) => (call.scope.workspaceUid ?? call.scope.workspaceId) as WorkspaceUid;

export type UpstreamSkillFormat = "agent-skills" | "pi" | "claude" | "codex" | "aicr";

/**
 * Validate a single `paths` glob rule per skill-invocation.md (T21, T28):
 * - Rejects empty, >4096 bytes, absolute paths, drive letters, backslashes, `.`/`..`,
 *   negation `!`, character classes `[a-z]`, and brace expansion `{a,b}`.
 */
export function validateSkillPathRule(rule: string): void {
  compileRepositoryPathRule(rule);
}

export function matchSkillPathGlob(pattern: string, repoPath: string): boolean {
  return compileRepositoryPathRule(pattern)(repoPath);
}

/**
 * Parse and normalize a skill from any of the 4 supported upstream formats (`agent-skills`,
 * `pi`, `claude`, `codex`) + native `aicr` (T21, T28, T31).
 */
export function parseUpstreamSkill(input: {
  readonly id: string;
  readonly owner: string;
  readonly directoryName: string;
  readonly markdown: string;
  readonly format: UpstreamSkillFormat;
  readonly version: string;
  readonly bodyRef: string;
  readonly scope: Skill["scope"];
  readonly requires?: readonly string[];
  readonly resourceIds?: readonly string[];
  readonly codexOpenAiYaml?: { readonly policy?: { readonly allow_implicit_invocation?: boolean } };
}): Skill {
  // Reject nested metadata.paths (skill-invocation.md §目标格式与匹配顺序)
  if (/^\s+paths:\s*/mu.test(input.markdown.split(/^---$/mu)[1] ?? "") && /metadata:/u.test(input.markdown.split(/^---$/mu)[1] ?? "")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_nested_metadata_paths_forbidden");
  }

  const codexDisableImplicit = input.codexOpenAiYaml?.policy?.allow_implicit_invocation === false;
  const parsed = parseSkillFrontmatter(input.markdown, { codexDisableImplicit });

  if (parsed.paths) {
    if (parsed.paths.length > 512) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_paths_limit_exceeded");
    }
    for (const r of parsed.paths) validateSkillPathRule(r);
  }

  const name = parsed.name ?? (input.format === "pi" ? input.directoryName : undefined);
  if (!name) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_name_required", { args: { id: input.id } });
  }

  // Claude format allows first non-empty body line as fallback description; agent-skills requires explicit description!
  let description = parsed.description;
  let origin: AuthorDescription["origin"] = "frontmatter";
  if (!description && input.format === "claude") {
    const firstLine = parsed.body
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#") && !l.includes("`!"));
    if (firstLine) {
      description = firstLine.slice(0, 512);
      origin = "first-line";
    }
  }
  if (!description) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_description_required", { args: { id: input.id } });
  }

  const allowModelAuto = !parsed.disableModelInvocation;
  const allowUserManual = parsed.userInvocable;
  const manualOnly = !allowModelAuto && allowUserManual;

  return {
    id: input.id,
    owner: input.owner,
    name,
    author: {
      description,
      origin,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      sourceFormat: input.format,
    },
    version: input.version,
    digest: digestStructured({ id: input.id, version: input.version, markdown: input.markdown, codexDisableImplicit }),
    bodyRef: input.bodyRef,
    resourceIds: input.resourceIds ?? [],
    requires: input.requires ?? [],
    invocation: {
      allowModelAuto,
      allowUserManual,
      manualOnly,
      sourcePolicy: codexDisableImplicit
        ? "codex-implicit-disabled"
        : parsed.disableModelInvocation
          ? "disable-model-invocation"
          : "default",
    },
    ...(parsed.paths ? { paths: parsed.paths } : {}),
    scope: input.scope,
  };
}
/**
 * Evaluate path matching across changed paths (including both oldPath and path on renames!).
 */
export function evaluateSkillPaths(
  skill: Skill,
  changedPaths: readonly { readonly path: string; readonly oldPath?: string }[],
): PathDecision {
  const flatPaths = changedPaths.flatMap((c) => (c.oldPath ? [c.oldPath, c.path] : [c.path]));
  const changeSetDigest = digestStructured([...flatPaths].sort());
  if (!skill.paths) {
    return { state: "unrestricted", ruleIndexes: [], changedPathRefs: flatPaths, changeSetDigest };
  }
  const matchedIndexes: number[] = [];
  const matchedRefs = new Set<string>();
  for (let i = 0; i < skill.paths.length; i += 1) {
    const matches = flatPaths.filter(compileRepositoryPathRule(skill.paths[i]!));
    if (matches.length) matchedIndexes.push(i);
    for (const path of matches) matchedRefs.add(path);
  }
  return {
    state: matchedIndexes.length > 0 ? "matched" : "missed",
    ruleIndexes: matchedIndexes,
    changedPathRefs: [...matchedRefs],
    changeSetDigest,
  };
}

export interface ThreeCatalogViews {
  /** All scanned skills (for Admin inspection only). */
  readonly adminInventory: readonly Skill[];
  /** Skills eligible for explicit user manual invocation (NEVER shown to auto selector!). */
  readonly manualMenu: readonly Skill[];
  /** Skills eligible for automatic routing / rule loading (excludes ALL disable-model-invocation / manual-only skills!). */
  readonly autoCatalog: readonly AutomaticSkill[];
  /** Session-opaque alias map `s1 -> skill.id` so models NEVER see raw paths. */
  readonly aliasToSkillId: ReadonlyMap<string, string>;
  /** Authorized force_skills that passed manual-only guard. */
  readonly forcedSkillIds: readonly string[];
  /** Conflicts detected when force_skills attempted to include a manual-only skill (T21/T28). */
  readonly forceConflicts: readonly { readonly skillName: string; readonly reasonCode: string }[];
}

/**
 * Build the 3 strictly separated skill views (skill-invocation.md & skill-routing.md, T21, T28, T31).
 * Manual-only skills NEVER leak into `autoCatalog` OR `forcedSkillIds`!
 */
export function buildSeparatedSkillCatalogs(input: {
  readonly skills: readonly Skill[];
  readonly changedPaths: readonly { readonly path: string; readonly oldPath?: string }[];
  readonly forceSkills?: readonly string[];
  readonly summariesBySkillId?: ReadonlyMap<string, SkillHints>;
  readonly useSummaries?: boolean;
}): ThreeCatalogViews {
  const adminInventory = [...input.skills];
  const manualMenu = input.skills.filter((s) => s.invocation.allowUserManual);
  const autoCatalog: AutomaticSkill[] = [];
  const aliasToSkillId = new Map<string, string>();
  const forcedSkillIds: string[] = [];
  const forceConflicts: { readonly skillName: string; readonly reasonCode: string }[] = [];
  const forceSet = new Set(input.forceSkills ?? []);

  let aliasCounter = 0;
  for (const skill of input.skills) {
    // STRICT ENFORCEMENT: manual-only / !allowModelAuto NEVER enters autoCatalog or force_skills!
    if (!skill.invocation.allowModelAuto) {
      if (forceSet.has(skill.name) || forceSet.has(skill.id)) {
        forceConflicts.push({ skillName: skill.name, reasonCode: "manual_only_cannot_be_force_loaded" });
      }
      continue;
    }

    if (forceSet.has(skill.name) || forceSet.has(skill.id)) {
      forcedSkillIds.push(skill.id);
      continue;
    }

    const pathDecision = evaluateSkillPaths(skill, input.changedPaths);
    if (pathDecision.state === "missed") continue;

    aliasCounter += 1;
    const aliasId = `s${aliasCounter}`;
    aliasToSkillId.set(aliasId, skill.id);

    const summary = input.useSummaries ? input.summariesBySkillId?.get(skill.id) : undefined;
    const parts = [
      `Author: ${skill.author.description}`,
      ...(skill.author.whenToUse ? [`When: ${skill.author.whenToUse}`] : []),
      ...(summary ? [`Hints: ${summary.summary}`] : []),
    ];

    const vis: VisibleSkill = {
      id: aliasId,
      name: skill.name,
      preview: parts.join(" | "),
      needsDescription: false,
    };
    autoCatalog.push({
      ...vis,
      matchReason: pathDecision.state === "unrestricted" ? "repository" : "path",
      pathDecision,
    });
  }

  return { adminInventory, manualMenu, autoCatalog, aliasToSkillId, forcedSkillIds, forceConflicts };
}

// ---------------------------------------------------------------------------
// Explicit Manual Skill Invocation (T21, T22, T28)
// ---------------------------------------------------------------------------

export interface SkillCommandInput {
  readonly operationId: string;
  readonly executionId: string;
  readonly nodeId: string;
  readonly expectedLeaf: string;
  readonly issuerRef: string;
  readonly selections: readonly { readonly id: string; readonly digest: string; readonly args: Record<string, unknown> }[];
}

export type ManualSkillPolicy = Pick<Skill, "id" | "name" | "digest" | "requires" | "invocation">;

/** Resolve the entire consented group before any body is read or activated. */
export function resolveManualSkillSelection<T extends ManualSkillPolicy>(
  availableSkills: readonly T[],
  selections: SkillCommandInput["selections"],
  active: ReadonlySet<string> = new Set(),
): readonly T[] {
  const selected = new Map(selections.map((selection) => [selection.id, selection]));
  const limit = DEFAULT_SKILL_ROUTE_CONFIG.max_optional_skills_per_node;
  if (!selected.size || selected.size !== selections.length || selected.size > limit) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_selection_invalid");
  }
  const byId = new Map(availableSkills.map((skill) => [skill.id, skill]));
  const byName = new Map<string, T | null>();
  for (const skill of availableSkills) byName.set(skill.name, byName.has(skill.name) ? null : skill);
  for (const [id, selection] of selected) {
    const skill = byId.get(id);
    if (!skill?.invocation.allowUserManual || skill.digest !== selection.digest) {
      throw createSdkError(ErrorCode.Denied, "errors.skill_manual_invocation_denied", { args: { skillId: id } });
    }
  }

  const expanded = new Map<string, T>();
  const visiting = new Set<string>();
  function visit(skill: T) {
    if (expanded.has(skill.id) || active.has(skill.id)) return;
    if (visiting.has(skill.id)) throw createSdkError(ErrorCode.InvalidContract, "errors.skill_dependency_cycle");
    if (expanded.size + visiting.size >= limit) throw createSdkError(ErrorCode.QuotaExceeded, "errors.skill_activation_budget_exceeded");
    visiting.add(skill.id);
    for (const name of skill.requires) {
      const dependency = byId.get(name) ?? byName.get(name);
      if (!dependency || (!dependency.invocation.allowModelAuto && !selected.has(dependency.id) && !active.has(dependency.id))) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_manual_dependency_consent_required", {
          args: { skillId: skill.id, dependencyId: name },
        });
      }
      visit(dependency);
    }
    visiting.delete(skill.id);
    expanded.set(skill.id, skill);
  }
  for (const id of selected.keys()) visit(byId.get(id)!);
  return [...expanded.values()];
}

export interface SkillActivationRecord {
  readonly invocationId: string;
  readonly workspaceUid: WorkspaceUid;
  readonly commandDigest: string;
  readonly executionId: string;
  readonly nodeId: string;
  readonly originLeaf: string;
  readonly skillIds: readonly string[];
  readonly issuerRef: string;
  readonly state: "active" | "revoked" | "closed";
  readonly createdAt: number;
}

export class ManualSkillInvocationManager {
  private readonly store: StateStore;
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  /**
   * Authorize and activate an explicit user manual invocation (T21, T22).
   * Enforces:
   * - `expectedLeaf` exact match (409 Conflict on drift)
   * - every selected skill allows manual invocation & digest matches
   * - if skill A requires manual-only skill B, user MUST explicitly select B in the same command!
   */
  async invokeManual(input: {
    readonly command: SkillCommandInput;
    readonly currentLeaf: string;
    readonly availableSkills: readonly Skill[];
  }, call: Call): Promise<SkillActivationRecord> {
    const { command } = input;
    const workspaceUid = workspaceFor(call);
    const invocationId = `skinv-${digestStructured([workspaceUid, command.issuerRef, command.operationId])}`;
    const key = { collection: INVOCATION_COLLECTION, key: invocationId };
    const commandDigest = digestStructured(command);
    const readPrior = async () => {
      const existing = await this.store.read<SkillActivationRecord>(key, call);
      if (existing && existing.value.commandDigest !== commandDigest) {
        throw createSdkError(ErrorCode.Conflict, "errors.skill_invocation_payload_conflict");
      }
      return existing?.value;
    };
    const prior = await readPrior();
    if (prior) return prior;
    if (input.command.expectedLeaf !== input.currentLeaf) {
      throw createSdkError(ErrorCode.Conflict, "errors.skill_invoke_leaf_mismatch", {
        args: { expected: input.command.expectedLeaf, actual: input.currentLeaf },
      });
    }
    const skillIds = resolveManualSkillSelection(input.availableSkills, command.selections).map(({ id }) => id);

    const rec: SkillActivationRecord = {
      invocationId,
      workspaceUid,
      commandDigest,
      executionId: input.command.executionId,
      nodeId: input.command.nodeId,
      originLeaf: input.currentLeaf,
      skillIds,
      issuerRef: input.command.issuerRef,
      state: "active",
      createdAt: this.now(),
    };
    try {
      await this.store.commit({
        preconditions: [{ ...key, expectedVersion: null }],
        mutations: [{ ...key, op: "put", value: rec }],
      }, call);
    } catch (error) {
      if (error instanceof SdkError && error.code === ErrorCode.Conflict) {
        const winner = await readPrior();
        if (winner) return winner;
      }
      throw error;
    }
    return rec;
  }

  /**
   * Verify activation is STILL valid for `(executionId, nodeId)` — NEVER inherited by forked/subagent executions!
   */
  async isActivationValid(input: { readonly invocationId: string; readonly executionId: string; readonly nodeId: string }, call: Call): Promise<boolean> {
    const row = await this.store.read<SkillActivationRecord>({ collection: INVOCATION_COLLECTION, key: input.invocationId }, call);
    if (!row || row.value.workspaceUid !== workspaceFor(call) || row.value.state !== "active") return false;
    return row.value.executionId === input.executionId && row.value.nodeId === input.nodeId;
  }

  async revokeActivation(invocationId: string, call: Call): Promise<void> {
    const row = await this.store.read<SkillActivationRecord>({ collection: INVOCATION_COLLECTION, key: invocationId }, call);
    if (!row || row.value.state === "revoked") return;
    if (row.value.workspaceUid !== workspaceFor(call)) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
    await this.store.commit(
      {
        preconditions: [{ collection: INVOCATION_COLLECTION, key: invocationId, expectedVersion: row.version }],
        mutations: [{ collection: INVOCATION_COLLECTION, op: "put", key: invocationId, value: { ...row.value, state: "revoked" } satisfies SkillActivationRecord }],
      },
      call,
    );
  }
}

// ---------------------------------------------------------------------------
// Workspace-Private Skill Summary Manager + Immediate Revocation & Verified Purge (T33-T35, T40, T41)
// ---------------------------------------------------------------------------

export interface StoredSkillSummary {
  readonly workspaceUid: WorkspaceUid;
  readonly scopeUid: string;
  readonly skillUid: string;
  readonly sourceGeneration: number;
  readonly summaryGeneration: number;
  readonly locale: string;
  readonly hints: SkillHints;
  readonly status: "ready" | "revoked" | "purging" | "verified";
  readonly revokedAtSeq?: number;
  readonly updatedAt: number;
}

interface SummaryLifecycle {
  readonly revokedUpToSourceGen: number;
  readonly revocationSeq: number;
  readonly lastSummaryGeneration: number;
}

interface SummaryScope {
  readonly scope: string;
  readonly sourceGeneration: number;
  readonly startedAt: number;
  readonly summaryKey: string;
  readonly summaryGeneration: number;
  readonly published?: boolean;
}

type EncryptedSummary = Omit<StoredSkillSummary, "hints"> & {
  readonly keyScope: string;
  readonly blobVersion: string;
};

type SummaryDisclosureRef = Pick<StoredSkillSummary, "skillUid" | "scopeUid" | "sourceGeneration" | "summaryGeneration">;
interface SummaryDisclosure {
  readonly workspaceUid: WorkspaceUid;
  readonly refs: readonly { readonly key: string; readonly generation: number }[];
  readonly resourceSnapshotId?: string;
}

/**
 * Validate model-generated SkillHints against the exact 1-based line range of trusted SKILL.md body!
 */
export function validateSkillHintsAgainstBody(hints: SkillHints, bodyMarkdown: string): void {
  const lines = bodyMarkdown.split(/\r?\n/u);
  for (const cite of hints.lineCitations) {
    if (cite.lineStart < 1 || cite.lineEnd < cite.lineStart || cite.lineEnd > lines.length) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_hint_line_out_of_bounds", {
        args: { lineStart: cite.lineStart, lineEnd: cite.lineEnd, totalLines: lines.length },
      });
    }
  }
  const lowerBody = bodyMarkdown.toLowerCase();
  for (const kw of hints.keywords) {
    if (!lowerBody.includes(kw.toLowerCase())) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_hint_term_not_in_body", { args: { keyword: kw } });
    }
  }
}

export class WorkspaceSkillSummaryManager {
  private readonly store: StateStore;
  private readonly blobs: BlobStore;
  private readonly purgeBackend: PurgeBackendAdapter;
  private readonly now: () => number;

  constructor(store: StateStore, storage: { readonly blobs: BlobStore; readonly purgeBackend: PurgeBackendAdapter }, now: () => number = Date.now) {
    this.store = store;
    this.blobs = storage.blobs;
    this.purgeBackend = storage.purgeBackend;
    this.now = now;
  }

  private key(workspaceUid: string, scopeUid: string, skillUid: string): string {
    return digestStructured([workspaceUid, scopeUid, skillUid]);
  }

  private async purgeScope(scope: string): Promise<boolean> {
    await this.purgeBackend.deleteScope({ scope, locations: [] });
    return this.purgeBackend.verifyPurged({ scope, locations: [] });
  }

  async publishSummary(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly scopeUid: string;
    readonly skill: Skill;
    readonly bodyMarkdown: string;
    readonly sourceGeneration: number;
    readonly locale: string;
    readonly hints: SkillHints;
  }, call: Call): Promise<StoredSkillSummary> {
    if (input.workspaceUid !== workspaceFor(call)) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
    // Manual-only skills MUST NEVER enter summary generation or publication!
    if (!input.skill.invocation.allowModelAuto) {
      throw createSdkError(ErrorCode.Denied, "errors.manual_only_skill_summary_forbidden");
    }
    validateSkillHintsAgainstBody(input.hints, input.bodyMarkdown);

    const k = this.key(input.workspaceUid, input.scopeUid, input.skill.id);
    // Check revocation barrier: late writes for a revoked sourceGeneration are strictly REJECTED! (T33, T40)
    const revocationKey = { collection: SUMMARY_REVOCATION_COLLECTION, key: k };
    const revRow = await this.store.read<SummaryLifecycle>(revocationKey, call);
    if (revRow && input.sourceGeneration <= revRow.value.revokedUpToSourceGen) {
      throw createSdkError(ErrorCode.Conflict, "errors.skill_summary_late_write_rejected", {
        args: { sourceGen: input.sourceGeneration, revokedUpTo: revRow.value.revokedUpToSourceGen },
      });
    }

    const summaryKey = { collection: SUMMARY_COLLECTION, key: k };
    const existing = await this.store.read<EncryptedSummary>(summaryKey, call);
    if (existing && existing.value.sourceGeneration > input.sourceGeneration) {
      throw createSdkError(ErrorCode.Conflict, "errors.skill_summary_late_write_rejected");
    }
    const nextSummaryGen = Math.max(existing?.value.summaryGeneration ?? 0, revRow?.value.lastSummaryGeneration ?? 0) + 1;
    const keyScope = `workspace:${input.workspaceUid}/skill-summary/${k}/${nextSummaryGen}`;
    const scopeRow = { collection: SUMMARY_SCOPE_COLLECTION, key: `${k}:${nextSummaryGen}` };
    const stage = {
      scope: keyScope, startedAt: this.now(), sourceGeneration: input.sourceGeneration, summaryKey: k, summaryGeneration: nextSummaryGen,
    } satisfies SummaryScope;
    const replaceOldSource = existing && existing.value.sourceGeneration < input.sourceGeneration;
    const lifecycle = {
      revokedUpToSourceGen: Math.max(revRow?.value.revokedUpToSourceGen ?? 0, replaceOldSource ? existing.value.sourceGeneration : 0),
      revocationSeq: (revRow?.value.revocationSeq ?? 0) + (replaceOldSource ? 1 : 0),
      lastSummaryGeneration: nextSummaryGen,
    } satisfies SummaryLifecycle;
    await this.store.commit({
      preconditions: [
        { ...revocationKey, expectedVersion: revRow?.version ?? null },
        { ...summaryKey, expectedVersion: existing?.version ?? null },
        { ...scopeRow, expectedVersion: null },
      ],
      mutations: [
        { ...revocationKey, op: "put", value: lifecycle },
        { ...scopeRow, op: "put", value: stage },
        ...(replaceOldSource ? [{ ...summaryKey, op: "delete" as const }] : []),
      ],
    }, call);
    const record: StoredSkillSummary = {
      workspaceUid: input.workspaceUid,
      scopeUid: input.scopeUid,
      skillUid: input.skill.id,
      sourceGeneration: input.sourceGeneration,
      summaryGeneration: nextSummaryGen,
      locale: input.locale,
      hints: input.hints,
      status: "ready",
      updatedAt: this.now(),
    };
    const { hints, ...metadata } = record;
    let published = false;
    const upload = await this.blobs.begin({ scope: keyScope, mediaType: "application/json" }, call);
    try {
      const body = Buffer.from(JSON.stringify(hints), "utf8");
      const { partRef } = await this.blobs.part({
        uploadId: upload.uploadId, index: 1, digest: createHash("sha256").update(body).digest("hex"), body,
      }, call);
      const { version } = await this.blobs.complete({ uploadId: upload.uploadId, parts: [partRef] }, call);
      await this.store.commit({
        preconditions: [
          { ...revocationKey, expectedVersion: (revRow?.version ?? 0) + 1 },
          { ...summaryKey, expectedVersion: replaceOldSource ? null : existing?.version ?? null },
        ],
        mutations: [
          { ...summaryKey, op: "put", value: { ...metadata, keyScope, blobVersion: version } satisfies EncryptedSummary },
          { ...scopeRow, op: "put", value: { ...stage, published: true } satisfies SummaryScope },
        ],
      }, call);
      published = true;
    } finally {
      if (!published) {
        await this.blobs.abort(upload.uploadId, call);
        await this.purgeScope(keyScope).catch(() => false);
      }
    }
    if (existing) {
      await this.purgeScope(existing.value.keyScope).catch(() => false);
      await this.purgeDisclosures(k, existing.value.summaryGeneration, call).catch(() => false);
    }
    return record;
  }

  /**
   * Read summary ONLY for the exact (workspaceUid, scopeUid, skillUid, expectedSourceGen).
   * Cross-workspace reads or revoked versions return `null` IMMEDIATELY (T33, T40).
   */
  async readActiveSummary(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly scopeUid: string;
    readonly skillUid: string;
    readonly expectedSourceGen: number;
  }, call: Call): Promise<StoredSkillSummary | null> {
    if (input.workspaceUid !== workspaceFor(call)) return null;
    const k = this.key(input.workspaceUid, input.scopeUid, input.skillUid);
    const row = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
    if (!row || row.value.status !== "ready" || row.value.sourceGeneration !== input.expectedSourceGen) {
      return null;
    }
    const revRow = await this.store.read<SummaryLifecycle>({ collection: SUMMARY_REVOCATION_COLLECTION, key: k }, call);
    if (revRow && input.expectedSourceGen <= revRow.value.revokedUpToSourceGen) return null;
    const { keyScope, blobVersion, ...metadata } = row.value;
    if ((await this.blobs.head(blobVersion, call))?.scope !== keyScope) return null;
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of this.blobs.read({ version: blobVersion }, call)) chunks.push(chunk);
      const latest = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
      if (latest?.version !== row.version || latest.value.blobVersion !== blobVersion) return null;
      return { ...metadata, hints: JSON.parse(Buffer.concat(chunks).toString("utf8")) as SkillHints };
    } catch (error) {
      if (error instanceof SdkError && (error.code === ErrorCode.Expired || error.code === ErrorCode.NotFound || error.code === ErrorCode.Denied)) return null;
      throw error;
    }
  }

  /** Register the exact inputs of a model selection before exposing its private prompt. */
  async registerDisclosure(runId: string, refs: readonly SummaryDisclosureRef[], call: Call, resourceSnapshotId?: string): Promise<string> {
    const workspaceUid = workspaceFor(call);
    const references = new Map(refs.map((ref) => [this.key(workspaceUid, ref.scopeUid, ref.skillUid), ref]));
    const disclosureId = digestStructured([runId, call.operationId, resourceSnapshotId ?? null, [...references]]);
    const scope = `timeline:${workspaceUid}:${runId}:skill-selection:${disclosureId}`;
    const disclosureKey = { collection: SUMMARY_DISCLOSURE_COLLECTION, key: scope };
    const preconditions = [{ ...disclosureKey, expectedVersion: null as number | null }];
    const uses = [];
    for (const [key, ref] of references) {
      const summary = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key }, call);
      const lifecycle = await this.store.read<SummaryLifecycle>({ collection: SUMMARY_REVOCATION_COLLECTION, key }, call);
      if (!summary || !lifecycle || summary.value.workspaceUid !== workspaceUid ||
          summary.value.summaryGeneration !== ref.summaryGeneration || summary.value.sourceGeneration !== ref.sourceGeneration ||
          ref.sourceGeneration <= lifecycle.value.revokedUpToSourceGen) {
        throw createSdkError(ErrorCode.Expired, "errors.skill_summary_disclosure_revoked");
      }
      preconditions.push({ collection: SUMMARY_COLLECTION, key, expectedVersion: summary.version },
        { collection: SUMMARY_REVOCATION_COLLECTION, key, expectedVersion: lifecycle.version });
      uses.push({ key, generation: ref.summaryGeneration });
    }
    if (!uses.length) throw createSdkError(ErrorCode.InvalidContract, "errors.skill_summary_disclosure_empty");
    await this.store.commit({
      preconditions,
      mutations: [
        { ...disclosureKey, op: "put", value: { workspaceUid, refs: uses,
          ...(resourceSnapshotId ? { resourceSnapshotId } : {}) } satisfies SummaryDisclosure },
        ...uses.map(({ key, generation }) => ({
          collection: SUMMARY_CONSUMER_COLLECTION, key: `${key}:${generation}:${disclosureId}`, op: "put" as const, value: scope,
        })),
      ],
    }, call);
    return scope;
  }

  async assertDisclosure(scope: string, call: Call): Promise<string | undefined> {
    const disclosure = await this.store.read<SummaryDisclosure>({ collection: SUMMARY_DISCLOSURE_COLLECTION, key: scope }, call);
    if (!disclosure || disclosure.value.workspaceUid !== workspaceFor(call)) {
      throw createSdkError(ErrorCode.Expired, "errors.skill_summary_disclosure_revoked");
    }
    for (const { key, generation } of disclosure.value.refs) {
      const summary = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key }, call);
      if (summary?.value.summaryGeneration !== generation) throw createSdkError(ErrorCode.Expired, "errors.skill_summary_disclosure_revoked");
    }
    return disclosure.value.resourceSnapshotId;
  }

  private async purgeDisclosures(summaryKey: string, generation: number, call: Call): Promise<boolean> {
    let cursor: string | undefined;
    let complete = true;
    do {
      const page = await this.store.scan<string>({
        collection: SUMMARY_CONSUMER_COLLECTION, limit: 256, prefix: `${summaryKey}:${generation}:`, ...(cursor ? { cursor } : {}),
      }, call);
      for (const row of page.items) {
        if (!await this.purgeScope(row.value).catch(() => false)) {
          complete = false;
          continue;
        }
        await this.store.commit({
          preconditions: [{ collection: SUMMARY_CONSUMER_COLLECTION, key: row.key, expectedVersion: row.version }],
          mutations: [
            { collection: SUMMARY_DISCLOSURE_COLLECTION, key: row.value, op: "delete" },
            { collection: SUMMARY_CONSUMER_COLLECTION, key: row.key, op: "delete" },
          ],
        }, call).catch((error: unknown) => {
          if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
        });
      }
      cursor = page.next;
    } while (cursor);
    return complete;
  }

  /**
   * Atomic revocation barrier (T40, T41):
   * Immediately blocks reads, search, replay, and late writes for this `(workspaceUid, scopeUid, skillUid)`
   * up to `revokedUpToSourceGen` WITHOUT touching any other workspace's same-named skill!
   * Marks `"verified"` ONLY after EVERY retention backend confirms `clean === true`!
   */
  async revokeAndPurge(input: {
    readonly workspaceUid: WorkspaceUid;
    readonly scopeUid: string;
    readonly skillUid: string;
    readonly revokedUpToSourceGen: number;
    readonly retentionBackends: readonly SkillSummaryRetention[];
  }, call: Call): Promise<{ readonly revocationSeq: number; readonly status: "purging" | "verified"; readonly checks: readonly PurgeCheck[] }> {
    if (input.workspaceUid !== workspaceFor(call)) throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
    const k = this.key(input.workspaceUid, input.scopeUid, input.skillUid);
    const revRow = await this.store.read<SummaryLifecycle>(
      { collection: SUMMARY_REVOCATION_COLLECTION, key: k },
      call,
    );
    const nextSeq = (revRow?.value.revocationSeq ?? 0) + 1;
    const nextUpTo = Math.max(revRow?.value.revokedUpToSourceGen ?? 0, input.revokedUpToSourceGen);
    const sumRow = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
    const revokeCurrent = sumRow && sumRow.value.sourceGeneration <= nextUpTo;

    // Step 1: Atomic revocation barrier commit — read access is blocked from THIS instant!
    await this.store.commit(
      {
        preconditions: [
          { collection: SUMMARY_REVOCATION_COLLECTION, key: k, expectedVersion: revRow ? revRow.version : null },
          { collection: SUMMARY_COLLECTION, key: k, expectedVersion: sumRow?.version ?? null },
        ],
        mutations: [
          { collection: SUMMARY_REVOCATION_COLLECTION, op: "put", key: k, value: {
            revokedUpToSourceGen: nextUpTo, revocationSeq: nextSeq,
            lastSummaryGeneration: Math.max(revRow?.value.lastSummaryGeneration ?? 0, sumRow?.value.summaryGeneration ?? 0),
          } satisfies SummaryLifecycle },
          ...(revokeCurrent ? [{ collection: SUMMARY_COLLECTION, op: "delete" as const, key: k }] : []),
        ],
      },
      call,
    );

    // Step 2: Execute purge + verify on every registered backend (multi-backend verified purge!)
    const target: PurgeTarget = {
      workspaceUid: input.workspaceUid,
      scope: input.scopeUid,
      skillId: input.skillUid,
      sourceVersion: String(nextUpTo),
      revocationSeq: nextSeq,
    };
    const checks: PurgeCheck[] = [];
    let allClean = true;
    for await (const row of this.scopes(call, k)) {
      if (row.value.sourceGeneration > nextUpTo) continue;
      const verified = await this.purgeScope(row.value.scope).catch(() => false) &&
        await this.purgeDisclosures(row.value.summaryKey, row.value.summaryGeneration, call).catch(() => false);
      // A writer may have staged ciphertext before key revocation. Retain the
      // record until the writer's horizon passes so the sweep can verify again.
      const writerFinished = row.value.published === true || this.now() - row.value.startedAt >= ORPHAN_STAGE_MS;
      if (verified && writerFinished) await this.removeScopeRecord(row, call);
      allClean &&= verified && writerFinished;
    }
    for (const backend of input.retentionBackends) {
      try {
        await backend.purge(target, undefined, call);
        const chk = await backend.verify(target, undefined, call);
        checks.push(chk);
        if (!chk.clean || chk.remainingCount > 0) allClean = false;
      } catch {
        allClean = false;
        checks.push({ clean: false, remainingCount: 1, backendId: "failed_backend", verifiedAt: this.now() });
      }
    }

    const finalStatus = allClean ? "verified" : "purging";
    return { revocationSeq: nextSeq, status: finalStatus, checks };
  }

  private async *scopes(call: Call, prefix?: string) {
    let cursor: string | undefined;
    do {
      const page = await this.store.scan<SummaryScope>({
        collection: SUMMARY_SCOPE_COLLECTION, limit: 256, ...(prefix ? { prefix: `${prefix}:` } : {}), ...(cursor ? { cursor } : {}),
      }, call);
      yield* page.items;
      cursor = page.next;
    } while (cursor);
  }

  private async removeScopeRecord(row: { readonly key: string; readonly version: number }, call: Call) {
    const target = { collection: SUMMARY_SCOPE_COLLECTION, key: row.key };
    await this.store.commit({
      preconditions: [{ ...target, expectedVersion: row.version }],
      mutations: [{ ...target, op: "delete" }],
    }, call).catch((error: unknown) => {
      if (!(error instanceof SdkError && error.code === ErrorCode.Conflict)) throw error;
    });
  }

  async sweepStaged(call: Call): Promise<void> {
    if (call.scope.workspaceId !== "system") throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
    for await (const row of this.scopes(call)) {
      if (this.now() - row.value.startedAt < ORPHAN_STAGE_MS) continue;
      const record = await this.store.read<EncryptedSummary>({ collection: SUMMARY_COLLECTION, key: row.value.summaryKey }, call);
      if (record?.value.keyScope === row.value.scope) continue;
      if (await this.purgeScope(row.value.scope).catch(() => false) &&
          await this.purgeDisclosures(row.value.summaryKey, row.value.summaryGeneration, call).catch(() => false)) await this.removeScopeRecord(row, call);
    }
  }
}

export function createInMemorySummaryRetentionBackend(backendId: string, storedKeys: Set<string>, now: () => number = Date.now): SkillSummaryRetention {
  function matches(target: PurgeTarget, key: string): boolean {
    const prefix = `${target.workspaceUid}:${target.scope}:${target.skillId}:v`;
    if (!key.startsWith(prefix)) return false;
    const version = key.slice(prefix.length).split(":", 1)[0] ?? "";
    return /^\d+$/u.test(version) && (target.sourceVersion === undefined || Number(version) <= Number(target.sourceVersion));
  }
  return {
    async purge(target, _cursor, call): Promise<Receipt> {
      for (const k of [...storedKeys]) {
        if (matches(target, k)) storedKeys.delete(k);
      }
      return { id: `purge-${backendId}-${target.revocationSeq}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(target) };
    },
    async verify(target): Promise<PurgeCheck> {
      const remaining = [...storedKeys].filter((k) => matches(target, k)).length;
      return { clean: remaining === 0, remainingCount: remaining, backendId, verifiedAt: now() };
    },
  };
}
