import { contentHashOf } from "@aicr/core";
import { z } from "zod";
import { validateFeedbackAnalysis } from "./feedback-analysis.js";
import { parseUniqueJson } from "./unique-json.js";

const text = z.string().min(1).max(4096);
const intent = z.enum(["confirmed", "false_positive", "harmful_suggestion", "fixed", "missed", "question", "unknown"]);
const corpus = z.array(z.union([
  z.strictObject({ text, items: z.array(z.tuple([intent, text, text])).min(1).max(6) }),
  z.strictObject({ text, skip: z.literal(true) }),
])).min(1).max(2048);
const row = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  binding: z.enum(["correct", "wrong", "unbound"]),
  decision: z.array(intent).max(6),
  reviewSeconds: z.int().min(0).max(86400).nullable(),
  requests: z.int().min(0).max(1).nullable(),
  costMicros: z.int().min(0).max(1_000_000_000).nullable(),
  status: z.enum(["skipped", "manual", "completed", "failed", "timeout"]),
  response: z.string().max(16384).nullable(),
});
const arm = z.strictObject({ identity: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/u),
  rows: z.array(row).max(2048) });
const capture = z.strictObject({
  blinded: z.boolean(), budgetMicrosPer100: z.int().nonnegative(),
  rules: arm, light: arm, strong: arm,
});
function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid paired feedback evidence.");
}

function examples(input: string) {
  const seen = new Set<string>();
  const samples = corpus.parse(parseUniqueJson(input)).map(sample => {
    check(!seen.has(sample.text));
    seen.add(sample.text);
    const fingerprint = contentHashOf(["feedback-v1", sample]);
    if ("skip" in sample) return { fingerprint, text: sample.text, gold: [] };
    const items = sample.items.map(([label, reasonCode, quote]) => {
      const index = sample.text.indexOf(quote);
      check(index >= 0 && index === sample.text.lastIndexOf(quote));
      const start = Buffer.byteLength(sample.text.slice(0, index));
      return { label, reasonCode, targetRef: "t1", start, end: start + Buffer.byteLength(quote) };
    });
    return { fingerprint, text: sample.text, gold: validateFeedbackAnalysis(sample.text, JSON.stringify({ items })) };
  });
  check(samples.some(item => item.gold.length));
  return samples;
}

function total(values: (number | null)[]) {
  return values.includes(null) ? null : values.reduce<number>((a, b) => a + b!, 0);
}

function evaluate(group: z.infer<typeof arm>, samples: ReturnType<typeof examples>, rules: boolean) {
  const rows = new Map(group.rows.map(item => [item.fingerprint, item]));
  check(rows.size === samples.length && rows.size === group.rows.length);
  const correct = new Set<string>();
  const seconds = [];
  let evidence = 0, invalid = 0, abstained = 0, interrupted = 0, wrong = 0, unbound = 0;
  const counts = new Map(intent.options.map(label => [label, { gold: 0, predicted: 0, hit: 0 }]));
  for (const { fingerprint, text, gold } of samples) {
    const item = rows.get(fingerprint);
    check(item && new Set(item.decision).size === item.decision.length);
    check((item.status === "completed") === (item.response !== null));
    if (rules || !gold.length) check(item.requests === 0 && item.costMicros === 0);
    if (!gold.length) {
      check(item.status === "skipped" && item.binding === "unbound" && !item.decision.length);
      continue;
    }
    seconds.push(item.reviewSeconds);
    if (rules) check(item.status === "manual");
    else {
      check(item.status !== "manual" && item.status !== "skipped");
      if (item.status === "completed") check(item.requests === 1);
      else interrupted++;
    }
    check(!item.decision.includes("unknown") || item.decision.length === 1);
    check(!item.decision.includes("confirmed") || !item.decision.includes("false_positive"));
    if (item.binding === "wrong") wrong++;
    if (item.binding === "unbound") unbound++;
    if (item.binding === "correct" && item.decision.length === gold.length &&
        gold.every(ref => item.decision.includes(ref.label))) correct.add(fingerprint);
    const predicted = new Map<string, { start: number; end: number }>();
    if (item.response !== null) {
      try {
        for (const value of validateFeedbackAnalysis(text, item.response)) {
          predicted.set(value.label, value);
          counts.get(value.label)!.predicted++;
        }
      } catch { invalid++; }
    }
    if (!predicted.size || predicted.has("unknown")) abstained++;
    for (const ref of gold) {
      const label = counts.get(ref.label)!;
      label.gold++;
      const guess = predicted.get(ref.label);
      if (guess) {
        label.hit++;
        if (guess.start === ref.start && guess.end === ref.end) evidence++;
      }
    }
  }
  const eligible = samples.filter(item => item.gold.length).length;
  const cost = total(group.rows.map(item => item.costMicros));
  return { correct, exact: correct.size, wrong, unbound, bindingPrecision: eligible === unbound ? null : 1 - wrong / (eligible - unbound),
    invalid, interrupted, abstained, evidence, reviewSeconds: total(seconds),
    requests: total(group.rows.map(item => item.requests)), costMicrosPer100: cost === null ? null : 100 * cost / eligible,
    labels: Object.fromEntries([...counts].map(([key, n]) => [key, { ...n,
      precision: n.predicted ? n.hit / n.predicted : null, recall: n.gold ? n.hit / n.gold : null }])) };
}

/** Keep messages, excerpts, identities and responses out of the CLI report and validation errors. */
export function feedbackPilot(holdout: string, results?: string) {
  try {
    const samples = examples(holdout);
    if (results === undefined) return samples.map(({ fingerprint, gold }) => ({ fingerprint, skip: !gold.length }));
    const input = capture.parse(parseUniqueJson(results));
    check(new Set([input.rules.identity, input.light.identity, input.strong.identity]).size === 3);
    const eligible = samples.filter(sample => sample.gold.length).length;
    const { correct: baseline, ...rules } = evaluate(input.rules, samples, true);
    function compare(group: typeof input.light) {
      const { correct, ...arm } = evaluate(group, samples, false);
      const lost = [...baseline].filter(key => !correct.has(key)).length;
      const gained = [...correct].filter(key => !baseline.has(key)).length;
      const savedMinutesPer100 = rules.reviewSeconds === null || arm.reviewSeconds === null ? null :
        (rules.reviewSeconds - arm.reviewSeconds) * 100 / (60 * eligible);
      const blockers: string[] = [];
      if (!input.blinded) blockers.push("blind_review");
      if (arm.wrong || arm.unbound > rules.unbound || lost) blockers.push("binding_or_decision");
      if (arm.invalid || arm.interrupted || arm.requests === null) blockers.push("incomplete");
      if (arm.costMicrosPer100 === null || arm.costMicrosPer100 > input.budgetMicrosPer100) blockers.push("budget");
      if (savedMinutesPer100 === null || savedMinutesPer100 <= 0) blockers.push("review_time");
      return { ...arm, gained, lost, savedMinutesPer100, blockers };
    }
    return { samples: samples.length, eligible, rules, light: compare(input.light), strong: compare(input.strong),
      automaticRelease: false };
  } catch {
    throw new TypeError("Invalid feedback pilot. Check paired fingerprints, eligibility, model receipts and blind decisions.");
  }
}
