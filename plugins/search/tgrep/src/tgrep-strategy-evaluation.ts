import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

const hex64 = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
const nonNegative = z.number().finite().nonnegative();
const pairSchema = z.strictObject({
  fullFirstMs: nonNegative,
  fullUpdateMs: nonNegative,
  incrementalFirstMs: nonNegative,
  incrementalUpdateMs: nonNegative,
  queryEqual: z.boolean(),
  indexBytes: z.int().nonnegative(),
});
const caseSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  repositoryHash: hex64,
  revisionA: revision,
  revisionB: revision,
  entries: z.int().positive(),
  blobBytes: z.int().nonnegative(),
  fallbacks: z.int().nonnegative(),
  pairs: z.array(pairSchema).min(1).max(64),
});
const contextSchema = z.strictObject({ build: hex64, tool: z.string().min(1).max(96), environment: hex64, strategy: hex64 });
const reportSchema = z.discriminatedUnion("schemaVersion", [
  z.strictObject({ schemaVersion: z.literal(1), case: caseSchema }),
  z.strictObject({ schemaVersion: z.literal(2), context: contextSchema, case: caseSchema }),
]);
type StrategyContext = z.infer<typeof contextSchema>;
export function strategyReportDigest(context: StrategyContext, item: TgrepStrategyCase) {
  return createHash("sha256").update(JSON.stringify([contextSchema.parse(context), caseSchema.parse(item)])).digest("hex");
}

export type TgrepStrategyPair = z.infer<typeof pairSchema>;
export type TgrepStrategyCase = z.infer<typeof caseSchema>;
export type TgrepStrategyDecision = "candidate_enable" | "keep_disabled" | "inconclusive";
export interface TgrepStrategyEvaluation {
  readonly decision: TgrepStrategyDecision;
  readonly digests?: readonly string[];
  readonly reasons: readonly string[];
  readonly cases: readonly TgrepStrategyCase[];
}

function percentile(values: readonly number[], fraction: number): number {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)]!;
}

export function evaluateTgrepStrategy(cases: readonly TgrepStrategyCase[], minimumPairs = 8): TgrepStrategyEvaluation {
  const reasons = new Set<string>();
  if (!cases.length) reasons.add("no_cases");
  if (cases.some(item => item.pairs.length < minimumPairs)) reasons.add("insufficient_samples");
  if (cases.some(item => item.pairs.some(pair => !pair.queryEqual))) reasons.add("query_mismatch");
  if (cases.some(item => item.fallbacks > 0)) reasons.add("fallback_observed");
  if (cases.some(item => {
    const incremental = percentile(item.pairs.map(pair => pair.incrementalUpdateMs), 0.5);
    return incremental > percentile(item.pairs.map(pair => pair.fullUpdateMs), 0.5) * 1.05;
  })) reasons.add("incremental_update_regression");
  if (cases.some(item => {
    const incremental = percentile(item.pairs.map(pair => pair.incrementalUpdateMs), 0.95);
    return incremental > percentile(item.pairs.map(pair => pair.fullUpdateMs), 0.95) * 1.05;
  })) reasons.add("tail_regression");
  const candidate = cases.length > 0 && cases.every(item => item.pairs.length >= minimumPairs && item.fallbacks === 0 &&
    percentile(item.pairs.map(pair => pair.incrementalUpdateMs), 0.5) <= percentile(item.pairs.map(pair => pair.fullUpdateMs), 0.5) * 0.9 &&
    percentile(item.pairs.map(pair => pair.incrementalUpdateMs), 0.95) <= percentile(item.pairs.map(pair => pair.fullUpdateMs), 0.95));
  const decision = reasons.has("query_mismatch") || reasons.has("incremental_update_regression") ? "keep_disabled"
    : candidate && !reasons.has("fallback_observed") && !reasons.has("tail_regression") ? "candidate_enable" : "inconclusive";
  if (decision === "inconclusive" && !reasons.size) reasons.add("insufficient_advantage");
  return { decision, reasons: [...reasons], cases };
}

const MAX_REPORTS = 16;
const MAX_REPORT_BYTES = 1_048_576;
const MAX_REPORT_AGE_MS = 30 * 86_400_000;

/** Read only bounded operator-produced A/B reports and recompute the decision locally. */
export async function loadTgrepStrategyEvaluation(root: string, now = Date.now(),
  scope?: StrategyContext & { repositoryHash: string }): Promise<TgrepStrategyEvaluation | undefined> {
  const directory = resolve(root, "evaluations", "tgrep");
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const cases = new Map<string, TgrepStrategyCase>();
  let examined = 0;
  for (const entry of entries.filter(item => item.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name))) {
    if (examined >= MAX_REPORTS) break;
    examined++;
    const path = join(directory, entry.name);
    // A single unusable optional report must not defer diagnosis for every library.
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) continue;
      const result = reportSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (!result.success) continue;
      const generatedAt = Date.parse(result.data.case.generatedAt);
      if (now < generatedAt || now - generatedAt > MAX_REPORT_AGE_MS) continue;
      const item = result.data.case;
      if (scope) {
        if (result.data.schemaVersion !== 2 || item.repositoryHash !== scope.repositoryHash) continue;
        const context = result.data.context;
        if (context.build !== scope.build || context.tool !== scope.tool ||
            context.environment !== scope.environment || context.strategy !== scope.strategy) continue;
        cases.set(strategyReportDigest(context, item), item);
      } else if (result.data.schemaVersion === 1) {
        // Legacy reports are available only for an explicit offline inspection.
        cases.set(JSON.stringify(item), item);
      }
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  if (!cases.size || new Set([...cases.values()].map(item => item.repositoryHash)).size !== 1) return undefined;
  return { ...evaluateTgrepStrategy([...cases.values()]), ...(scope ? { digests: [...cases.keys()] } : {}) };
}
