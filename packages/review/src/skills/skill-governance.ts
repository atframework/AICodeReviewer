import { randomUUID } from "node:crypto";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type Call,
  type Receipt,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import {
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
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";

const SUMMARY_COLLECTION = "skill_private_summary";
const SUMMARY_REVOCATION_COLLECTION = "skill_summary_revocation";
const INVOCATION_COLLECTION = "skill_manual_invocation";

export type UpstreamSkillFormat = "agent-skills" | "pi" | "claude" | "codex" | "aicr";

/**
 * Validate a single `paths` glob rule per skill-invocation.md (T21, T28):
 * - Rejects empty, >4096 bytes, absolute paths, drive letters, backslashes, `.`/`..`,
 *   negation `!`, character classes `[a-z]`, and brace expansion `{a,b}`.
 */
export function validateSkillPathRule(rule: string): void {
  if (!rule || Buffer.byteLength(rule, "utf8") > 4096) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_size", { args: { rule } });
  }
  if (
    rule.startsWith("/") ||
    /^[A-Za-z]:/u.test(rule) ||
    rule.includes("\\") ||
    rule.startsWith("!") ||
    /[[\]{}]/u.test(rule)
  ) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_syntax_forbidden", { args: { rule } });
  }
  const segs = rule.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_segment_invalid", { args: { rule } });
  }
}

