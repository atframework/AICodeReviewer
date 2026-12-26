import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, expect, it } from "vitest";

import { readDiff, readSourceRange, sourceLines, streamSourceCommand, type RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { createP4RevisionSource } from "@aicr/plugin-vcs-p4";
import { createSvnRevisionSource } from "@aicr/plugin-vcs-svn";

import { diffReader, obligationsFor } from "../src/workers/maintenance-diff.js";

it("S03 distinguishes binary metadata from a complete text diff or pure rename", async () => {
  const source = { async *diffStream() {
    yield Buffer.from("diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n");
    yield Buffer.from("diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n");
  } };
  const paths = ["a.png", "old", "new"];
  const reader = diffReader({ source: source as unknown as RevisionSource,
    readBody: () => undefined }, { revisions: { kind: "git", headRevision: "a", repositoryId: "r", viewDigest: "v" } },
  paths, 65536);
  const manifest = await reader.inspect(createTestCall());
  expect(manifest).toMatchObject({ uncovered: ["a.png"], binaryPaths: ["a.png"] });
  expect(() => obligationsFor(manifest, paths, "scope", "a")).toThrow(/coverage_incomplete/u);
});

const root = resolve("build/tmp/v121-source");
const dirs: string[] = [];
function fixture() {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "local-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.email=source@example.invalid",
    "-c", "user.name=Local", ...args], { cwd: dir, windowsHide: true, encoding: "utf8" }).trim();
}

function createRepo() {
  const dir = fixture();
  const repo = join(dir, "source");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "old.md"), "initial\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial");
  return { dir, repo, base: git(repo, "rev-parse", "HEAD") };
}

const call = createTestCall();
const proof = (revision: string, path = "refs/heads/main") => ({ repo: "repo",
  changeRef: { id: "id", kind: "source", digest: "d", scope: "s", mediaType: "text/plain", byteLength: 0, revision, path } });

it("S01 refreshes a stale origin pin, shares it without modifying local branches, and refuses history changes", async () => {
  const { repo, dir, base } = createRepo();
  const local = join(dir, "local");
  git(dir, "clone", "-q", repo, local);
  git(repo, "commit", "-q", "--allow-empty", "-m", "published");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "v1", base);
  git(repo, "branch", "v2", head);
  git(repo, "switch", "-q", "v2");
  git(local, "fetch", "-q", "origin");
  writeFileSync(join(local, "old.md"), "dirty");
  const source = createGitRevisionSource({ repositories: { repo: local } }).source;
  const read = (head: string) => source.resolve({ repo: "repo", target: { head } }, call);
  const observed = await Promise.all(Array.from({ length: 6 }, () => read("refs/heads/main")));
  expect(observed.map((row) => row.integrationSource)).toEqual(Array(6).fill(observed[0]!.integrationSource));
  expect(observed[0]).toMatchObject({ headRevision: head, integrationSource: { kind: "origin", revision: head } });
  expect(await read("refs/heads/v1")).toMatchObject({ headRevision: base });
  expect(await read("refs/heads/v2")).toMatchObject({ headRevision: head });
  expect(await source.changeStatus!(proof(head), call)).toMatchObject({ state: "integrated", targetRevision: head });
  expect(await source.changeStatus!(proof(head, "refs/heads/v1"), call)).toMatchObject({ state: "open", targetRevision: base });
  expect(await source.changeStatus!(proof(head, "HEAD"), call)).toMatchObject({ state: "unknown" });
  git(repo, "branch", "-f", "main", base);
  expect(await source.changeStatus!(proof(head), call)).toMatchObject({ state: "unknown", reasonCode: "errors.vcs_git_history_rewritten" });
  git(repo, "branch", "-D", "main");
  await expect(read("refs/heads/main")).rejects.toThrow("errors.vcs_git_trusted_fetch_failed");
  expect((await read(head)).headRevision).toBe(head);
  expect(git(local, "rev-parse", "main")).toBe(base);
  expect(git(local, "for-each-ref", "refs/aicr/incoming")).toBe("");
  expect(readFileSync(join(local, "old.md"), "utf8")).toBe("dirty");
  git(local, "remote", "set-url", "origin", join(dir, "missing-origin"));
  await expect(read("refs/heads/v2")).rejects.toThrow("errors.vcs_git_origin_changed");
  git(local, "remote", "remove", "origin");
  await expect(read("refs/heads/v2")).rejects.toThrow("errors.vcs_git_origin_missing");
  const shallow = join(dir, "shallow");
  git(dir, "clone", "--depth=1", "-q", pathToFileURL(repo).href, shallow);
  await expect(createGitRevisionSource({ repositories: { repo: shallow } }).source.resolve({
    repo: "repo", target: { head: "refs/heads/v2" },
  }, call)).rejects.toThrow("errors.vcs_git_history_shallow");
}, 90_000);

