import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitVcsAdapter } from "../src/git.js";
import { createSvnVcsAdapter } from "../src/svn.js";
import { P4VcsAdapter } from "../src/p4.js";

describe("Git review commit metadata", () => {
  let root = "";
  let base = "";
  let side = "";
  let main = "";
  let head = "";
  let vcs: ReturnType<typeof createGitVcsAdapter>;

  beforeAll(async () => {
    await mkdir("build/tmp", { recursive: true });
    root = await mkdtemp(resolve("build/tmp/review-git-"));
    execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: root });
    const data = (value: string) => `data ${Buffer.byteLength(value)}\n${value}\n`;
    const commit = (branch: string, mark: number, path: string, content: string, parents: readonly string[]) => {
      const time = `${1700000000 + mark} +0000`;
      return [
        `commit refs/heads/${branch}`, `mark :${mark}`,
        `author Raw Author <raw@example.com> ${time}`, `committer Commit Bot <bot@example.com> ${time}`,
        data(path).trimEnd(), ...parents,
        `M 100644 inline ${JSON.stringify(path)}`, data(content),
      ].join("\n");
    };
    const input = [
      commit("main", 1, "base.txt", "base\n", []),
      commit("side", 2, "中文 文件.txt", "side\n", ["from :1"]),
      commit("main", 3, "main.txt", "main\n", ["from :1"]),
      commit("main", 4, "中文 文件.txt", "side\n", ["from :3", "merge :2"]),
      "get-mark :1", "get-mark :2", "get-mark :3", "get-mark :4", "done", "",
    ].join("\n");
    const revisions = execFileSync("git", ["fast-import", "--quiet", "--done"], { cwd: root, encoding: "utf8", input })
      .trim().split(/\r?\n/u);
    if (revisions.length !== 4) throw new Error("The fixture did not create four revisions.");
    [base, side, main, head] = revisions as [string, string, string, string];
    vcs = createGitVcsAdapter({ repositoryDir: root });
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  // Two records still exercise pagination and uniqueness while avoiding an
  // extra round of Git subprocesses under the full-suite worker load.
  const query = () => ({ scopeRef: "main", baseRevision: base, headRevision: head, maxRecords: 2, maxBytes: 1_048_576 });

  it("walks merged ancestry across pages without overlap and preserves raw authors", async () => {
    const records = [];
    let cursor: string | undefined;
    do {
      const page = await vcs.listReviewCommitMetadataPage({ ...query(), ...(cursor ? { cursor } : {}) });
      records.push(...page.records); cursor = page.nextCursor;
    } while (cursor);
    expect(records.map(record => record.revision).sort()).toEqual([head, side, main].sort());
    expect(records[0]?.revision).toBe(head);
    expect(records.find(record => record.revision === side)).toMatchObject({ authorName: "Raw Author",
      authorEmail: "raw@example.com", committerName: "Commit Bot", changedPaths: ["中文 文件.txt"] });
    expect(records[0]?.changedPaths).toEqual(["中文 文件.txt"]);
  });

  it("reads root and merge diffs and validates review revision inputs", async () => {
    const single = await vcs.listReviewCommitMetadataPage({ ...query(), baseRevision: undefined, maxRecords: 10 });
    expect(single.records.map(record => record.revision)).toEqual([head]);
    const initial = await vcs.listReviewCommitMetadataPage({ scopeRef: "main", headRevision: base, maxRecords: 10, maxBytes: 1_048_576 });
    expect(initial.records[0]?.parents).toEqual([]);
    expect(initial.records[0]?.changedPaths).toEqual(["base.txt"]);
    const patch = await vcs.diff({ headRevision: base, files: ["base.txt"] });
    expect(patch.files[0]?.hunks[0]?.lines).toContainEqual(expect.objectContaining({ kind: "add", content: "base" }));
    await expect(vcs.listReviewCommitMetadataPage({ ...query(), headRevision: "--all" })).rejects.toThrow("Invalid review");
    await expect(vcs.listReviewCommitMetadataPage({ ...query(), cursor: "-1" })).rejects.toThrow("Invalid review");
    expect((await vcs.listReviewCommitMetadataPage({ ...query(), baseRevision: head })).records).toEqual([]);
  });
});

describe("SVN and P4 review commit metadata", () => {
  it("limits SVN single-revision reads and pins the adapter scope instead of an event label", async () => {
    const calls: string[][] = [];
    const vcs = createSvnVcsAdapter({ repositoryDir: "build/tmp/svn-review", repositoryUrl: "https://svn.example/project/trunk",
      svn: async args => { calls.push([...args]); return { stdout: '<log><logentry revision="42"><author>alice</author></logentry></log>', stderr: "" }; } });
    const page = await vcs.listReviewCommitMetadataPage({ scopeRef: "project", headRevision: "42", maxRecords: 20, maxBytes: 1_048_576 });
    expect(calls[0]).toEqual(expect.arrayContaining(["42:42", "https://svn.example/project/trunk@42"]));
    expect(page.records[0]).toMatchObject({ revision: "42", svnAuthor: "alice" });
  });

  it("limits P4 single-changelist reads and keeps the recorded submitter workspace", async () => {
    const calls: string[][] = [];
    const vcs = new P4VcsAdapter({ repositoryDir: "build/tmp/p4-review", depot: "//depot/main",
      p4: async args => { calls.push([...args]); return { stdout: args.includes("changes")
        ? "Change 42 on 2026/09/15 by alice@submit-client 'change'\n"
        : "Change 42 by alice@submit-client\n\nAffected files ...\n\n... //depot/main/a.txt#1 add\n", stderr: "" }; } });
    const page = await vcs.listReviewCommitMetadataPage({ scopeRef: "label", headRevision: "42", maxRecords: 20, maxBytes: 1_048_576 });
    expect(calls[0]).toContain("//depot/main/...@>41,@<=42");
    expect(page.records[0]).toMatchObject({ revision: "42", p4User: "alice", p4Client: "submit-client" });
  });
});