export function matchSkillPathGlob(pattern: string, repoPath: string): boolean {
  const regexStr = pattern
    .replace(/[.+^$()|]/gu, "\\$&")
    .replace(/\*\*\//gu, "\u0001")
    .replace(/\*\*/gu, "\u0002")
    .replace(/\*/gu, "[^/]*")
    .replace(/\?/gu, "[^/]")
    .replaceAll("\u0001", "(?:.*/)?")
    .replaceAll("\u0002", ".*");
  return new RegExp(`^${regexStr}$`, "u").test(repoPath);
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
    const rule = skill.paths[i]!;
    for (const p of flatPaths) {
      if (matchSkillPathGlob(rule, p)) {
        if (!matchedIndexes.includes(i)) matchedIndexes.push(i);
        matchedRefs.add(p);
      }
    }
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

export interface SkillActivationRecord {
  readonly invocationId: string;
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
    if (input.command.expectedLeaf !== input.currentLeaf) {
      throw createSdkError(ErrorCode.Conflict, "errors.skill_invoke_leaf_mismatch", {
        args: { expected: input.command.expectedLeaf, actual: input.currentLeaf },
      });
    }
    const byId = new Map(input.availableSkills.map((s) => [s.id, s]));
    const selectedIds = new Set(input.command.selections.map((s) => s.id));

    for (const sel of input.command.selections) {
      const skill = byId.get(sel.id);
      if (!skill || !skill.invocation.allowUserManual || skill.digest !== sel.digest) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_manual_invocation_denied", { args: { skillId: sel.id } });
      }
      // Dependency chain check: any manual-only dependency MUST also be explicitly consented by the user!
      for (const reqId of skill.requires) {
        const dep = byId.get(reqId);
        if (dep && !dep.invocation.allowModelAuto && !selectedIds.has(dep.id)) {
          throw createSdkError(ErrorCode.Denied, "errors.skill_manual_dependency_consent_required", {
            args: { skillId: skill.id, dependencyId: dep.id },
          });
        }
      }
    }

    const invocationId = `skinv-${randomUUID()}`;
    const rec: SkillActivationRecord = {
      invocationId,
      executionId: input.command.executionId,
      nodeId: input.command.nodeId,
      originLeaf: input.currentLeaf,
      skillIds: [...selectedIds],
      issuerRef: input.command.issuerRef,
      state: "active",
      createdAt: this.now(),
    };
    await this.store.commit(
      {
        preconditions: [{ collection: INVOCATION_COLLECTION, key: invocationId, expectedVersion: null }],
        mutations: [{ collection: INVOCATION_COLLECTION, op: "put", key: invocationId, value: rec }],
      },
      call,
    );
    return rec;
  }

  /**
   * Verify activation is STILL valid for `(executionId, nodeId)` — NEVER inherited by forked/subagent executions!
   */
  async isActivationValid(input: { readonly invocationId: string; readonly executionId: string; readonly nodeId: string }, call: Call): Promise<boolean> {
    const row = await this.store.read<SkillActivationRecord>({ collection: INVOCATION_COLLECTION, key: input.invocationId }, call);
    if (!row || row.value.state !== "active") return false;
    return row.value.executionId === input.executionId && row.value.nodeId === input.nodeId;
  }

  async revokeActivation(invocationId: string, call: Call): Promise<void> {
    const row = await this.store.read<SkillActivationRecord>({ collection: INVOCATION_COLLECTION, key: invocationId }, call);
    if (!row || row.value.state === "revoked") return;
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
  private readonly now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private key(workspaceUid: string, scopeUid: string, skillUid: string): string {
    return `${workspaceUid}:${scopeUid}:${skillUid}`;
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
    // Manual-only skills MUST NEVER enter summary generation or publication!
    if (!input.skill.invocation.allowModelAuto) {
      throw createSdkError(ErrorCode.Denied, "errors.manual_only_skill_summary_forbidden");
    }
    validateSkillHintsAgainstBody(input.hints, input.bodyMarkdown);

    const k = this.key(input.workspaceUid, input.scopeUid, input.skill.id);
    // Check revocation barrier: late writes for a revoked sourceGeneration are strictly REJECTED! (T33, T40)
    const revRow = await this.store.read<{ readonly revokedUpToSourceGen: number; readonly revocationSeq: number }>(
      { collection: SUMMARY_REVOCATION_COLLECTION, key: k },
      call,
    );
    if (revRow && input.sourceGeneration <= revRow.value.revokedUpToSourceGen) {
      throw createSdkError(ErrorCode.Conflict, "errors.skill_summary_late_write_rejected", {
        args: { sourceGen: input.sourceGeneration, revokedUpTo: revRow.value.revokedUpToSourceGen },
      });
    }

    const existing = await this.store.read<StoredSkillSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
    const nextSummaryGen = (existing?.value.summaryGeneration ?? 0) + 1;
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
    await this.store.commit(
      {
        preconditions: [{ collection: SUMMARY_COLLECTION, key: k, expectedVersion: existing ? existing.version : null }],
        mutations: [{ collection: SUMMARY_COLLECTION, op: "put", key: k, value: record }],
      },
      call,
    );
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
    const k = this.key(input.workspaceUid, input.scopeUid, input.skillUid);
    const revRow = await this.store.read<{ readonly revokedUpToSourceGen: number }>(
      { collection: SUMMARY_REVOCATION_COLLECTION, key: k },
      call,
    );
    if (revRow && input.expectedSourceGen <= revRow.value.revokedUpToSourceGen) {
      return null;
    }
    const row = await this.store.read<StoredSkillSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
    if (!row || row.value.status !== "ready" || row.value.sourceGeneration !== input.expectedSourceGen) {
      return null;
    }
    return row.value;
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
    const k = this.key(input.workspaceUid, input.scopeUid, input.skillUid);
    const revRow = await this.store.read<{ readonly revokedUpToSourceGen: number; readonly revocationSeq: number }>(
      { collection: SUMMARY_REVOCATION_COLLECTION, key: k },
      call,
    );
    const nextSeq = (revRow?.value.revocationSeq ?? 0) + 1;
    const nextUpTo = Math.max(revRow?.value.revokedUpToSourceGen ?? 0, input.revokedUpToSourceGen);
    const sumRow = await this.store.read<StoredSkillSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);

    // Step 1: Atomic revocation barrier commit — read access is blocked from THIS instant!
    await this.store.commit(
      {
        preconditions: [
          { collection: SUMMARY_REVOCATION_COLLECTION, key: k, expectedVersion: revRow ? revRow.version : null },
          ...(sumRow ? [{ collection: SUMMARY_COLLECTION, key: k, expectedVersion: sumRow.version }] : []),
        ],
        mutations: [
          { collection: SUMMARY_REVOCATION_COLLECTION, op: "put", key: k, value: { revokedUpToSourceGen: nextUpTo, revocationSeq: nextSeq } },
          ...(sumRow
            ? [{ collection: SUMMARY_COLLECTION, op: "put" as const, key: k, value: { ...sumRow.value, status: "purging" as const, revokedAtSeq: nextSeq, updatedAt: this.now() } }]
            : []),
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
    if (allClean && sumRow) {
      const latest = await this.store.read<StoredSkillSummary>({ collection: SUMMARY_COLLECTION, key: k }, call);
      if (latest) {
        await this.store.commit(
          {
            preconditions: [{ collection: SUMMARY_COLLECTION, key: k, expectedVersion: latest.version }],
            mutations: [{ collection: SUMMARY_COLLECTION, op: "put", key: k, value: { ...latest.value, status: "verified" as const, updatedAt: this.now() } }],
          },
          call,
        );
      }
    }

    return { revocationSeq: nextSeq, status: finalStatus, checks };
  }
}

export function createInMemorySummaryRetentionBackend(backendId: string, storedKeys: Set<string>, now: () => number = Date.now): SkillSummaryRetention {
  return {
    async purge(target, _cursor, call): Promise<Receipt> {
      const prefix = `${target.workspaceUid}:${target.scope}:${target.skillId}:`;
      for (const k of [...storedKeys]) {
        if (k.startsWith(prefix)) storedKeys.delete(k);
      }
      return { id: `purge-${backendId}-${target.revocationSeq}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(target) };
    },
    async verify(target): Promise<PurgeCheck> {
      const prefix = `${target.workspaceUid}:${target.scope}:${target.skillId}:`;
      const remaining = [...storedKeys].filter((k) => k.startsWith(prefix)).length;
      return { clean: remaining === 0, remainingCount: remaining, backendId, verifiedAt: now() };
    },
  };
}
