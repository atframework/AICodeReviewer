import type {
  HookTrialBatch, HookTrialCounts, HookTrialDetail, HookTrialGap, HookTrialOperation, HookTrialReport,
} from "@aicr/plugin-sdk/browser";

type Change = "disabledImages" | "disabledDiagrams" | "changedFormats" | "changedMessages" | "changedBodyBytes" | "changedImageBytes";
export interface TrialFact extends Pick<HookTrialDetail, "operation" | "channel" | "part" | "formal" | "candidate" | "decision" | "gap"> {
  readonly id: string;
  readonly parent?: string;
  readonly target: string;
  readonly changes: readonly Change[];
  readonly startedAt?: number;
  readonly fence?: number;
}

// Replicas enqueue independently. Use the official attempt's start time
// and, for a tie, the original lease fence. Never prefer a successful retry.
export function earlier(a: TrialFact, b: TrialFact) {
  if (a.startedAt !== undefined && b.startedAt !== undefined && a.startedAt !== b.startedAt) {
    return a.startedAt < b.startedAt;
  }
  return a.fence !== undefined && b.fence !== undefined && a.fence < b.fence;
}

export interface TrialRun {
  readonly candidateDigest: string;
  readonly facts: TrialFact[];
  readonly finishedTargets: string[];
  targetCount?: number;
  done: boolean;
}

export function factFor(id: string, target: string, detail: HookTrialDetail, parent?: string): TrialFact {
  const { operation, channel, formal, candidate, gap, decision, formalLimits: before, candidateLimits: after } = detail;
  const changes: Change[] = [];
  if (before && after) {
    if ((before.formats?.includes("png") && !after.formats?.includes("png")) ||
        (before.maxImageBytes && after.maxImageBytes === 0)) changes.push("disabledImages");
    if (before.formats?.length && !after.formats?.length) changes.push("disabledDiagrams");
    if (before.formats?.join() !== after.formats?.join()) changes.push("changedFormats");
    if (before.maxMessages !== after.maxMessages) changes.push("changedMessages");
    if (before.maxBodyBytes !== after.maxBodyBytes) changes.push("changedBodyBytes");
    if (before.maxImageBytes !== after.maxImageBytes) changes.push("changedImageBytes");
  }
  return { id, target, operation, channel, formal, candidate, decision, changes, ...(detail.part && { part: detail.part }),
    ...(parent && { parent }), ...(gap && { gap }) };
}

const order: HookTrialOperation[] = ["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"];

/** Workers can finish out of order. Resolve earlier divergences at read/settlement,
 * without inventing hypothetical operations beyond an actual rejection. */
export function comparable(facts: readonly TrialFact[]): TrialFact[] {
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const blocked = new Set<string>();
  const blockedTargets = new Set<string>();
  let blockedReport = false;
  const rank = (fact: TrialFact) => order.indexOf(fact.operation) +
    (!fact.operation.startsWith("delivery.") || fact.part === "upload" ? 0 : fact.part === "image" ? 6 : 3);
  return [...facts].sort((a, b) => rank(a) - rank(b)).map((fact) => {
    const delivery = fact.operation.startsWith("delivery.");
    const unreachable = blockedReport || (fact.parent && byId.has(fact.parent)
      ? blocked.has(fact.parent) : blockedTargets.has(fact.target));
    if (unreachable || fact.gap || fact.decision === "added_denial" || fact.decision === "limits_changed") {
      blocked.add(fact.id);
      if (delivery) blockedTargets.add(fact.target);
      else blockedReport = true;
    }
    if (!unreachable) return fact;
    return { ...fact, candidate: null, decision: "incomparable", gap: "unpredictable", changes: [] };
  });
}

function counts() {
  return {
    comparable: 0, incomparable: 0, formalAllowed: 0, formalDenied: 0, candidateAllowed: 0, candidateDenied: 0,
    addedDenials: 0, liftedDenials: 0, affectedOperations: 0, affectedReviews: 0,
    limitChanges: 0, disabledImages: 0, disabledDiagrams: 0, changedFormats: 0,
    changedMessages: 0, changedBodyBytes: 0, changedImageBytes: 0,
    gaps: { unsupported: 0, queue_full: 0, timeout: 0, failed: 0, interrupted: 0, unpredictable: 0 } satisfies Record<HookTrialGap, number>,
  };
}

type Counts = ReturnType<typeof counts>;
function add(count: Counts, fact: TrialFact) {
  if (fact.gap || !fact.formal || !fact.candidate) {
    count.incomparable++;
    count.gaps[fact.gap ?? "failed"]++;
    return;
  }
  count.comparable++;
  if (fact.formal === "allow") count.formalAllowed++;
  else count.formalDenied++;
  if (fact.candidate === "allow") count.candidateAllowed++;
  else count.candidateDenied++;
  if (fact.decision === "same") return;
  count.affectedOperations++;
  if (fact.decision === "added_denial") count.addedDenials++;
  if (fact.decision === "lifted_denial") count.liftedDenials++;
  if (fact.decision === "limits_changed") count.limitChanges++;
  for (const field of fact.changes) count[field]++;
}

function rates(count: Counts): HookTrialCounts {
  return {
    ...count,
    addedDenialRate: count.formalAllowed ? count.addedDenials / count.formalAllowed : null,
    liftedDenialRate: count.formalDenied ? count.liftedDenials / count.formalDenied : null,
  };
}

export function trialReport(batch: HookTrialBatch, runs: readonly TrialRun[]): HookTrialReport {
  const totals = counts();
  const groups = new Map<string, { operation: HookTrialOperation; channel: string | null; count: Counts }>();
  let completed = 0;
  let partial = 0;
  for (const run of runs) {
    const affected = new Set<Counts>();
    const facts = comparable(run.facts);
    for (const fact of facts) {
      const { operation, channel } = fact;
      const key = JSON.stringify([operation, channel]);
      const row = groups.get(key) ?? { operation, channel, count: counts() };
      groups.set(key, row);
      for (const count of [totals, row.count]) {
        const before = count.affectedOperations;
        add(count, fact);
        if (count.affectedOperations > before) affected.add(count);
      }
    }
    for (const count of affected) count.affectedReviews++;
    if (facts.length && run.done && facts.every((fact) => !fact.gap)) completed++;
    else if (facts.some((fact) => !fact.gap)) partial++;
    // No synthetic operation is added when a run stopped before reaching its scope.
    if (batch.endedAt !== undefined && !run.done) totals.gaps.interrupted++;
  }
  return {
    ...batch, schemaVersion: 1, final: batch.endedAt !== undefined,
    completed, partial, uncompared: batch.sampled - completed - partial, totals: rates(totals),
    rows: [...groups.values()].map(({ operation, channel, count }) => ({ operation, channel, ...rates(count) })),
  };
}
