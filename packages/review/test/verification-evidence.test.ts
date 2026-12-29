import { expect, it } from "vitest";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import { VerificationEvidence } from "../src/pipeline/verification-evidence.js";
import { computeAdmissionKeys } from "../src/admission/index.js";

const revision = "head";
const extra = { id: "proof", revision, scope: "review", path: "added", kind: "source",
  digest: "abc", byteLength: 10, mediaType: "text/plain", line: 2 };
const plan: ReviewPlan = { planVersion: 2, skippedRoles: [], revisionBasisRef: extra, nodes: [{
  nodeId: "extra", kind: "specialist", roleId: "audit", mode: "required", dependsOn: ["dependent"], evidenceRef: extra,
}] };
const findings = ["clean", "touch", "link", "other", "added"].map((file, index) => ({
  file, line: 2, title: file, severity: "medium" as const, description: "claim",
  ...(index < 3 ? { cause: { file: ["root", "added", "touch"][index]!, line: 1, mechanism: "guard" } } : {}),
}));
function snapshot(version: number, binding = "binding", values = findings) {
  return new VerificationEvidence(revision, version, binding, values.map(({ file }) => ({
    key: file, locations: [{ file, line: 2, nodeId: file === "other" ? "dependent" : "spec" }],
  })), values);
}
const window = (path: string, overrides = {}) => JSON.stringify({ revision, path, startLine: 1, endLine: 2, content: "a\nb\n", ...overrides });

it("invalidates direct dependencies and transitive causes, preserves both independent anchors and never exports verdicts", () => {
  const prior = snapshot(1, "binding", findings.slice(0, 4));
  for (const file of ["clean", "root", "touch", "link", "other", "added"]) prior.observe(window(file));
  expect(snapshot(2).reusable(prior, plan, findings)).toEqual([window("clean"), window("root")]);
  const changed = findings.map((finding) => ({ ...finding, description: "different" }));
  expect(snapshot(2, "binding", changed).reusable(prior, plan, changed)).toEqual([]);
  expect(snapshot(2, "revoked").reusable(prior, plan, findings)).toEqual([]);
  expect(snapshot(3).reusable(prior, plan, findings)).toEqual([]);
});

it("does not seed partial, truncated, oversized or wrong-revision evidence", () => {
  const prior = snapshot(1);
  prior.observe(window("clean"));
  for (const invalid of [{ revision: "base" }, { endLine: 9 }, { truncated: true }, { content: "a".repeat(70000) + "\nb" }]) {
    prior.observe(window("root", invalid));
    expect(snapshot(2).reusable(prior, plan, findings)).toEqual([]);
  }
});

it("shares scoped pushes only across the same resolved diff, authority and output policy", () => {
  const key = (targetId: string, options: { base?: string; auth?: string; output?: string; scope?: string; explicit?: boolean; pr?: boolean; fork?: boolean } = {}) =>
    computeAdmissionKeys({
      workspaceUid: "ws", authScopeDigest: options.auth ?? "auth", outputScopeDigest: options.output ?? "channels",
      pushScope: options.scope ?? "generation",
      revisions: { kind: "git", repositoryId: "repo", viewDigest: "view", baseRevision: options.base ?? "parent", headRevision: revision },
      intent: { sourceInstanceId: "webhook", sourceEventId: targetId, targetId, repositoryId: "repo", workspaceId: "ws",
        headRef: targetId, action: options.explicit ? "rereview" : "review", isFork: !!options.fork,
        targetKind: options.pr ? "pull_request" : "push", payloadDigest: "digest" },
    });
  const branch = key("commit");
  expect(key("tag").businessDedupKey).toBe(branch.businessDedupKey);
  expect(key("tag").sourceEventKey).not.toBe(branch.sourceEventKey);
  for (const difference of [{ base: "other" }, { scope: "other" }, { output: "other" }, { auth: "other" },
    { explicit: true }, { pr: true }, { fork: true }]) {
    expect(key("tag", difference).businessDedupKey).not.toBe(branch.businessDedupKey);
  }
});
