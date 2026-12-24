import { join } from "node:path";
import { z } from "zod";
import { publishJson, regularJson } from "./tgrep-index-seal.js";

// One advisory record per physical cache root. Sharing it can lose a racing
// timing sample, but never grants access to a builder or publishes a snapshot.
const file = ".aicr-tgrep-cost-v1.json";
const windowSize = 8;
const timings = z.array(z.number().finite().positive()).max(windowSize);
const schema = z.strictObject({
  scope: z.string(), updated: z.number().finite(), full: timings, incremental: timings,
  consecutive: z.int().min(-windowSize).max(windowSize), failures: z.int().min(0).max(2),
});
type Costs = z.infer<typeof schema>;

export async function readBuildCosts(root: string, scope: string, now: number, retentionMs: number): Promise<Costs> {
  const result = schema.safeParse(await regularJson(join(root, file), 2048).catch(() => undefined));
  if (result.success && result.data.scope === scope && result.data.updated <= now &&
      now - result.data.updated < retentionMs) return result.data;
  return { scope, updated: now, full: [], incremental: [], consecutive: 0, failures: 0 };
}

export type BuildChoice = "incremental" | "control_full" | "adaptive_full";
export function chooseBuild({ full, incremental, consecutive, failures }: Costs): BuildChoice {
  // Never lock into one strategy. Negative streaks are full builds.
  if (consecutive <= -7) return "incremental";
  if (failures >= 2) return "adaptive_full";
  if (incremental.length < 2) return "incremental";
  if (full.length < 2) return "control_full";
  // Require a loss against both initial controls. Once there are more
  // samples, a single slow full build must not force a new learning cycle.
  const upperMedian = full.toSorted((a, b) => a - b)[Math.floor(full.length / 2)]!;
  if (Math.min(...incremental) > upperMedian * 1.05) return "adaptive_full";
  if (Math.min(full.length, incremental.length) < windowSize)
    return full.length < incremental.length ? "control_full" : "incremental";
  const median = (samples: number[]) => samples.toSorted((a, b) => a - b)[windowSize / 2 - 1]!;
  // At eight samples, the nearest-rank p95 is the maximum.
  if (median(incremental) > median(full) * 0.9 || Math.max(...incremental) > Math.max(...full)) return "adaptive_full";
  return consecutive >= 7 ? "control_full" : "incremental";
}

export async function recordBuildCost(root: string, history: Costs, outcome: string, duration: number, now: number) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  if (outcome === "published") {
    history.incremental = [...history.incremental, duration].slice(-windowSize);
    history.consecutive = Math.max(0, history.consecutive) + 1;
    history.failures = 0;
  } else if (outcome === "control_full" || outcome === "adaptive_full") {
    history.full = [...history.full, duration].slice(-windowSize);
    history.consecutive = Math.min(0, history.consecutive) - 1;
  } else if (outcome === "fallback_ready" || outcome === "fallback_failed") {
    history.failures = Math.min(2, history.failures + 1);
    history.consecutive = 0;
  } else if (outcome === "seeded" && history.consecutive < 0) {
    history.consecutive = 0;
    history.failures = 0;
  } else return;
  history.updated = now;
  await publishJson(join(root, file), history);
}