it("S03 reads 1726+ paths, an 80 MiB unbroken line, multi-byte continuation and a trailing sentinel", async () => {
  const { repo, base, dir } = createRepo();
  for (let n = 0; n < 1726; n++) writeFileSync(join(repo, "small-" + n), n + "\n");
  git(repo, "mv", "old.md", "重命名 文档.md");
  writeFileSync(join(repo, "binary.dat"), Buffer.from([0, 1, 2]));
  const giant = join(repo, "giant.md");
  const block = Buffer.alloc(1024 * 1024, 65);
  for (let i = 0; i < 80; i++) appendFileSync(giant, block);
  appendFileSync(giant, "边界".repeat(30_000));
  writeFileSync(join(repo, "zzzz-sentinel.md"), "NOT-DROPPED");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "large");
  const head = git(repo, "rev-parse", "HEAD");
  const request = { repo: "repo", head, base, limit: { currency: "USD", maxBytes: 65536 } };
  const handle = createGitRevisionSource({ repositories: { repo }, materializeRootDir: join(dir, "trees") });
  const { source } = handle;
  const paths = (await source.listChanges({ repo: "repo", base, head }, call)).items
    .flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path]);
  expect(new Set(paths).size).toBe(1731);
  expect(paths).toContain("zzzz-sentinel.md");
  const preview = await source.diff(request, call);
  expect(handle.readCachedBody(preview.id, true)).toHaveLength(65536);
  const raw = join(dir, "expected.diff");
  const fd = openSync(raw, "wx");
  try {
    const check = spawnSync("git", ["-c", "core.quotePath=false", "diff", "-M", base, head, "--"], {
      cwd: repo, windowsHide: true, stdio: ["ignore", fd, "pipe"],
    });
    expect(check.status).toBe(0);
  } finally { closeSync(fd); }
  const hash = createHash("sha256");
  for await (const part of createReadStream(raw)) hash.update(part);
  const reader = diffReader({ source, readBody: handle.readCachedBody }, {
    revisions: { kind: "git", repositoryId: "repo", baseRevision: base, headRevision: head, viewDigest: "test" },
  }, paths, 65536);
  const manifest = await reader.inspect(call);
  expect(manifest.uncovered).toEqual(["binary.dat"]);
  expect(manifest.binaryPaths).toEqual(["binary.dat"]);
  expect(() => obligationsFor(manifest, paths, "scope", head)).toThrow(/coverage_incomplete/u);
  expect(manifest.digest).toBe(hash.digest("hex"));
  expect(manifest.bytes).toBeGreaterThan(72_372_224);
  expect(manifest.parts.every((part) => part.end - part.start <= 65536)).toBe(true);
  expect(new Set(manifest.parts.flatMap((part) => part.paths))).toEqual(new Set(paths));
  // Verify the complete positive path on a separate revision containing all
  // text files, without treating Git's binary marker as source evidence.
  git(repo, "rm", "-q", "binary.dat");
  git(repo, "commit", "-q", "-m", "text evidence");
  const textHead = git(repo, "rev-parse", "HEAD");
  const textPaths = paths.filter((path) => path !== "binary.dat");
  const textManifest = await diffReader({ source, readBody: handle.readCachedBody }, {
    revisions: { kind: "git", repositoryId: "repo", baseRevision: base, headRevision: textHead, viewDigest: "test" },
  }, textPaths, 65536).inspect(call);
  expect(textManifest.uncovered).toEqual([]);
  expect(new Set(obligationsFor(textManifest, textPaths, "scope", textHead).obligations.map((o) => o.sourceRefs[0]!.path)))
    .toEqual(new Set(textPaths));
  let sentinel = false;
  for await (const { buffer } of reader.parts(call)) {
    if (buffer.toString().includes("NOT-DROPPED")) sentinel = true;
    expect(buffer.toString().includes("\ufffd")).toBe(false);
  }
  expect(sentinel).toBe(true);
  const ac = new AbortController();
  const read = (async () => {
    for await (const part of readDiff(source, request, { ...call, signal: ac.signal }, handle.readCachedBody)) {
      if (part.length) ac.abort();
    }
  })();
  await expect(read).rejects.toThrow("errors.vcs_git_cancelled");
  await expect(source.materialize({ repo: "repo", snapshot: head, paths: ["giant.md"], maxBytes: 20 }, call))
    .rejects.toThrow("errors.vcs_materialize_bytes_exceeded");
  expect(readdirSync(join(dir, "trees"))).toEqual([]);
}, 180_000);

