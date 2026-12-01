import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { createGitVcsAdapter } from "../src/git.js";

const run = promisify(execFile);
const allowed = (ref: string) => ref !== "refs/heads/private";

async function repository(format: "sha1" | "sha256") {
  const tmp = resolve("build/tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(join(tmp, "git-review-target-"));
  const remote = join(root, "remote");
  await mkdir(remote);
  const git = async (...args: string[]) => (await run("git", ["-C", remote, "-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.invalid", ...args], { encoding: "utf8" })).stdout.trim();
  const cleanup = async () => {
    if (dirname(root) === tmp) await rm(root, { recursive: true, force: true });
  };
  async function commit(name: string, text: string) {
    await writeFile(join(remote, name), text);
    await git("add", "--", name);
    await git("commit", "-m", text.trim());
    return git("rev-parse", "HEAD");
  }
  try { await git("init", "-b", "main", `--object-format=${format}`); }
  catch (error) { await cleanup(); throw error; }
  return { git, commit, remote, cache: join(root, "cache"), cleanup };
}

describe("fixed external Git review targets", () => {
  it.each(["sha1", "sha256"] as const)("reports a root commit using the %s empty tree", async format => {
    const repo = await repository(format);
    try {
      const head = await repo.commit("root space.ts", "root\n");
      const vcs = createGitVcsAdapter({ repositoryDir: repo.remote });
      const result = await vcs.resolveFixedReviewTarget({ kind: "commit", oid: head }, allowed);
      await writeFile(join(repo.remote, "empty-tree-fixture"), "");
      const base = await repo.git("hash-object", "-t", "tree", "--", "empty-tree-fixture");
      expect(result).toEqual({ vcs: "git", head, root: true, base, files: ["root space.ts"] });
    } finally { await repo.cleanup(); }
  }, 20_000);

  it("uses exact remote refs, rejects inaccessible objects, and keeps resolved revisions fixed as branches move", async () => {
    const repo = await repository("sha1");
    try {
      const root = await repo.commit("root.ts", "root\n");
      const main = await repo.commit("main.ts", "main\n");
      await repo.git("tag", "-a", "release", "-m", "tag", root);
      await repo.git("checkout", "-b", "release", root);
      const release = await repo.commit("release.ts", "release\n");
      await repo.git("checkout", "-b", "private", root);
      const privateOid = await repo.commit("private.ts", "private\n");
      await repo.git("checkout", "release");
      const vcs = createGitVcsAdapter({ repositoryDir: repo.cache, remoteUrl: repo.remote });
      await expect(vcs.resolveFixedReviewTarget({ kind: "branch", name: "release@{1}" }, allowed)).rejects.toMatchObject({ code: "invalid_target" });
      const first = await vcs.resolveFixedReviewTarget({ kind: "branch", name: "release" }, allowed);
      expect(first).toMatchObject({ head: release, base: root, files: ["release.ts"] });
      expect(await vcs.resolveFixedReviewTarget({ kind: "tag", name: "release" }, allowed)).toMatchObject({ head: root, root: true });
      await expect(vcs.resolveFixedReviewTarget({ kind: "commit", oid: privateOid }, allowed)).rejects.toMatchObject({ code: "target_not_found" });
      await expect(vcs.resolveFixedReviewTarget({ kind: "branch", name: "private" }, allowed)).rejects.toMatchObject({ code: "target_not_found" });
      const moved = await repo.commit("next.ts", "branch moved\n");
      const compare = { kind: "compare", base: { kind: "branch", name: "main" }, head: { kind: "branch", name: "release" } } as const;
      expect(await vcs.resolveFixedReviewTarget({ ...compare, mode: "merge_base" }, allowed)).toMatchObject({
        head: moved, requestedBase: main, base: root, files: ["next.ts", "release.ts"],
      });
      expect(await vcs.resolveFixedReviewTarget({ ...compare, mode: "direct" }, allowed)).toMatchObject({
        head: moved, base: main, files: ["main.ts", "next.ts", "release.ts"],
      });
      expect(first.head).toBe(release);
      const oldDiff = await vcs.diff({ baseRevision: first.base, headRevision: first.head, files: first.files });
      expect(oldDiff.files.map(file => file.newPath)).toEqual(["release.ts"]);
    } finally { await repo.cleanup(); }
  }, 60_000);

  it("keeps old and new paths for pure and edited renames", async () => {
    const repo = await repository("sha1");
    try {
      const original = "first\nsecond\n" + "unchanged common line with enough bytes\n".repeat(6);
      await repo.commit("old space.txt", original);
      await repo.git("mv", "old space.txt", "new space.txt");
      await repo.git("commit", "-m", "pure rename");
      const vcs = createGitVcsAdapter({ repositoryDir: repo.remote });
      const pureHead = await repo.git("rev-parse", "HEAD");
      const pure = await vcs.resolveFixedReviewTarget({ kind: "commit", oid: pureHead }, allowed);
      expect([...pure.files].sort()).toEqual(["new space.txt", "old space.txt"]);
      const pureDiff = await vcs.diff({ baseRevision: pure.base, headRevision: pure.head, files: pure.files });
      expect(pureDiff.files).toHaveLength(1);
      expect(pureDiff.files[0]).toMatchObject({ oldPath: "old space.txt", newPath: "new space.txt", status: "renamed" });

      await repo.git("mv", "new space.txt", "edited space.txt");
      await writeFile(join(repo.remote, "edited space.txt"), original.replace("second", "second edited"));
      await repo.git("add", "--", "edited space.txt");
      await repo.git("commit", "-m", "rename and edit");
      const editedHead = await repo.git("rev-parse", "HEAD");
      const edited = await vcs.resolveFixedReviewTarget({ kind: "commit", oid: editedHead }, allowed);
      expect([...edited.files].sort()).toEqual(["edited space.txt", "new space.txt"]);
      const editedDiff = await vcs.diff({ baseRevision: edited.base, headRevision: edited.head, files: edited.files });
      expect(editedDiff.files).toHaveLength(1);
      expect(editedDiff.files[0]).toMatchObject({ oldPath: "new space.txt", newPath: "edited space.txt", status: "renamed" });
      expect(editedDiff.files[0]!.hunks.flatMap(hunk => hunk.lines)
        .filter(line => line.kind === "add" || line.kind === "delete")
        .map(line => ({ kind: line.kind, content: line.content })))
        .toEqual([{ kind: "delete", content: "second" }, { kind: "add", content: "second edited" }]);
    } finally { await repo.cleanup(); }
  }, 20_000);
});
