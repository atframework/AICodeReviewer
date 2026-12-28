import { digestStructured } from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { RevisionSet } from "@aicr/plugin-sdk/contracts/source";

/** Only Git accepts the inherited refs/heads/... integration branch. */
export function publicationTarget(kind: RevisionSet["kind"], gitRef: string, override?: string) {
  if (override) return { head: override };
  if (kind === "p4") return { latestSubmitted: true };
  return { head: kind === "svn" ? "HEAD" : gitRef };
}

export function knowledgeChangeIdentity(intent: Pick<ReviewIntent,
  "sourceInstanceId" | "repositoryId" | "sourceRepositoryId" | "targetKind" | "targetId" | "targetBranch">): string {
  return digestStructured([
    intent.sourceInstanceId, intent.sourceRepositoryId ?? intent.repositoryId,
    intent.targetKind, intent.targetId, intent.targetBranch ?? null,
  ]);
}

export function temporaryKnowledgeWindow(revisions: RevisionSet): string {
  // A knowledge claim drawn from a diff is only reusable with the same
  // approved view and both immutable sides of that diff.
  return digestStructured([revisions.viewDigest, revisions.diffBaseRevision ?? revisions.baseRevision ?? null, revisions.headRevision]);
}

export function temporaryKnowledgeIdentity(intent: ReviewIntent): string {
  // Machine callers choose their source labels. A matching label cannot
  // impersonate another verified trigger or token.
  const operator = intent.operator;
  return digestStructured([knowledgeChangeIdentity(intent), operator?.domain, operator?.externalId, operator?.authStrength]);
}
