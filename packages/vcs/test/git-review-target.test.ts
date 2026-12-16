import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { createGitVcsAdapter } from "../src/git.js";

const run = promisify(execFile);
const allowed = (ref: string) => ref !== "refs/heads/private";
const event = { provider: "gitea" as const, triggerName: "machine", workspaceId: "fixture", targetKind: "commit" as const,
  repoRef: "acme/fixture", author: {}, reason: "api" };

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

interface FixtureCommit {
  readonly branch: string;
  readonly parent?: string;
  readonly files: Readonly<Record<string, string>>;
  readonly remove?: readonly string[];
}

/** Populate a real object database without a process per index update, commit and ref lookup. */
async function importFixtureHistory(directory: string, commits: readonly FixtureCommit[], release?: string): Promise<string[]> {
  const data = (value: string) => `data ${Buffer.byteLength(value)}\n${value}\n`;
  const identity = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const script = commits.map((commit, offset) => [
    `commit refs/heads/${commit.branch}\nmark :${offset + 1}\ncommitter ${identity}\n`,
    data(`Fixture commit ${offset + 1}`),
    ...(commit.parent ? [`from ${commit.parent}\n`] : []),
    ...(commit.remove ?? []).map(file => `D ${JSON.stringify(file)}\n`),
    ...Object.entries(commit.files).map(([file, content]) => `M 100644 inline ${JSON.stringify(file)}\n${data(content)}`),
    "\n",
  ].join("")).join("") + (release ? `tag release\nfrom ${release}\ntagger ${identity}\n${data("Fixture tag")}` : "") +
    commits.map((_, offset) => `get-mark :${offset + 1}\n`).join("") + "done\n";
  return new Promise((resolveImport, rejectImport) => {
    const child = spawn("git", ["-C", directory, "fast-import", "--quiet", "--done"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
    child.once("error", rejectImport);
    child.stdin.once("error", rejectImport);
    child.once("close", code => {
      const ids = stdout.trim().split(/\r?\n/u);
      if (code === 0 && ids.length === commits.length && ids.every(id => /^[a-f0-9]{40}$/u.test(id))) resolveImport(ids);
      else rejectImport(new Error(`Could not create Git fixtures: ${stderr}`));
    });
    child.stdin.end(script);
  });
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
      const fixed = vcs.forFixedReviewTarget(result);
      const range = await fixed.listChanges(event);
      expect(range.baseRevision).toBeUndefined();
      expect((await fixed.diff(range)).files[0]).toMatchObject({ newPath: "root space.ts", status: "added" });
    } finally { await repo.cleanup(); }
  }, 45_000);

  it("uses exact remote refs, rejects inaccessible objects, and keeps resolved revisions fixed as branches move", async () => {
    const repo = await repository("sha1");
    try {
      const [root, main, release, privateOid] = await importFixtureHistory(repo.remote, [
        { branch: "main", files: { "root.ts": "root\n" } },
        { branch: "main", parent: ":1", files: { "main.ts": "main\n" } },
        { branch: "release", parent: ":1", files: { "release.ts": "release\n" } },
        { branch: "private", parent: ":1", files: { "private.ts": "private\n" } },
      ], ":1");
      const vcs = createGitVcsAdapter({ repositoryDir: repo.cache, remoteUrl: repo.remote, skipPullRequestRefs: true });
      await expect(vcs.resolveFixedReviewTarget({ kind: "branch", name: "release@{1}" }, allowed)).rejects.toMatchObject({ code: "invalid_target" });
      const first = await vcs.resolveFixedReviewTarget({ kind: "branch", name: "release" }, allowed);
      expect(first).toMatchObject({ head: release, base: root, files: ["release.ts"] });
      expect(await vcs.resolveFixedReviewTarget({ kind: "tag", name: "release" }, allowed)).toMatchObject({ head: root, root: true });
      await expect(vcs.resolveFixedReviewTarget({ kind: "commit", oid: privateOid }, allowed)).rejects.toMatchObject({ code: "target_not_found" });
      await expect(vcs.resolveFixedReviewTarget({ kind: "branch", name: "private" }, allowed)).rejects.toMatchObject({ code: "target_not_found" });
      const [moved] = await importFixtureHistory(repo.remote, [
        { branch: "release", parent: release, files: { "next.ts": "branch moved\n" } },
      ]);
      const compare = { kind: "compare", base: { kind: "branch", name: "main" }, head: { kind: "branch", name: "release" } } as const;
      expect(await vcs.resolveFixedReviewTarget({ ...compare, mode: "merge_base" }, allowed)).toMatchObject({
        head: moved, requestedBase: main, base: root, files: ["next.ts", "release.ts"],
      });
      expect(await vcs.resolveFixedReviewTarget({ ...compare, mode: "direct" }, allowed)).toMatchObject({
        head: moved, base: main, files: ["main.ts", "next.ts", "release.ts"],
      });
      expect(first.head).toBe(release);
      let authorized = true;
      const reopened = createGitVcsAdapter({ repositoryDir: repo.cache,
        remoteUrl: join(dirname(repo.cache), "unavailable-remote"), skipPullRequestRefs: true,
      }).forFixedReviewTarget(first, async () => {
        if (!authorized) throw new Error("review authorization was revoked");
      });
      const range = await reopened.listChanges({ ...event, headSha: moved, baseSha: main });
      expect(range).toEqual({ headRevision: release, baseRevision: root, files: ["release.ts"] });
      const oldDiff = await reopened.diff({ ...range, headRevision: moved, files: ["next.ts", "release.ts"] });
      expect(oldDiff.files.map(file => file.newPath)).toEqual(["release.ts"]);
      expect(await reopened.diff({ ...range, files: ["next.ts"] })).toEqual({ files: [] });
      const workspace = { id: "fixed-machine-review", sourceDir: join(dirname(repo.cache), "fixed-source") };
      expect(await reopened.fetchScoped({ ...range, headRevision: moved, files: ["next.ts", "release.ts"] }, workspace))
        .toMatchObject({ fetchedFiles: ["release.ts"] });
      expect(await readFile(join(workspace.sourceDir, "release.ts"), "utf8")).toBe("release\n");
      await expect(reopened.fetchExtraContext({ path: "next.ts", revision: moved }, workspace)).rejects.toThrow();
      authorized = false;
      await expect(reopened.authorizeCachedContext!()).rejects.toThrow("review authorization was revoked");
      await expect(reopened.fetchExtraContext({ path: "release.ts" }, workspace)).rejects.toThrow("review authorization was revoked");
    } finally { await repo.cleanup(); }
  }, 60_000);

  it("rejects a forbidden named target before contacting the remote", async () => {
    const commands: string[][] = [];
    const vcs = createGitVcsAdapter({ repositoryDir: "build/tmp/no-git-cache", remoteUrl: "https://fixture.invalid/repo.git",
      async git(args) {
        commands.push([...args]);
        if (args[0] !== "check-ref-format") throw new Error("No remote operation should run.");
        return { stdout: "", stderr: "" };
      },
    });
    await expect(vcs.resolveFixedReviewTarget({ kind: "branch", name: "private" }, allowed))
      .rejects.toMatchObject({ code: "target_not_found" });
    expect(commands).toEqual([["check-ref-format", "refs/heads/private"]]);
  });

  it("keeps old and new paths for pure and edited renames", async () => {
    const repo = await repository("sha1");
    try {
      const original = "first\nsecond\n" + "unchanged common line with enough bytes\n".repeat(6);
      const [, pureHead, editedHead] = await importFixtureHistory(repo.remote, [
        { branch: "main", files: { "old space.txt": original } },
        { branch: "main", parent: ":1", remove: ["old space.txt"], files: { "new space.txt": original } },
        { branch: "main", parent: ":2", remove: ["new space.txt"], files: { "edited space.txt": original.replace("second", "second edited") } },
      ]);
      const vcs = createGitVcsAdapter({ repositoryDir: repo.remote });
      const pure = await vcs.resolveFixedReviewTarget({ kind: "commit", oid: pureHead }, allowed);
      expect([...pure.files].sort()).toEqual(["new space.txt", "old space.txt"]);
      const pureDiff = await vcs.diff({ baseRevision: pure.base, headRevision: pure.head, files: pure.files });
      expect(pureDiff.files).toHaveLength(1);
      expect(pureDiff.files[0]).toMatchObject({ oldPath: "old space.txt", newPath: "new space.txt", status: "renamed" });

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
