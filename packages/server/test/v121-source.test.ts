import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import type { AdminIngressEventView } from "@aicr/plugin-sdk/browser";
import { readDiff, readSourceRange, sourceLines, streamSourceCommand, type RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { createP4RevisionSource } from "@aicr/plugin-vcs-p4";
import { createSvnRevisionSource } from "@aicr/plugin-vcs-svn";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";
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

it("S01 resolves simultaneous branch and annotated tag pushes despite a tracking lock", async () => {
  const { repo, dir, base } = createRepo();
  const local = join(dir, "cache");
  git(dir, "clone", "-q", "--no-local", "--no-tags", repo, local);
  git(repo, "commit", "-q", "--allow-empty", "-m", "release");
  const head = git(repo, "rev-parse", "HEAD");
  const tag = "refs/tags/release/v1";
  git(repo, "tag", "-a", "release/v1", "-m", "tag object");
  git(repo, "tag", "-a", "unrelated", "-m", "not requested");
  const after = git(repo, "rev-parse", tag);
  expect(after).not.toBe(head);
  const source = createGitRevisionSource({ repositories: { repo: local } }).source;
  const read = (target: Record<string, string>) => source.resolve({ repo: "repo", target }, createTestCall());
  // A peer can hold the tracking lock after fetch has installed all objects.
  const tracking = join(local, ".git", "refs", "remotes", "origin");
  mkdirSync(tracking, { recursive: true });
  writeFileSync(join(tracking, "main.lock"), "peer");
  writeFileSync(join(local, ".git", "FETCH_HEAD"), "preserve");
  writeFileSync(join(local, "old.md"), "dirty");
  const results = await Promise.allSettled([read({ base, head }), read({ head: after, gitTagRef: tag }), read({ base, head })]);
  expect(results.map((result) => result.status === "fulfilled" ? result.value.headRevision : result.reason.message))
    .toEqual([head, head, head]);
  expect(git(local, "rev-parse", "main")).toBe(base);
  expect(git(local, "for-each-ref", "refs/tags/", "refs/aicr/incoming/")).toBe("");
  expect(readFileSync(join(local, ".git", "FETCH_HEAD"), "utf8")).toBe("preserve");
  expect(readFileSync(join(tracking, "main.lock"), "utf8")).toBe("peer");
  expect(readFileSync(join(local, "old.md"), "utf8")).toBe("dirty");
  const other = git(repo, "rev-parse", "refs/tags/unrelated");
  await expect(read({ head: other })).rejects.toThrow();
  await expect(read({ head: other, gitTagRef: "refs/tags/*" })).rejects.toThrow();
  await expect(read({ head: other, gitTagRef: "refs/heads/main" })).rejects.toThrow();
  await expect(read({ head: other, gitTagRef: tag })).rejects.toThrow();
  expect(git(local, "for-each-ref", "refs/tags/", "refs/aicr/incoming/")).toBe("");
}, 30_000);

it("S01 admits signed sibling deliveries, replays by ID and scopes Git failures after authorization", async () => {
  const { repo, dir, base } = createRepo();
  const local = join(dir, "cache");
  git(dir, "clone", "-q", "--no-local", "--no-tags", repo, local);
  git(repo, "commit", "-q", "--allow-empty", "-m", "release");
  git(repo, "tag", "-a", "release", "-m", "signed event");
  const head = git(repo, "rev-parse", "HEAD");
  const tag = "refs/tags/release";
  const after = git(repo, "rev-parse", tag);
  const secret = randomUUID();
  const token = randomUUID();
  vi.stubEnv("AICR_GIT_PUSH_TEST", secret);
  let server: Awaited<ReturnType<typeof createPluginPlatformServer>> | undefined;
  try {
    server = await createPluginPlatformServer({
      dataDir: join(dir, "service"), modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "unused" },
      platformConfig: parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
        schema_version: "1.0.0", defaults: { knowledge: { periodic_audit: { enabled: false } } },
        workspaces: { team: { git_repositories: { repo: local },
          webhooks: [{ provider: "github", secret_env: "AICR_GIT_PUSH_TEST", repositories: ["repo"] }] } },
      } })),
      auth: { users: [], apiTokens: [{ tokenId: "team", tokenSha256: hashApiToken(token), audience: "machine-api",
        scopes: ["review:create"], workspaces: ["team"] }] },
    });
    vi.spyOn(server.pipeline, "processNextJob").mockResolvedValue({ processed: false });
    const url = server.url;
    const post = (id: string, ref: string, sha: string, name = "repo", key = secret) => {
      const body = JSON.stringify({ ref, before: ref === tag ? "0".repeat(40) : base, after: sha, repository: { full_name: name } });
      return fetch(url + "/webhooks/github", { method: "POST", body, headers: {
        "content-type": "application/json", "x-github-event": "push", "x-github-delivery": id,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
      } });
    };
    expect((await post("forged", tag, after, "repo", "wrong")).status).toBe(401);
    expect((await post("unlisted", tag, after, "unlisted")).status).toBe(401);
    expect((await fetch(url + "/api/reviews", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token, "x-aicr-workspace": "team" },
      body: JSON.stringify({ intent: { sourceInstanceId: "github-webhook", sourceEventId: "api", repositoryId: "repo",
        targetKind: "push", action: "review", branch: tag }, targetRef: { head: after, gitTagRef: tag } }),
    })).status).toBe(403);
    expect(spawnSync("git", ["cat-file", "-e", after], { cwd: local, windowsHide: true }).status).not.toBe(0);
    const deliveries = await Promise.all([post("branch", "refs/heads/main", head), post("tag", tag, after)]);
    expect(deliveries.map((item) => item.status).sort()).toEqual([200, 202]);
    const admissions = await server.storage.stateStore.scan<{ runId: string; pushRef: string }>(
      { collection: "admission_source_event" }, createTestCall());
    expect(admissions.items.map(({ value }) => value.pushRef).sort()).toEqual(["refs/heads/main", tag]);
    expect(new Set(admissions.items.map(({ value }) => value.runId)).size).toBe(1);
    expect((await server.storage.stateStore.scan({ collection: "review_run" }, createTestCall())).items).toHaveLength(1);
    expect((await post("tag", tag, after)).status).toBe(200);
    expect((await post("tag", tag, head)).status).toBe(409);
    const fetched = vi.spyOn(AbortSignal, "timeout");
    expect((await post("moved", tag, "d".repeat(40))).status).toBe(409);
    expect(fetched.mock.calls.filter(([ms]) => ms === 6_000)).toHaveLength(1);
    fetched.mockRestore();

    // The winner can still change the deduplication row before we commit.
    const store = server.storage.stateStore;
    const commit = store.commit.bind(store);
    let writes = 0;
    const contested = vi.spyOn(store, "commit").mockImplementation(async (change, call) => {
      if (change.mutations.some((item) => item.collection === "admission_source_event")) {
        writes++;
        if (writes === 1) throw createSdkError(ErrorCode.Conflict, "errors.state_version_mismatch");
      }
      return commit(change, call);
    });
    expect((await post("branch-again", "refs/heads/main", head)).status).toBe(200);
    expect(writes).toBe(2);
    contested.mockRestore();

    expect((await post("missing", "refs/tags/secret-label", "a".repeat(40))).status).toBe(500);
    expect((await post("missing-branch", "refs/heads/hidden", "b".repeat(40))).status).toBe(500);
    const timeout = AbortSignal.timeout;
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 6_000 ? AbortSignal.abort(new DOMException("test deadline", "TimeoutError")) : timeout(ms));
    expect((await post("slow", "refs/heads/hidden", "c".repeat(40))).status).toBe(504);
    deadline.mockRestore();
    const rows = await server.storage.stateStore.scan<AdminIngressEventView>({ collection: "admin_ingress_events" }, createTestCall());
    for (const { value } of rows.items) {
      expect(value.durationMs).toBeGreaterThanOrEqual(0);
      expect(Number.isSafeInteger(value.durationMs)).toBe(true);
    }
    const rejected = rows.items.map(({ value }) => value).filter((item) => item.status === "rejected");
    expect(rejected.find(({ httpStatus }) => httpStatus === 504)).toMatchObject({
      workspaceUid: "team", repositoryId: "repo", eventType: "push:review:branch", reasonCode: "errors.vcs_git_fetch_timeout",
    });
    expect(rejected.filter(({ httpStatus }) => httpStatus === 500)).toEqual(expect.arrayContaining(["branch", "tag"].map((kind) =>
      expect.objectContaining({ workspaceUid: "team", repositoryId: "repo", eventType: "push:review:" + kind }))));
    for (const row of rejected.filter(({ httpStatus }) => httpStatus === 401)) {
      expect(row.repositoryId).toBeUndefined();
      expect(row.eventType).toBeUndefined();
    }
    expect(JSON.stringify(rejected)).not.toMatch(/secret-label|hidden|unlisted/u);
  } finally {
    await server?.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 45_000);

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
