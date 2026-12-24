import { createHash } from "node:crypto";

import { RE2 } from "re2-wasm";
import { z } from "zod";

export type AutoCommitVcsKind = "git" | "p4" | "svn";
export type SourceFieldStatus = "known" | "unavailable" | "conflicted";

export const AUTO_COMMIT_BATCH_LIMITS = {
  maxMembersPerBatch: 4096,
  maxMetadataPageRecords: 256,
  maxMetadataPageBytes: 1024 * 1024,
  maxWorkspaceHeadsPerScan: 64,
} as const;

export const AUTO_COMMIT_MAX_BATCH_MEMBERS = 50;

export function hashStructured(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export interface StreamKeyInput {
  readonly workspaceId: string;
  readonly triggerName: string;
  readonly vcs: AutoCommitVcsKind;
  readonly sourceNamespace: string;
  readonly scopeRef: string;
  readonly historyGeneration: number;
}

export function computeStreamId(input: StreamKeyInput): string {
  return hashStructured([
    "aicr-stream", 1, input.workspaceId, input.triggerName,
    input.vcs, input.sourceNamespace, input.scopeRef, input.historyGeneration,
  ]);
}

export function computeMemberId(streamId: string, revision: string): string {
  return hashStructured(["aicr-member", 1, streamId, revision]);
}

export type SourceKeyFields =
  | { readonly vcs: "git"; readonly authorName: string; readonly authorEmail: string }
  | { readonly vcs: "p4"; readonly user: string; readonly client: string }
  | { readonly vcs: "svn"; readonly author: string };

export function computeSourceKey(sourceNamespace: string, fields: SourceKeyFields): string {
  switch (fields.vcs) {
    case "git":
      return hashStructured(["aicr-source", 1, sourceNamespace, "git", fields.authorName, fields.authorEmail]);
    case "p4":
      return hashStructured(["aicr-source", 1, sourceNamespace, "p4", fields.user, fields.client]);
    case "svn":
      return hashStructured(["aicr-source", 1, sourceNamespace, "svn", fields.author]);
  }
}

// ---------------------------------------------------------------------------
// RE2-based Auto-Commit Source Exclusion (Three-State Decision)
// ---------------------------------------------------------------------------

export const AUTO_COMMIT_EXCLUSION_LIMITS = {
  maxRules: 128,
  maxPatternBytes: 1024,
  maxTotalPatternBytes: 64 * 1024,
  maxFieldBytes: 4 * 1024,
} as const;

export const EXCLUSION_VCS_FIELDS = {
  git: ["author_name", "author_email", "committer_name", "committer_email"],
  p4: ["user", "client"],
  svn: ["author"],
} as const;

export type ExclusionVcs = keyof typeof EXCLUSION_VCS_FIELDS;
export type ExclusionField = (typeof EXCLUSION_VCS_FIELDS)[ExclusionVcs][number];

const utf8 = new TextEncoder();

export function globToConfigRegexSource(glob: string): string {
  let source = "";
  let pendingStar = false;
  for (const char of glob) {
    if (char === "*") {
      pendingStar = true;
      continue;
    }
    if (pendingStar) {
      source += "[\\s\\S]*";
      pendingStar = false;
    }
    source += char === "?" ? "[\\s\\S]" : /[\\^$.|?*+()[\]{}]/u.test(char) ? `\\${char}` : char;
  }
  if (pendingStar) source += "[\\s\\S]*";
  return `^(?:${source})$`;
}

export function compileRe2Matcher(source: string, ignoreCase: boolean): (value: string) => boolean {
  const compiled = new RE2(source, ignoreCase ? "iu" : "u");
  return (value: string) => compiled.test(value);
}

const exclusionMatcherSchema = z.object({
  glob: z.string().min(1).optional(),
  regex: z.string().min(1).optional(),
  ignore_case: z.boolean().optional(),
}).strict().superRefine((matcher, ctx) => {
  if ((matcher.glob === undefined) === (matcher.regex === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "matcher must set exactly one of glob or regex" });
    return;
  }
  const pattern = (matcher.glob ?? matcher.regex)!;
  if (utf8.encode(pattern).length > AUTO_COMMIT_EXCLUSION_LIMITS.maxPatternBytes) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `matcher pattern exceeds ${AUTO_COMMIT_EXCLUSION_LIMITS.maxPatternBytes} UTF-8 bytes` });
    return;
  }
  try {
    const src = matcher.glob !== undefined ? globToConfigRegexSource(matcher.glob) : matcher.regex!;
    compileRe2Matcher(src, matcher.ignore_case === true);
  } catch (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid pattern: ${error instanceof Error ? error.message : String(error)}` });
  }
});

const exclusionMatchSchema = z.object({
  author_name: exclusionMatcherSchema.optional(),
  author_email: exclusionMatcherSchema.optional(),
  committer_name: exclusionMatcherSchema.optional(),
  committer_email: exclusionMatcherSchema.optional(),
  user: exclusionMatcherSchema.optional(),
  client: exclusionMatcherSchema.optional(),
  author: exclusionMatcherSchema.optional(),
}).strict().superRefine((match, ctx) => {
  if (Object.values(match).every((m) => m === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "match must declare at least one field matcher" });
  }
});

const exclusionRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u),
  vcs: z.enum(["git", "p4", "svn"]),
  match: exclusionMatchSchema,
}).strict().superRefine((rule, ctx) => {
  const allowed: readonly string[] = EXCLUSION_VCS_FIELDS[rule.vcs];
  for (const field of Object.keys(rule.match)) {
    if (!allowed.includes(field)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `field '${field}' is not matchable for vcs '${rule.vcs}'`, path: ["match", field] });
    }
  }
});

export const autoCommitExcludeSourcesSchema = z.array(exclusionRuleSchema)
  .max(AUTO_COMMIT_EXCLUSION_LIMITS.maxRules)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    let totalPatternBytes = 0;
    rules.forEach((rule, index) => {
      if (seen.has(rule.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate rule id '${rule.id}'`, path: [index, "id"] });
      }
      seen.add(rule.id);
      for (const m of Object.values(rule.match)) {
        const pattern = m?.glob ?? m?.regex;
        if (pattern) totalPatternBytes += utf8.encode(pattern).length;
      }
    });
    if (totalPatternBytes > AUTO_COMMIT_EXCLUSION_LIMITS.maxTotalPatternBytes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "exclude_sources total pattern bytes exceeded" });
    }
  });