it("S03 keeps selected SVN paths across deletions and streams only the approved P4 view", async () => {
  const dir = fixture();
  const repo = join(dir, "svn");
  const local = join(dir, "work");
  execFileSync("svnadmin", ["create", repo], { windowsHide: true });
  const url = pathToFileURL(repo).href;
  execFileSync("svn", ["checkout", "-q", url, local], { windowsHide: true });
  const svn = (...args: string[]) => execFileSync("svn", args, { cwd: local, windowsHide: true });
  writeFileSync(join(local, "first.txt"), "start\n");
  svn("add", "first.txt");
  svn("commit", "-m", "initial");
  svn("delete", "first.txt");
  writeFileSync(join(local, "second.txt"), "other\n");
  svn("add", "second.txt");
  svn("commit", "-m", "second");
  const handle = createSvnRevisionSource({ repositories: { repo: url } });
  const req = { repo: "repo", base: "1", head: "2", limit: { currency: "USD" }, paths: ["first.txt"] };
  const patch = handle.readCachedBody((await handle.source.diff(req, call)).id)!.toString("utf8");
  expect(patch).toContain("-start");
  expect(patch).not.toContain("+other");
  const p4 = createP4RevisionSource({
    materializeRootDir: join(dir, "p4"),
    repositories: { repo: { depotPrefix: "//depot/one", streamName: "//depot/one", viewMappings: ["share ..."] } },
    runCommand: async () => Buffer.from("==== //depot/two/b#1 (text) ====\n+private\n==== //depot/one/a#1 (text) ====\n+allowed\n"),
  });
  const ref = await p4.source.diff({ repo: "repo", head: "@2", limit: { currency: "USD" } }, call);
  const content = p4.readCachedBody(ref.id, true)!.toString();
  expect(content).toContain("+allowed");
  expect(content).not.toContain("+private");
  expect(readdirSync(join(dir, "p4"))).toEqual([]);
});

it("S03 preserves UTF-8 and ranges across boundaries, drains stderr and verifies late failure", async () => {
  const parts = async function* () {
    for (const byte of Buffer.from("A\r\n世界\nlast")) yield Buffer.of(byte);
  };
  const lines: string[] = [];
  for await (const { bytes } of sourceLines(parts(), 4)) lines.push(bytes.toString());
  expect(lines.join("")).toEqual("A\r\n世界\nlast");
  expect((await readSourceRange(parts(), { unit: "lines", start: 2, end: 2 })).toString()).toEqual("世界");
  expect((await readSourceRange(parts(), { unit: "bytes", start: 0, end: 2 })).toString()).toEqual("A\r");
  const failed = (async () => {
    for await (const bytes of streamSourceCommand(process.execPath,
      ["-e", "process.stderr.write('x'.repeat(500000)); process.stdout.write('prefix'); process.exitCode = 2"], { vcs: "git" })) {
      expect(bytes.toString()).toBe("prefix");
    }
  })();
  await expect(failed).rejects.toThrow("errors.vcs_git_command_failed");
});
