import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { contentHashOf, type ConfigSecretSealing } from "@aicr/core";
import { REVIEW_API_GIT_ARTIFACT_LIMIT, type createReviewApiGitArtifactStore, type ReviewApiRequestLease } from "@aicr/store";
import { GitReviewTargetError, GitVcsAdapter, recoverFixedGitRange, type BundleReceipt, type FixedGitReviewTarget } from "@aicr/vcs";

const runGit = promisify(execFile);
const RETAINED_BUNDLE_BYTES = 4 * 1024 * 1024;
type ArtifactStore = ReturnType<typeof createReviewApiGitArtifactStore>;
type Identity = Parameters<ArtifactStore["load"]>[0];

function artifactBinding(identity: Identity, sourceBinding: string, target: FixedGitReviewTarget): string {
  return `review-api/git-source/v1/${contentHashOf([identity.namespace, identity.requestId, identity.workspaceId,
    sourceBinding, target.base, target.head, target.root])}`;
}

export function createReviewApiGitArtifacts(store: ArtifactStore, sealing: ConfigSecretSealing) {
  return {
    async capture({ identity, lease, sourceBinding, adapter, target, authorize }: {
      identity: Identity; lease: ReviewApiRequestLease; sourceBinding: string; adapter: GitVcsAdapter;
      target: FixedGitReviewTarget; authorize: () => Promise<void>;
    }): Promise<BundleReceipt | undefined> {
      const field = artifactBinding(identity, sourceBinding, target);
      const receipt = await adapter.retainFixedReviewTarget(target, {
        authorize, byteLimit: RETAINED_BUNDLE_BYTES, signal: AbortSignal.timeout(8000),
        async save(bytes) {
          const digest = createHash("sha256").update(bytes).digest("hex");
          const capsule = sealing.seal(bytes.toString("base64url"), field);
          return await store.save(identity, lease, capsule) ? digest : undefined;
        },
      });
      return receipt;
    },
    async restore({ identity, lease, sourceBinding, target, receipt, scratch, authorize }: {
      identity: Identity; lease: ReviewApiRequestLease; sourceBinding: string; target: FixedGitReviewTarget;
      receipt: BundleReceipt; scratch: string; authorize: () => Promise<void>;
    }): Promise<GitVcsAdapter | undefined> {
      await authorize();
      if (receipt.base !== target.base || receipt.head !== target.head || (receipt.root ?? false) !== target.root) {
        throw new GitReviewTargetError("source_unavailable", "The stored Git bundle differs from the fixed review range.");
      }
      const capsule = await store.load(identity, lease);
      if (!capsule) return undefined;
      if (!sealing.isSealed(capsule) || Buffer.byteLength(capsule) > REVIEW_API_GIT_ARTIFACT_LIMIT) {
        throw new GitReviewTargetError("source_unavailable", "The saved review source is invalid.");
      }
      const bytes = Buffer.from(sealing.open(capsule, artifactBinding(identity, sourceBinding, target)), "base64url");
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      const repositoryDir = await mkdtemp(join(scratch, "retained-git-"));
      const format = target.head.length === 40 ? "sha1" : "sha256";
      await runGit("git", ["init", "--quiet", `--object-format=${format}`], { cwd: repositoryDir, windowsHide: true });
      await recoverFixedGitRange({ repository: repositoryDir, stagingDir: scratch, receipt, authorize, load: async () => bytes });
      return new GitVcsAdapter({ repositoryDir, skipPullRequestRefs: true });
    },
    prune: store.pruneTerminal,
  };
}
