import { lstat, open } from "node:fs/promises";
import { contentHashOf, type ReviewEvent } from "@aicr/core";
import { z } from "zod";
import { parseUniqueJson } from "./unique-json.js";

type Target = Readonly<{ workspace: string; trigger: string; provider: string; repository: string; head: string; base: string }>;
/** Embedders authenticate the CI service and select the latest completed check attempt. Never read this from PR data. */
export interface TrustedReviewChecks {
  readonly sources: readonly string[];
  readonly requireSourceRepository?: boolean;
  read(target: Target, signal: AbortSignal): Promise<unknown>;
}

const check = z.strictObject({
  kind: z.enum(["build", "test", "static_analysis"]),
  outcome: z.enum(["passed", "failed", "skipped", "pending"]),
});
const receipt = z.strictObject({
  workspace: z.string(), trigger: z.string(), provider: z.string(), repository: z.string(), head: z.string(), base: z.string(),
  source: z.string().min(1).max(128), attempt: z.string().min(1).max(128), checks: z.array(check).min(1).max(3),
});

const published = receipt.extend({ source: z.literal("host-ci"), issuedAt: z.iso.datetime({ offset: true }) });
const maxBytes = 256 * 1024;

/** The operator selects one read-only file outside the reviewed checkout. CI replaces it atomically. */
export function trustedCheckFile(path: string): TrustedReviewChecks {
  return {
    sources: ["host-ci"],
    requireSourceRepository: true,
    async read(target, signal) {
      signal.throwIfAborted();
      const entry = await lstat(path);
      if (!entry.isFile() || entry.size > maxBytes) return;
      const handle = await open(path, "r");
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes || stat.ino !== entry.ino || stat.dev !== entry.dev) return;
        const bytes = Buffer.alloc(stat.size + 1);
        let used = 0;
        while (used < bytes.length) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(bytes, used, bytes.length - used);
          if (!bytesRead) break;
          used += bytesRead;
        }
        if (used !== stat.size) return;
        const data = parseUniqueJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)));
        if (!Array.isArray(data) || data.length > 256) return;
        const matches = z.array(published).parse(data).filter(row =>
          Object.entries(target).every(([key, value]) => row[key as keyof Target] === value));
        if (matches.length !== 1) return;
        const { issuedAt, ...result } = matches[0]!;
        const age = Date.now() - Date.parse(issuedAt);
        if (age >= 0 && age <= 15 * 60_000) return result;
      } finally { await handle.close(); }
    },
  };
}

export async function readTrustedChecks(event: ReviewEvent, adapter: TrustedReviewChecks, signal: AbortSignal) {
  const { headSha: head, baseSha: base, repoRef: repository, workspaceId: workspace, triggerName: trigger, provider } = event;
  const unavailable = { state: "unavailable" } as const;
  if (!repository || !head || !base || ![head, base].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(id)) ||
      !adapter.sources.length || ((adapter.requireSourceRepository || event.sourceRepoRef) &&
        event.sourceRepoRef !== repository)) return unavailable;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  const target = Object.freeze({ head, base, repository, workspace, trigger, provider });
  try {
    timeout.throwIfAborted();
    const raw = await Promise.race([adapter.read(target, timeout), new Promise<never>((_, reject) => {
      timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
    })]);
    timeout.throwIfAborted();
    const data = receipt.parse(raw);
    if (!Object.entries(target).every(([key, value]) => data[key as keyof Target] === value) ||
        !adapter.sources.includes(data.source) || new Set(data.checks.map(item => item.kind)).size !== data.checks.length) {
      return unavailable;
    }
    const checks = data.checks;
    return { state: "bound" as const, digest: contentHashOf(data), checks };
  } catch { return unavailable; }
}
