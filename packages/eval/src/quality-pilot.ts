import { createHash } from "node:crypto";
import type { EvalExample } from "./index.js";
import { routingHoldoutFingerprint } from "./routing-holdout-calibration.js";

const arms = ["A", "B", "C"] as const;
type Arm = typeof arms[number];

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid quality pilot. Check the manifest, identities, paired results and adjudications.");
}

function record(raw: unknown, keys: string[]) {
  check(raw && typeof raw === "object" && !Array.isArray(raw) &&
    Object.keys(raw).length === keys.length && keys.every(key => Object.hasOwn(raw, key)));
  return raw as Record<string, unknown>;
}

function label(value: unknown) {
  check(typeof value === "string" && /^[a-z0-9][a-z0-9:._/-]{0,127}$/iu.test(value));
  return value;
}
function count(value: unknown, minimum = 0, maximum = 1_000_000_000_000) {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum);
  return value;
}
function optional(value: unknown) {
  return value === null ? null : count(value);
}
function unique(values: readonly string[]) {
  check(new Set(values).size === values.length);
}
function total(values: (number | null)[]) {
  if (values.some(value => value === null)) return null;
  const sum = values.reduce<number>((sum, value) => sum + value!, 0);
  check(Number.isSafeInteger(sum));
  return sum;
}

export interface QualitySource {
  readonly project: string;
  readonly base: string;
  readonly head: string;
  readonly digest: string;
}

export function qualityFingerprint(example: EvalExample, source?: QualitySource) {
  return createHash("sha256").update(JSON.stringify([routingHoldoutFingerprint(example), example.expectedSkip,
    example.expectedProblems?.map(p => [p.file, p.line, p.lineEnd, p.severity, p.category, p.messagePattern?.toString()]),
    ...(source ? [source.digest] : [])])).digest("hex");
}

/** Independent of fixture names, order of the file list and later changes to the gold labels. */
export function qualityPatchId(example: EvalExample) {
  return createHash("sha256").update(example.diff.replace(/\r\n?/gu, "\n").trimEnd()).digest("hex");
}

function checkHoldout(value: unknown, cases: { id: string; project: string; family: string; patch: string; high: string[] }[],
  sources?: ReadonlyMap<string, QualitySource>) {
  if (sources) check(value !== undefined && sources.size === cases.length);
  if (value === undefined) return { registered: false, doubleReviewed: 0 };
  const input = record(value, ["calibration", "samples"]);
  check(Array.isArray(input.samples) && input.samples.length === cases.length &&
    Array.isArray(input.calibration) && input.calibration.length <= 8192);
  const byId = new Map(cases.map(row => [row.id, row]));
  const projects = new Set(cases.map(row => row.project.toLowerCase()));
  const families = new Set(cases.map(row => row.family.toLowerCase()));
  const patches = new Set(cases.map(row => row.patch));
  for (const entry of input.calibration) {
    const row = record(entry, ["project", "family", "patch"]);
    check(!projects.has(label(row.project).toLowerCase()) && !families.has(label(row.family).toLowerCase()) &&
      /^[a-f0-9]{64}$/u.test(label(row.patch)) && !patches.has(label(row.patch)));
  }
  let doubleReviewed = 0;
  const revisions = new Set<string>();
  for (const sample of input.samples) {
    const row = record(sample, ["exampleId", "project", "family", "patch", "base", "head", "reviewers"]);
    const item = byId.get(label(row.exampleId));
    check(item && row.project === item.project && row.family === item.family && row.patch === item.patch);
    const base = label(row.base), head = label(row.head);
    if (sources) {
      const source = sources.get(item.id);
      check(source && source.base === base && source.head === head && source.project === item.project &&
        /^[a-f0-9]{64}$/u.test(source.digest));
    }
    check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base) && /^[a-f0-9]+$/u.test(head) &&
      head.length === base.length && base !== head && !revisions.has(head));
    revisions.add(head);
    check(Array.isArray(row.reviewers) && row.reviewers.length >= 1 && row.reviewers.length <= 16);
    unique(row.reviewers.map(key => label(key).toLowerCase()));
    if (item.high.length && row.reviewers.length >= 2) doubleReviewed++;
    byId.delete(item.id);
  }
  return { registered: true, doubleReviewed };
}