export type ExclusionMatcherConfig = z.infer<typeof exclusionMatcherSchema>;
export type ExclusionRuleConfig = z.infer<typeof exclusionRuleSchema>;

export interface CompiledExclusionPolicy {
  readonly rules: readonly {
    readonly id: string;
    readonly vcs: ExclusionVcs;
    readonly matchers: readonly { readonly field: ExclusionField; readonly test: (value: string) => boolean }[];
  }[];
  readonly canonical: string;
}

export function compileExclusionRules(rules: readonly ExclusionRuleConfig[]): CompiledExclusionPolicy {
  const validated = autoCommitExcludeSourcesSchema.parse(rules);
  return {
    rules: validated.map((rule) => ({
      id: rule.id,
      vcs: rule.vcs,
      matchers: Object.entries(rule.match)
        .filter((entry): entry is [ExclusionField, ExclusionMatcherConfig] => entry[1] !== undefined)
        .map(([field, matcher]) => ({
          field,
          test: compileRe2Matcher(
            matcher.glob !== undefined ? globToConfigRegexSource(matcher.glob) : matcher.regex!,
            matcher.ignore_case === true,
          ),
        })),
    })),
    canonical: JSON.stringify(validated),
  };
}

export interface ExclusionFieldInput {
  readonly status: SourceFieldStatus;
  readonly value?: string;
}

export type ExclusionDecision =
  | { readonly kind: "excluded"; readonly ruleId: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "allowed" };

export function decideExclusion(
  policy: CompiledExclusionPolicy,
  vcs: ExclusionVcs,
  fields: Readonly<Partial<Record<ExclusionField, ExclusionFieldInput>>>,
): ExclusionDecision {
  let sawUnknown = false;
  for (const rule of policy.rules) {
    if (rule.vcs !== vcs) continue;
    let ruleUnknown = false;
    let ruleFailed = false;
    for (const matcher of rule.matchers) {
      const input = fields[matcher.field];
      if (
        input === undefined ||
        input.status !== "known" ||
        input.value === undefined ||
        utf8.encode(input.value).length > AUTO_COMMIT_EXCLUSION_LIMITS.maxFieldBytes
      ) {
        ruleUnknown = true;
        continue;
      }
      if (!matcher.test(input.value)) {
        ruleFailed = true;
        break;
      }
    }
    if (ruleFailed) continue;
    if (ruleUnknown) {
      sawUnknown = true;
      continue;
    }
    return { kind: "excluded", ruleId: rule.id };
  }
  return sawUnknown ? { kind: "unknown" } : { kind: "allowed" };
}

