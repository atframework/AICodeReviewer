import { randomUUID } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, SdkError } from "@aicr/plugin-sdk";
import type { IntegrationSource } from "@aicr/plugin-sdk/contracts/source";

type RunGit = (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<Buffer>;

export function gitExitCode(error: unknown): number | undefined {
  const cause: unknown = error instanceof SdkError ? error.cause : undefined;
  return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "number" ? cause.code : undefined;
}

/** Recover a missing push object without following unrelated tags. */
export function pushFetcher(runGit: RunGit) {
  const pending = new Map<string, { work: Promise<void>; controller: AbortController; readers: number }>();
  const origin = ["remote", "get-url", "--all", "origin"];
  const fetch = ["-c", "credential.helper=", "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules"];

  async function load(dir: string, head: string, tag: string | undefined, signal: AbortSignal) {
    const git = async (args: readonly string[]) => (await runGit(dir, args, signal)).toString("utf8").trim();
    const url = await git(origin);
    if (!url || /[\n\r]/u.test(url)) throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_ambiguous");
    if (!tag) {
      // Another worker may win the tracking-ref lock after Git installs
      // the objects. The caller still verifies the exact requested commits.
      await git([...fetch, "origin"]).catch((error: unknown) => {
        if (signal.aborted) throw error;
      });
      return;
    }
    if (!tag.startsWith("refs/tags/")) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_git_commit_required");
    await git(["check-ref-format", tag]);
    const incoming = "refs/aicr/incoming/" + randomUUID();
    try {
      await git([...fetch, "--refmap=", "origin", tag + ":" + incoming]);
      if (await git(origin) !== url) throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_changed");
      // Providers may report the tag object or the peeled commit. A moved
      // tag must never substitute its current target for the signed ID.
      const object = ["rev-parse", "--verify", "--end-of-options"];
      if (await git([...object, incoming]) !== head && await git([...object, incoming + "^{commit}"]) !== head) {
        throw createSdkError(ErrorCode.Conflict, "errors.vcs_git_tag_changed");
      }
    } finally {
      await runGit(dir, ["update-ref", "-d", incoming], AbortSignal.timeout(1_000)).catch(() => undefined);
    }
  }

  return async (dir: string, head: string, tag: string | undefined, signal: AbortSignal) => {
    const cancelledError = () => createSdkError(ErrorCode.Cancelled, "errors.vcs_git_cancelled");
    if (signal.aborted) throw cancelledError();
    const key = digestStructured([dir, head, tag]);
    let current = pending.get(key);
    if (!current) {
      const controller = new AbortController();
      const deadline = AbortSignal.timeout(6_000);
      const bounded = AbortSignal.any([controller.signal, deadline]);
      const work = load(dir, head, tag, bounded).catch((error: unknown) => {
        // Only the shared Git operation timed out. The delivery can still
        // have time left to read objects installed by a sibling delivery.
        if (deadline.aborted && !controller.signal.aborted &&
            (error === deadline.reason || (error instanceof SdkError && error.code === ErrorCode.Cancelled))) {
          throw createSdkError(ErrorCode.Timeout, "errors.vcs_git_fetch_timeout");
        }
        throw error;
      });
      current = { work, controller, readers: 0 };
      pending.set(key, current);
    }
    // A delivery may expire while another still needs this exact object.
    current.readers++;
    let abort: () => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(cancelledError());
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([current.work, cancelled]);
      if (signal.aborted) throw cancelledError();
    } finally {
      signal.removeEventListener("abort", abort);
      if (--current.readers === 0) {
        pending.delete(key);
        current.controller.abort();
      }
    }
  };
}

export function trustedBranches(runGit: RunGit, now: () => number) {
  const refreshing = new Map<string, Promise<IntegrationSource>>();

  async function refresh(dir: string, branch: string, signal: AbortSignal): Promise<IntegrationSource> {
    const git = async (args: readonly string[]) => (await runGit(dir, args, signal)).toString("utf8").trim();
    const commit = (ref: string) => git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
    if (!branch.startsWith("refs/heads/")) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_git_branch_required");
    await git(["check-ref-format", branch]);
    if (await git(["rev-parse", "--is-shallow-repository"]) !== "false") {
      throw createSdkError(ErrorCode.Conflict, "errors.vcs_git_history_shallow");
    }
    const remotes = await git(["remote"]);
    const authority = "refs/aicr/trusted/" + digestStructured(branch) + "/";
    const previous = await git(["for-each-ref", "--format=%(refname) %(objectname)", authority]);
    if (!remotes) {
      // An explicitly local repository is authoritative only before an origin
      // has been observed. Losing its remote must never silently downgrade a mirror.
      if (previous || await git(["for-each-ref", "--count=1", "refs/remotes/"])) {
        throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_missing");
      }
      return { ref: branch, kind: "local", revision: await commit(branch), refreshedAt: now() };
    }
    if (!remotes.split(/\r?\n/u).includes("origin")) throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_missing");
    const url = await git(["remote", "get-url", "--all", "origin"]);
    if (!url || /[\n\r]/u.test(url)) throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_ambiguous");
    const tracking = authority + digestStructured(url);
    const [previousRef, previousSha] = previous.split(" ");
    if (previous && (previousRef !== tracking || previous.includes("\n"))) {
      throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_changed");
    }
    const original = "refs/remotes/origin/" + branch.slice("refs/heads/".length);
    const baseline = previousSha || await git(["for-each-ref", "--format=%(objectname)", original]);
    const incoming = "refs/aicr/incoming/" + randomUUID();
    try {
      // An explicit refspec plus an empty refmap prevents updates of the user's
      // tracking refs and FETCH_HEAD. Never fetch a URL supplied by an event.
      try {
        await git(["-c", "credential.helper=", "fetch", "--no-tags", "--no-write-fetch-head",
          "--no-recurse-submodules", "--refmap=", "origin", branch + ":" + incoming]);
      } catch (error) {
        signal.throwIfAborted();
        throw createSdkError(ErrorCode.TransportError, "errors.vcs_git_trusted_fetch_failed", { cause: error });
      }
      const revision = await commit(incoming);
      if (url !== await git(["remote", "get-url", "--all", "origin"])) {
        throw createSdkError(ErrorCode.Denied, "errors.vcs_git_origin_changed");
      }
      if (baseline && baseline !== revision) {
        try {
          await git(["merge-base", "--is-ancestor", baseline, revision]);
        } catch (error) {
          if (gitExitCode(error) !== 1) throw error;
          throw createSdkError(ErrorCode.Conflict, "errors.vcs_git_history_rewritten");
        }
      }
      if (previousSha !== revision) {
        try {
          await git(["update-ref", tracking, revision, previousSha ?? "0".repeat(revision.length)]);
        } catch (error) {
          if (await commit(tracking) !== revision) throw error;
        }
      }
      return { ref: branch, kind: "origin", revision, refreshedAt: now() };
    } finally {
      await runGit(dir, ["update-ref", "-d", incoming]).catch(() => undefined);
    }
  }

  return async (dir: string, branch: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const key = digestStructured([dir, branch]);
    // Share only the in-flight operation. Every subsequent task verifies a fresh
    // advertised head, even when the previous lookup was very recent.
    let pending = refreshing.get(key);
    if (!pending) {
      pending = refresh(dir, branch, signal).finally(() => refreshing.delete(key));
      refreshing.set(key, pending);
    }
    const proof = await pending;
    signal.throwIfAborted();
    return proof;
  };
}