// Only independently adjudicated mechanism IDs count. Never infer a miss, duplicate or false positive from prose.
function score(raw: unknown, fingerprint: string, manifest: Record<string, unknown>, mechanisms: string[]) {
  const arm = record(raw, ["fingerprint", "model", "tools", "strategy", "status", "costMicros", "durationMs",
    "requests", "reviewSeconds", "findings"]);
  check(arm.fingerprint === fingerprint && arm.model === manifest.model && arm.tools === manifest.tools);
  const status = label(arm.status);
  check(["completed", "failed", "timeout", "skipped"].includes(status) && Array.isArray(arm.findings) &&
    arm.findings.length <= 256 && (status === "completed" || !arm.findings.length));
  const hits = new Set<string>();
  const findings = new Map<string, { verdict: string; mechanism: string | null; fix: string }>();
  let duplicate = 0, falsePositive = 0, harmful = 0, unknown = 0;
  const ids = arm.findings.map(value => {
    const row = record(value, ["id", "mechanism", "verdict", "fix"]);
    const verdict = label(row.verdict);
    const fix = label(row.fix);
    check(["none", "supported", "harmful", "unknown"].includes(fix));
    if (fix === "harmful") harmful++;
    if (fix === "unknown") unknown++;
    if (verdict === "confirmed") {
      const key = label(row.mechanism);
      check(mechanisms.includes(key));
      if (hits.has(key)) duplicate++;
      hits.add(key);
    } else {
      check(["false_positive", "by_design", "accepted_risk", "unknown"].includes(verdict) && row.mechanism === null);
      if (verdict === "false_positive") falsePositive++;
      if (verdict === "unknown") unknown++;
    }
    const id = label(row.id);
    findings.set(id, { verdict, mechanism: row.mechanism as string | null, fix });
    return id;
  });
  unique(ids);
  return { status, strategy: label(arm.strategy), findings, hits, duplicate, falsePositive, harmful, unknown,
    cost: optional(arm.costMicros), duration: optional(arm.durationMs), requests: optional(arm.requests),
    review: optional(arm.reviewSeconds) };
}

type Scored = ReturnType<typeof score>;

// Trace the filter's decisions against the original candidate snapshot. Do not infer
// suppression from a missing diagnosis in an independently regenerated review.
function auditCandidates(cases: { A: Scored; B: Scored; candidateAudit: unknown; high: string[] }[]) {
  let candidates = 0, traced = 0, suppressed = 0, wrong = 0, highRisk = 0, unsupported = 0;
  let duplicates = 0, falsePositives = 0, harmfulFixesRemoved = 0;
  const supplied = cases.some(row => row.candidateAudit !== undefined);
  for (const { A, B, candidateAudit, high } of cases) {
    candidates += A.findings.size;
    if (candidateAudit === undefined) continue;
    check(A.status === "completed" && B.status === "completed" && Array.isArray(candidateAudit) &&
      candidateAudit.length === A.findings.size);
    const decisions = new Map<string, { verdict: string; retained: string | null }>();
    for (const value of candidateAudit) {
      const entry = record(value, ["id", "verdict", "retained"]);
      const id = label(entry.id);
      const verdict = label(entry.verdict);
      check(A.findings.has(id) && !decisions.has(id) &&
        ["confirmed", "refuted", "pre_existing", "duplicate", "insufficient", "unknown"].includes(verdict));
      const retained = entry.retained === null ? null : label(entry.retained);
      check((verdict === "duplicate") === (retained !== null));
      decisions.set(id, { verdict, retained });
    }
    for (const [id, output] of B.findings) {
      const before = A.findings.get(id);
      check(before && output.mechanism === before.mechanism && output.verdict === before.verdict);
      if (before.fix === "harmful" && output.fix === "none") harmfulFixesRemoved++;
    }
    for (const [id, { verdict, retained }] of decisions) {
      traced++;
      const original = A.findings.get(id)!;
      if (retained !== null) {
        const target = B.findings.get(retained);
        check(target && id !== retained && decisions.get(retained)?.verdict !== "duplicate" &&
          target.mechanism === original.mechanism && target.verdict === original.verdict);
      }
      if (B.findings.has(id)) continue;
      suppressed++;
      if (verdict === "duplicate") duplicates++;
      else if (verdict !== "refuted" && verdict !== "pre_existing") unsupported++;
      if (original.verdict === "false_positive") falsePositives++;
      if (original.mechanism && !B.hits.has(original.mechanism)) {
        wrong++;
        if (high.includes(original.mechanism)) highRisk++;
      }
    }
  }
  return { supplied, candidates, traced, suppressed, wrong, highRisk, unsupported, duplicates, falsePositives,
    harmfulFixesRemoved, wrongRate: suppressed ? wrong / suppressed : null };
}