// ---------------------------------------------------------------------------
// Notification-Aware Batch Assembly
// ---------------------------------------------------------------------------

export interface AssemblyCandidate {
  readonly memberId: string;
  readonly revision: string;
  readonly orderKey: string;
  readonly parents: readonly string[];
  readonly sourceKey: string;
  readonly sourceStatus: SourceFieldStatus;
  readonly eligibleAt: number;
  readonly pushReceiptId?: string;
  readonly rewriteReceiptId?: string;
  readonly configSnapshotId?: string | null;
}

export type AssemblyCutReason = "same_source_run" | "merge_commit" | "rewrite_event" | "config_boundary" | "push_event";

export interface AssemblyCut {
  readonly memberIds: readonly string[];
  readonly revisions: readonly string[];
  readonly reason: AssemblyCutReason;
  readonly baseRevision: string;
  readonly headRevision: string;
}

export interface AssemblyResult {
  readonly ready: readonly AssemblyCut[];
  readonly waiting: readonly { readonly memberIds: readonly string[]; readonly eligibleAt: number }[];
  readonly blocked: readonly string[];
}

function orderNumber(orderKey: string): number {
  const value = Number(orderKey);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Invalid assembly order key "${orderKey}".`);
  }
  return value;
}

function cutPushUnits(candidates: readonly AssemblyCandidate[], now: number, mergeLimit: number): AssemblyResult {
  const units: AssemblyCandidate[][] = [];
  for (const member of candidates) {
    const previous = units[units.length - 1];
    if (member.pushReceiptId !== undefined && previous?.[0]?.pushReceiptId === member.pushReceiptId) {
      previous.push(member);
    } else {
      units.push([member]);
    }
  }
  const occurrences = new Map<string, number>();
  for (const unit of units) {
    const id = unit[0]!.pushReceiptId;
    if (id !== undefined) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
  }
  const ready: AssemblyCut[] = [];
  const waiting: { memberIds: string[]; eligibleAt: number }[] = [];
  const blocked: string[] = [];
  let run: AssemblyCandidate[] = [];
  let mergeable = false;
  const finish = (): void => {
    if (run.length === 0) return;
    ready.push({
      memberIds: run.map((m) => m.memberId),
      revisions: run.map((m) => m.revision),
      reason: run[0]!.rewriteReceiptId !== undefined ? "rewrite_event" : "push_event",
      baseRevision: run[0]!.revision,
      headRevision: run[run.length - 1]!.revision,
    });
    run = [];
    mergeable = false;
  };
  for (const unit of units) {
    const first = unit[0]!;
    const rewrite = first.rewriteReceiptId !== undefined;
    const contiguous = unit.every(
      (member, index) =>
        index === 0 ||
        (orderNumber(member.orderKey) === orderNumber(unit[index - 1]!.orderKey) + 1 &&
          (member.parents.length === 0 || member.parents[0] === unit[index - 1]!.revision)),
    );
    if (
      unit.length > AUTO_COMMIT_BATCH_LIMITS.maxMembersPerBatch ||
      (first.pushReceiptId !== undefined && occurrences.get(first.pushReceiptId) !== 1) ||
      unit.some((m) => m.sourceStatus !== "known" || (m.configSnapshotId ?? null) !== (first.configSnapshotId ?? null)) ||
      (!rewrite && !contiguous)
    ) {
      finish();
      blocked.push(...unit.map((m) => m.memberId));
      continue;
    }
    const eligibleAt = Math.max(...unit.map((m) => m.eligibleAt));
    if (eligibleAt > now) {
      finish();
      waiting.push({ memberIds: unit.map((m) => m.memberId), eligibleAt });
      continue;
    }
    const uniform = !rewrite && unit.every((m) => m.sourceKey === first.sourceKey && m.parents.length < 2);
    const previous = run[run.length - 1];
    if (
      previous &&
      (!mergeable ||
        !uniform ||
        run.length + unit.length > mergeLimit ||
        first.sourceKey !== previous.sourceKey ||
        (first.configSnapshotId ?? null) !== (previous.configSnapshotId ?? null) ||
        orderNumber(first.orderKey) !== orderNumber(previous.orderKey) + 1 ||
        (first.parents.length > 0 && first.parents[0] !== previous.revision))
    ) {
      finish();
    }
    run.push(...unit);
    mergeable = uniform;
    if (!uniform || run.length >= mergeLimit) finish();
  }
  finish();
  return { ready, waiting, blocked };
}

export function cutAutoCommitBatches(
  candidates: readonly AssemblyCandidate[],
  now: number,
  maxBatchMembers: number = AUTO_COMMIT_MAX_BATCH_MEMBERS,
): AssemblyResult {
  if (!Number.isInteger(maxBatchMembers) || maxBatchMembers < 1) {
    throw new RangeError("maxBatchMembers must be a positive integer.");
  }
  if (candidates.some((member) => member.pushReceiptId !== undefined)) {
    return cutPushUnits(candidates, now, maxBatchMembers);
  }

  const ready: AssemblyCut[] = [];
  const waiting: { memberIds: string[]; eligibleAt: number }[] = [];
  const blocked: string[] = [];

  interface Run {
    members: AssemblyCandidate[];
    reason: AssemblyCutReason;
    closed: boolean;
  }

  const finishRun = (run: Run): void => {
    if (run.members.length === 0) return;
    let slice = run.members.slice(0, maxBatchMembers);
    if (run.reason === "same_source_run") {
      const firstWaiting = slice.findIndex((member) => member.eligibleAt > now);
      const firstPending = slice[firstWaiting];
      if (firstPending) {
        waiting.push({
          memberIds: slice.slice(firstWaiting).map((m) => m.memberId),
          eligibleAt: firstPending.eligibleAt,
        });
        slice = slice.slice(0, firstWaiting);
        if (slice.length === 0) return;
      }
    }
    const eligibleAt = slice.reduce((max, member) => Math.max(max, member.eligibleAt), 0);
    const memberIds = slice.map((member) => member.memberId);
    if (eligibleAt <= now) {
      ready.push({
        memberIds,
        revisions: slice.map((member) => member.revision),
        reason: run.reason,
        baseRevision: slice[0]?.revision ?? "",
        headRevision: slice[slice.length - 1]?.revision ?? "",
      });
    } else {
      waiting.push({ memberIds, eligibleAt });
    }
  };

  let run: Run = { members: [], reason: "same_source_run", closed: false };
  for (const candidate of candidates) {
    if (candidate.sourceStatus !== "known") {
      finishRun(run);
      run = { members: [], reason: "same_source_run", closed: false };
      blocked.push(candidate.memberId);
      continue;
    }
    if (candidate.parents.length >= 2 && candidate.rewriteReceiptId === undefined) {
      finishRun(run);
      run = { members: [], reason: "same_source_run", closed: false };
      finishRun({ members: [candidate], reason: "merge_commit", closed: true });
      continue;
    }
    const previous = run.members[run.members.length - 1];
    if (
      previous !== undefined &&
      run.reason !== "rewrite_event" &&
      (candidate.configSnapshotId ?? null) !== (previous.configSnapshotId ?? null)
    ) {
      finishRun(run);
      run = { members: [candidate], reason: "config_boundary", closed: false };
      continue;
    }
    const startsNewRun =
      previous === undefined ||
      previous.sourceStatus !== "known" ||
      candidate.rewriteReceiptId !== previous.rewriteReceiptId ||
      orderNumber(candidate.orderKey) !== orderNumber(previous.orderKey) + 1 ||
      (candidate.parents.length > 0 && candidate.parents[0] !== previous.revision) ||
      (candidate.rewriteReceiptId === undefined && candidate.sourceKey !== previous.sourceKey);
    if (startsNewRun) {
      finishRun(run);
      run = {
        members: [candidate],
        reason: candidate.rewriteReceiptId !== undefined ? "rewrite_event" : "same_source_run",
        closed: false,
      };
    } else {
      run.members.push(candidate);
    }
  }
  finishRun(run);

  return { ready, waiting, blocked };
}
