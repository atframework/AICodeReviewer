import { afterEach, expect, it, vi } from "vitest";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { streamSourceCommand } from "@aicr/plugin-sdk/contracts/source";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { createGitRevisionSource } from "../src/index.js";
import { pushFetcher } from "../src/trusted-ref.js";

vi.mock(import("@aicr/plugin-sdk/contracts/source"), async (load) => ({
  ...await load(), streamSourceCommand: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(streamSourceCommand).mockReset();
});

const headId = "a".repeat(40);
const baseId = "b".repeat(40);

function delayedFetch(outcome: "available" | "missing" | "cancelled" | "native") {
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 6_000 ? deadline.signal : timeout(ms));
  const reads: string[][] = [];
  let fetches = 0;
  vi.mocked(streamSourceCommand).mockImplementation(async function* (_git, args, { signal }) {
    if (args.includes("log")) {
      reads.push(args.slice(args.indexOf("--end-of-options") + 1));
      if (!fetches || outcome === "missing") {
        throw createSdkError(ErrorCode.TransportError, "errors.vcs_git_command_failed", { cause: { code: 128 } });
      }
      yield Buffer.from(`${headId}\t1700000000\t${baseId}\n${baseId}\t1690000000\t\n`);
    } else if (args.includes("fetch")) {
      fetches++;
      if (outcome === "cancelled") caller.abort();
      deadline.abort(new DOMException("test deadline", "TimeoutError"));
      if (outcome === "native") signal!.throwIfAborted();
      throw createSdkError(ErrorCode.Cancelled, "errors.vcs_git_cancelled");
    } else if (args.includes("remote")) {
      yield Buffer.from("configured-origin");
    } else if (!args.includes("check-ref-format") && !args.includes("update-ref")) {
      throw new Error("unexpected Git command");
    }
  });
  const source = createGitRevisionSource({ repositories: { repo: "." } }).source;
  const resolve = (target = {}) => source.resolve({ repo: "repo", target: { head: headId, base: baseId, ...target } },
    { ...createTestCall(), signal: caller.signal });
  return { resolve, reads, fetchCount: () => fetches };
}

it.each(["available", "native"] as const)("reads both immutable commits once more after a fetch deadline (%s)", async (outcome) => {
  const { resolve, reads, fetchCount } = delayedFetch(outcome);
  await expect(resolve()).resolves.toMatchObject({ headRevision: headId, baseRevision: baseId });
  const commits = [headId + "^{commit}", baseId + "^{commit}", "--"];
  expect(reads).toEqual([commits, commits]);
  expect(fetchCount()).toBe(1);
});

it("reports a timeout when the pinned objects are still missing", async () => {
  const { resolve, reads, fetchCount } = delayedFetch("missing");
  await expect(resolve()).rejects.toMatchObject({ code: ErrorCode.Timeout, messageKey: "errors.vcs_git_fetch_timeout" });
  expect(reads).toHaveLength(2);
  expect(fetchCount()).toBe(1);
});

it.each([{ gitTagRef: "refs/tags/release" }, { head: "HEAD" }, { base: "HEAD" }])(
  "does not substitute objects for an unverified tag or moving ref %j", async (target) => {
    const { resolve, reads } = delayedFetch("available");
    await expect(resolve(target)).rejects.toMatchObject({ code: ErrorCode.Timeout });
    expect(reads).toHaveLength(1);
  });

it("honors delivery cancellation even if the fetch also times out", async () => {
  const { resolve, reads } = delayedFetch("cancelled");
  await expect(resolve()).rejects.toMatchObject({ code: ErrorCode.Cancelled, messageKey: "errors.vcs_git_cancelled" });
  expect(reads).toHaveLength(1);
});

it("keeps a shared fetch alive until the final reader leaves", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const done = Promise.withResolvers<Buffer>();
  let sends = 0;
  const fetch = pushFetcher(async (_dir, args, signal) => {
    if (!args.includes("fetch")) return Buffer.from("origin-path");
    sends++;
    started.resolve(signal!);
    return done.promise;
  });
  const first = new AbortController();
  const second = new AbortController();
  const head = "a".repeat(40);
  const a = fetch("local", head, undefined, first.signal);
  const b = fetch("local", head, undefined, second.signal);
  const active = await started.promise;
  first.abort();
  await expect(a).rejects.toThrow(/vcs_git_cancelled/u);
  expect(active.aborted).toBe(false);
  second.abort();
  await expect(b).rejects.toThrow(/vcs_git_cancelled/u);
  expect(active.aborted).toBe(true);
  expect(sends).toBe(1);
  done.resolve(Buffer.alloc(0));
  await fetch("local", head, undefined, new AbortController().signal);
  expect(sends).toBe(2);
});

it("batches only verified pinned blobs, preserving order, byte limits and binary framing", async () => {
  const handle = createGitRevisionSource({ repositories: { repo: "." } });
  const pin = { repository: "repo", version: headId } as Parameters<typeof handle.source.readMany>[0]["pin"];
  const paths = ["a b", "wrong", "large", "empty", "last"];
  const header = (size: number) => baseId + " blob " + size + "\n";
  const git = vi.mocked(streamSourceCommand).mockImplementation(async function* (_git, args, { stdin }) {
    if (args.includes("--batch-check")) {
      expect(stdin?.toString()).toBe(paths.map(path => headId + ":" + path + "\n").join(""));
      yield Buffer.from([3, 1, 2, 0, 1].map(header).join(""));
    } else {
      expect(args).toContain("--batch");
      expect(stdin?.toString()).toBe((baseId + "\n").repeat(3));
      yield Buffer.from(header(3) + "\0\n");
      yield Buffer.from("x\n" + header(0) + "\n" + header(1) + "z\n");
    }
  });
  const results = await handle.source.readMany({ pin, items: paths.map(path => ({
    path, objectId: path === "wrong" ? headId : baseId,
  })), limit: { currency: "USD", maxBytes: 4 } }, createTestCall());
  expect(git).toHaveBeenCalledTimes(2);
  expect(results.map(row => row.state)).toEqual(["ok", "changed", "over_limit", "ok", "ok"]);
  expect(results.flatMap(row => row.state === "ok" ? [handle.readCachedBody(row.value.id)?.toString()] : []))
    .toEqual(["\0\nx", "", "z"]);
});