/** Fixed-output A/B/C comparison. This report is deliberately unable to change release settings. */
export function compareQualityPilot(fixtures: readonly EvalExample[], raw: unknown, sources?: ReadonlyMap<string, QualitySource>) {
  const manifest = record(raw, ["version", "model", "tools", "budgetMicros", "maxP95Ms", "minimumChanges",
    "minimumHighRisk", "toleranceBps", "safety", "recovery", "results",
    ...(raw && typeof raw === "object" && Object.hasOwn(raw, "holdout") ? ["holdout"] : [])]);
  const version = label(manifest.version);
  const model = label(manifest.model), tools = label(manifest.tools);
  const budget = count(manifest.budgetMicros), maxP95 = count(manifest.maxP95Ms, 1);
  const minimum = count(manifest.minimumChanges, 1), highFloor = count(manifest.minimumHighRisk, 1);
  const tolerance = count(manifest.toleranceBps, 0, 10000) / 10000;
  for (const status of [manifest.safety, manifest.recovery]) check(["passed", "failed", "unknown"].includes(label(status)));
  check(Array.isArray(manifest.results) && fixtures.length > 0 && fixtures.length <= 2048 && manifest.results.length === fixtures.length);
  const byId = new Map(fixtures.map(item => [item.id, item]));
  unique(fixtures.map(item => item.id));
  const cases = manifest.results.map(value => {
    const row = record(value, ["exampleId", "family", "project", "mechanisms", ...arms,
      ...(value && typeof value === "object" && Object.hasOwn(value, "candidateAudit") ? ["candidateAudit"] : [])]);
    const id = label(row.exampleId);
    const example = byId.get(id);
    check(example && Array.isArray(row.mechanisms) && row.mechanisms.length === (example.expectedProblems?.length ?? 0));
    const mechanisms = row.mechanisms.map(label);
    unique(mechanisms);
    const high = mechanisms.filter((_, i) => ["critical", "high"].includes(example.expectedProblems![i]!.severity));
    const fingerprint = qualityFingerprint(example, sources?.get(id));
    const read = (arm: Arm) => score(row[arm], fingerprint, manifest, mechanisms);
    return { id, family: label(row.family), project: label(row.project), high, mechanisms, patch: qualityPatchId(example),
      expectedSkip: example.expectedSkip, candidateAudit: row.candidateAudit,
      A: read("A"), B: read("B"), C: read("C") };
  }).sort((a, b) => a.id < b.id ? -1 : 1);
  unique(cases.map(row => row.id));
  unique(cases.map(row => row.family.toLowerCase()));
  unique(cases.map(row => row.patch));
  const holdout = checkHoldout(manifest.holdout, cases, sources);
  const highRiskChanges = cases.filter(row => row.high.length > 0).length;
  const sum = (value: (item: typeof cases[number]) => number) => cases.reduce((acc, row) => acc + value(row), 0);
  const gold = sum(row => row.mechanisms.length);
  const highRisk = sum(row => row.high.length);
  const projects = new Set(cases.map(row => row.project.toLowerCase())).size;
  function summarize(key: Arm) {
    const rows = cases.map(row => row[key]);
    const strategy = rows[0]!.strategy;
    check(rows.every(row => row.strategy === strategy));
    const times = rows.flatMap(row => row.duration === null ? [] : [row.duration]).sort((a, b) => a - b);
    const p95Ms = times.length === rows.length ? times[Math.ceil(times.length * 0.95) - 1]! : null;
    const hits = sum(row => row[key].hits.size);
    const highHits = sum(row => row.high.filter(id => row[key].hits.has(id)).length);
    return { strategy, hits, highHits, recall: gold ? hits / gold : null, highRecall: highRisk ? highHits / highRisk : null,
      falsePositive: sum(row => row[key].falsePositive), harmful: sum(row => row[key].harmful),
      duplicates: sum(row => row[key].duplicate), unknown: sum(row => row[key].unknown),
      interrupted: rows.filter(row => ["timeout", "failed"].includes(row.status)).length,
      skipMismatch: cases.filter(row => (row.expectedSkip ?? false) !== (row[key].status === "skipped")).length,
      costMicros: total(rows.map(row => row.cost)), requests: total(rows.map(row => row.requests)), p95Ms,
      reviewSeconds: total(rows.map(row => row.review)) };
  }
  const results = { A: summarize("A"), B: summarize("B"), C: summarize("C") };
  const audit = auditCandidates(cases);
  unique(arms.map(key => results[key].strategy));
  function compare(left: Arm, right: Arm) {
    const a = results[left], b = results[right];
    const changes = cases.flatMap(row => row.mechanisms.flatMap(mechanism => {
      const before = row[left].hits.has(mechanism), after = row[right].hits.has(mechanism);
      return before === after ? [] : [{ example: row.id, mechanism, high: row.high.includes(mechanism), change: after ? "gain" : "loss" }];
    }));
    // Hoeffding bound on independent paired changes, weighted by the number of defects per change.
    // A single large change cannot produce an artificially narrow interval.
    const delta = gold ? (b.hits - a.hits) / gold : null;
    const margin = gold ? Math.sqrt(2 * Math.log(40) * sum(row => row.mechanisms.length ** 2)) / gold : 0;
    const interval95 = delta === null ? null : { lower: Math.max(-1, delta - margin), upper: Math.min(1, delta + margin) };
    const blockers: string[] = [];
    if (manifest.safety !== "passed" || manifest.recovery !== "passed") blockers.push("safety_or_recovery");
    if (!holdout.registered || holdout.doubleReviewed !== highRiskChanges) blockers.push("holdout");
    if (holdout.registered && !sources) blockers.push("source_unverified");
    if (holdout.registered || audit.supplied) {
      if (!audit.supplied || audit.traced !== audit.candidates) blockers.push("candidate_evidence");
      if (audit.unsupported) blockers.push("unsupported_suppression");
      if (audit.wrong) blockers.push("wrong_suppression");
    }
    if (cases.length < minimum || highRisk < highFloor || projects < 2) blockers.push("sample");
    if (!interval95 || interval95.lower < -tolerance) blockers.push("uncertainty");
    if (b.hits < results.A.hits || b.hits < a.hits) blockers.push("recall");
    if (cases.some(row => row.high.some(id => (row.A.hits.has(id) || row[left].hits.has(id)) && !row[right].hits.has(id)))) {
      blockers.push("high_risk_loss");
    }
    if (right === "B" ? b.falsePositive >= a.falsePositive && b.harmful >= a.harmful : b.hits <= a.hits) blockers.push("no_benefit");
    if (b.falsePositive > a.falsePositive || b.harmful > a.harmful) blockers.push("regression");
    for (const key of new Set<Arm>(["A", left, right])) {
      const r = results[key];
      if (r.costMicros === null || r.requests === null || r.costMicros > budget) blockers.push(key + "_budget");
      if (r.p95Ms === null || r.p95Ms > maxP95) blockers.push(key + "_latency");
      if (r.reviewSeconds === null || r.unknown || r.interrupted || r.skipMismatch) blockers.push(key + "_incomplete");
    }
    const byStatus = new Map(cases.map(row => [row.id, row[right].status]));
    const lost = changes.filter(change => change.change === "loss");
    const interrupted = lost.filter(change => byStatus.get(change.example) !== "completed").length;
    return { delta, interval95, changes, blockers, losses: { baselineHits: a.hits, total: lost.length,
      highRisk: lost.filter(change => change.high).length, interrupted, completed: lost.length - interrupted,
      rate: a.hits ? lost.length / a.hits : null } };
  }
  return { version, model, tools, samples: cases.length, projects, gold, highRisk, highRiskChanges, holdout,
    verifiedSources: sources?.size ?? 0, results, filtering: { ...compare("A", "B"), audit },
    specialists: compare("B", "C"), automaticRelease: false };
}
