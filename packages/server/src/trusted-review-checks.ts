import { contentHashOf, type ReviewEvent } from "@aicr/core";
import { z } from "zod";

type Target = Readonly<{ workspace: string; trigger: string; provider: string; repository: string; head: string; base: string }>;
/** Embedders authenticate the CI service and select the latest completed check attempt. Never read this from PR data. */
export interface TrustedReviewChecks {
  readonly sources: readonly string[];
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

export async function readTrustedChecks(event: ReviewEvent, adapter: TrustedReviewChecks, signal: AbortSignal) {
  const { headSha: head, baseSha: base, repoRef: repository, workspaceId: workspace, triggerName: trigger, provider } = event;
  const unavailable = { state: "unavailable" } as const;
  if (!repository || !head || !base || ![head, base].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(id)) ||
      !adapter.sources.length || (event.sourceRepoRef && event.sourceRepoRef !== repository)) return unavailable;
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
