import { z } from "zod";
import { scrubText } from "./secret-scrubber.js";

import type { WorkspaceBinding } from "./config-workspace.js";
import type { PathTemplateVariables } from "./config-path-template.js";
import { imPrincipalSchema } from "./im-contracts.js";

const resolutionVariablesSchema = z.record(z.string(), z.record(z.string(), z.string().nullable()));
const resolutionProvenanceSchema = z.record(z.string(), z.enum(["verified_payload", "configured", "vcs_verified", "unavailable", "conflicted"]));

export const reviewProviderSchema = z.enum([
  "gitea",
  "forgejo",
  "github",
  "gitlab",
  "p4",
  "svn",
  "scheduled",
  "manual",
]);

export const reviewTargetKindSchema = z.enum([
  "pull_request",
  "push",
  "commit",
  "issue",
  "manual",
  "scheduled",
]);

export const reviewActorSchema = z
  .object({
    username: z.string().min(1).optional(),
    email: z.string().min(1).optional(),
    displayName: z.string().min(1).optional(),
    /**
     * Last-resort platform identity used only when the primary author cannot be
     * resolved to a platform account (e.g. the pusher of a push event whose
     * head-commit author is not linked to a platform user). Never preferred
     * over `username` or an `email_mappings` hit.
     */
    fallbackUsername: z.string().min(1).optional(),
  })
  .passthrough();

const intentText = z.string().min(1).refine(value => Buffer.byteLength(value) <= 1024);
const reviewIntentSchema = z.strictObject({
  goal: intentText.optional(), acceptance: intentText.optional(),
  tests: intentText.optional(), rollback: intentText.optional(), omitted: z.literal(true).optional(),
});

/** Capture only explicit sections at admission. Never refetch a description on retry. */
export function reviewIntentFields(body: unknown): Pick<ReviewEvent, "reviewIntent"> {
  if (typeof body !== "string" || !body.trim()) return {};
  if (Buffer.byteLength(body) > 65536) return { reviewIntent: { omitted: true } };
  const headings = new Map([
    ["goal", "goal"], ["summary", "goal"], ["motivation", "goal"], ["目标", "goal"], ["变更目的", "goal"],
    ["acceptance criteria", "acceptance"], ["验收条件", "acceptance"], ["验收标准", "acceptance"],
    ["tests", "tests"], ["testing", "tests"], ["test plan", "tests"], ["测试", "tests"], ["测试计划", "tests"],
    ["rollback", "rollback"], ["rollback plan", "rollback"], ["回滚", "rollback"], ["回退方案", "rollback"],
  ] as const);
  const fields: z.infer<typeof reviewIntentSchema> = {};
  const sections = new Map<string, string[]>();
  let active: string[] | undefined;
  let fence: string | undefined;
  for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split(/\r?\n/u)) {
    const delimiter = /^\s*(```+|~~~+)/u.exec(line)?.[1];
    if (fence) {
      if (line.trim().startsWith(fence) && /^(`+|~+)$/u.test(line.trim())) fence = undefined;
    } else if (delimiter) {
      fence = delimiter;
    } else if (/^\s*#{1,6}\s/u.test(line)) {
      const name = line.replace(/^\s*#{1,6}\s+/u, "").trim().replace(/[:：]$/u, "").toLowerCase();
      active = sections.get(name) ?? [];
      sections.set(name, active);
    } else active?.push(line);
  }
  for (const [name, key] of headings) {
    const value = sections.get(name)?.join("\n").trim();
    if (!value) continue;
    const cleaned = scrubText(value).text;
    if (fields[key] || !intentText.safeParse(cleaned).success) fields.omitted = true;
    else fields[key] = cleaned;
  }
  return Object.keys(fields).length ? { reviewIntent: fields } : {};
}

export const reviewEventSchema = z
  .object({
    triggerName: z.string().min(1),
    provider: reviewProviderSchema,
    workspaceId: z.string().min(1),
    targetKind: reviewTargetKindSchema,
    repoRef: z.string().min(1),
    /** PR/MR source and target repository identities; absent means unverified. */
    sourceRepoRef: z.string().min(1).optional(),
    targetRepoRef: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    headSha: z.string().min(1).optional(),
    changedFiles: z.array(z.string().min(1)).optional(),
    author: reviewActorSchema,
    title: z.string().min(1).optional(),
    reviewIntent: reviewIntentSchema.optional(),
    url: z.string().url().optional(),
    reason: z.string().min(1),
    labels: z.array(z.string().min(1)).optional(),
    rawEventName: z.string().min(1).optional(),
    branch: z.string().min(1).optional(),
    /**
     * Target (base) branch of a PR/MR — `pull_request.base.ref` for
     * Gitea/GitHub, `object_attributes.target_branch` for GitLab. Unset for
     * push/commit/issue/manual/scheduled events and for comment commands whose
     * PR-detail enrichment failed.
     */
    targetBranch: z.string().min(1).optional(),
    sourcePath: z.string().min(1).optional(),
    submitterWorkspace: z.string().min(1).optional(),
    /**
     * Frozen admission resolution (architecture §3.10/§5.5). Absent on events routed
     * before this field existed — consumers fall back to deriving the layout
     * from the event fields.
     */
    resolution: z.lazy(() => reviewEventResolutionSchema).optional(),
    /**
     * Audit provenance for manually admitted requests. IM commands and card
     * actions retain their chat operator and connection identity. Machine API
     * requests retain the stable principal and the ID of the accepting key.
     * The VCS actor remains the author of the source change.
     */
    requestOrigin: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("im_command"),
        requestId: z.string().min(1),
        connectionIdentity: z.string().min(1),
        requestedBy: imPrincipalSchema,
      }).strict(),
      z.object({
        kind: z.literal("api_request"),
        requestId: z.string().min(1),
        principalId: z.string().min(1),
        keyId: z.string().min(1),
        dryRun: z.boolean(),
      }).strict(),
    ]).optional(),
  })
  .strict();

/**
 * Admission-time workspace binding snapshot carried on the event (V14).
 * `match` carries the frozen binding so execution never re-derives the
 * instance from later-edited config; `legacy_binding` pins the definition id.
 */
export const reviewEventResolutionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("legacy_binding"),
      definitionId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("match"),
      definitionId: z.string().min(1),
      ruleId: z.string().min(1).optional(),
      variables: resolutionVariablesSchema.optional(),
      provenance: resolutionProvenanceSchema.optional(),
      binding: z
        .object({
          definitionId: z.string().min(1),
          instanceId: z.string(),
          workPath: z.string().min(1),
        })
        .strict(),
    })
    .strict(),
]);

export type ReviewEvent = z.infer<typeof reviewEventSchema>;
export type ReviewActor = z.infer<typeof reviewActorSchema>;
export type ReviewProvider = z.infer<typeof reviewProviderSchema>;
export type ReviewEventResolution = z.infer<typeof reviewEventResolutionSchema>;

/** Projects a full admission resolution onto the event-carried snapshot. */
export function projectEventResolution(
  resolution:
    | { readonly kind: "legacy_binding"; readonly definitionId: string }
    | {
        readonly kind: "match";
        readonly definitionId: string;
        readonly ruleId?: string | undefined;
        readonly binding: WorkspaceBinding;
        readonly variables?: PathTemplateVariables | undefined;
        readonly provenance?: Readonly<Record<string, string>> | undefined;
      },
): ReviewEventResolution {
  if (resolution.kind === "legacy_binding") {
    return { kind: "legacy_binding", definitionId: resolution.definitionId };
  }
  return {
    kind: "match",
    definitionId: resolution.definitionId,
    ...(resolution.ruleId !== undefined ? { ruleId: resolution.ruleId } : {}),
    binding: resolution.binding,
    ...(resolution.variables !== undefined ? { variables: resolutionVariablesSchema.parse(resolution.variables) } : {}),
    ...(resolution.provenance !== undefined ? { provenance: resolutionProvenanceSchema.parse(resolution.provenance) } : {}),
  };
}

/** Policy uses workspaceId; learned memory must belong to the resolved project. */
export function reviewMemoryScope(event: Pick<ReviewEvent, "workspaceId" | "resolution">): string {
  return event.resolution?.kind === "match" ? event.resolution.binding.instanceId : event.workspaceId;
}
export type ReviewTargetKind = z.infer<typeof reviewTargetKindSchema>;

/** VCS family behind a review provider; undefined for providers with no VCS (manual/scheduled). */
export type ReviewVcsKind = "git" | "svn" | "p4";

export function vcsKindForProvider(provider: ReviewProvider): ReviewVcsKind | undefined {
  if (provider === "p4") {
    return "p4";
  }
  if (provider === "svn") {
    return "svn";
  }
  if (provider === "gitea" || provider === "forgejo" || provider === "github" || provider === "gitlab") {
    return "git";
  }
  return undefined;
}

export function createReviewEvent(input: ReviewEvent): ReviewEvent {
  return reviewEventSchema.parse(input);
}
