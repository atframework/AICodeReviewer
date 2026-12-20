import { DEFAULT_BLIND_AUDIT_SAMPLE_RATE, contentHashOf, resolveAnalysisSelection, type AppConfig } from "@aicr/core";
import { findingPairKey, publicationKinds, qualitySuggestions, qualityVerdicts,
  type ReviewFeedbackStore, type createFeedbackAnalysisStore } from "@aicr/store";
import type { Context } from "hono";
import { z } from "zod";
import { analysisKey } from "./feedback-analysis.js";
import { feedbackProject } from "./im/feedback.js";
import { priorCandidates, publicationStats, reportRounds, type Publication } from "./quality-publications.js";
import { readFindingComparison, readReviewFeedback, targetScope } from "./review-feedback.js";
import type { VcsWebhookConfig } from "./webhook-common.js";

type Trigger = AppConfig["triggers"][number];
interface Access {
  config: AppConfig;
  webhook: (trigger: Trigger) => VcsWebhookConfig | undefined;
  active: () => Promise<boolean>;
}

const ref = z.string().regex(/^F-[A-F0-9]{16}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const filter = z.strictObject({
  workspace: z.string().min(1).max(256), pull: z.coerce.number().int().positive().safe().optional(),
  days: z.enum(["7", "30", "90"]).default("30"),
  format: z.literal("summary").optional(),
  previous: ref.optional(), current: ref.optional(),
});
const auditQuery = z.strictObject({ view: z.literal("audits"), workspace: filter.shape.workspace });
const count = z.int().min(0).max(2147483647);
const auditBody = z.strictObject({
  id: z.string().min(1).max(512), revision: z.int().min(0).max(2147483646), evidence: digest,
  counts: z.strictObject({ confirmed: count, falsePositive: count, missed: count }).nullable(),
});

function auditWorkspaces(config: AppConfig) {
  return Object.entries(config.workspaces.instances).flatMap(([workspace, instance]) =>
    instance.enabled !== false && resolveAnalysisSelection(config, workspace).reviewRouting.evaluation?.enabled ? [workspace] : []);
}

async function audits(c: Context, store: ReviewFeedbackStore, actor: string, { config, active }: Access) {
  const parsed = auditQuery.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "invalid_filter" }, 400);
  const { workspace } = parsed.data;
  if (!auditWorkspaces(config).includes(workspace)) return c.json({ error: "not_found" }, 404);
  const conflict = () => c.json({ error: "quality_changed" }, 409);
  const window = await store.auditWindow(workspace, Date.now());
  if (c.req.method === "POST") {
    const input = auditBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_decision" }, 400);
    const { id, revision, evidence, counts } = input.data;
    const row = window.rows.find(item => item.id === id);
    if (!row || row.revision !== revision || row.evidence !== evidence || !await active()) return conflict();
    if (counts ? counts.confirmed + counts.falsePositive > row.reported : !row.counts) {
      return c.json({ error: "invalid_decision" }, 400);
    }
    return await store.recordAudit(workspace, row, actor, counts) ? c.json({ revision: revision + 1 }) : conflict();
  }
  const summary = { audited: 0, confirmed: 0, falsePositive: 0, missed: 0, userFalsePositive: 0, replyFindings: 0 };
  for (const { counts, userFalsePositive, replyFindings } of window.rows) {
    summary.userFalsePositive += userFalsePositive;
    summary.replyFindings += replyFindings;
    if (!counts) continue;
    summary.audited++;
    summary.confirmed += counts.confirmed;
    summary.falsePositive += counts.falsePositive;
    summary.missed += counts.missed;
  }
  const evaluation = resolveAnalysisSelection(config, workspace).reviewRouting.evaluation;
  const samples = window.rows.flatMap(row => row.blindAudit ? [row.blindAudit] : []);
  const blindAudit = {
    enabled: !!evaluation?.enabled && !!evaluation.blind_audit_enabled && (evaluation.blind_audit_daily_budget_usd ?? 0) > 0,
    sampleRate: evaluation?.blind_audit_sample_rate ?? DEFAULT_BLIND_AUDIT_SAMPLE_RATE,
    dailyBudgetUsd: evaluation?.blind_audit_daily_budget_usd ?? 0,
    sampled: samples.length,
    reviewed: samples.filter(item => item.state === "reviewed").length,
    pending: samples.filter(item => item.state === "pending").length,
    unknown: samples.filter(item => item.state === "unknown").length,
    additional: samples.reduce((sum, item) => sum + ("additional" in item ? item.additional : 0), 0),
    knownCostMicros: samples.reduce((sum, item) => sum + (item.costMicros ?? 0), 0),
    unknownCosts: samples.filter(item => item.costMicros === null).length,
  };
  const { confirmed, falsePositive, missed } = summary;
  return await active() ? c.json({ ...window, blindAudit, summary: { ...summary,
    userFalsePositiveRate: summary.replyFindings ? summary.userFalsePositive / summary.replyFindings : null,
    precision: confirmed + falsePositive ? confirmed / (confirmed + falsePositive) : null,
    missRate: confirmed + missed ? missed / (confirmed + missed) : null,
    recall: confirmed + missed ? confirmed / (confirmed + missed) : null,
    falsePositiveShare: confirmed + falsePositive ? falsePositive / (confirmed + falsePositive) : null },
  }) : conflict();
}

const relation = z.strictObject({
  workspace: filter.shape.workspace, pull: z.int().positive(), previous: ref, current: ref,
  revision: z.int().min(0).max(2147483646), operationId: z.uuid(), relation: z.enum(["same", "different", "unknown"]),
});
const publication = z.strictObject({
  workspace: filter.shape.workspace, pull: z.int().positive(), version: digest, reference: ref,
  revision: z.int().min(0).max(2147483646), operationId: z.uuid(), kind: z.enum(publicationKinds),
  previous: ref.optional(), pairRevision: z.int().positive().max(2147483647).optional(),
}).refine(value => ["duplicate", "recurrence", "retained"].includes(value.kind)
  ? !!value.previous && !!value.pairRevision : value.previous === undefined && value.pairRevision === undefined);
const decision = z.strictObject({
  workspace: filter.shape.workspace, pull: z.int().positive(), version: digest, reference: ref,
  revision: z.int().min(0).max(2147483646), evidence: digest, operationId: z.uuid(),
  verdict: z.enum(qualityVerdicts), suggestion: z.enum(qualitySuggestions),
}).refine(value => value.verdict !== "withdraw" || value.suggestion === "unverified");

type ReviewRows = Awaited<ReturnType<typeof readReviewFeedback>>;
const signals = z.object({ state: z.literal("suggested"), items: z.array(z.object({
  label: z.enum(["confirmed", "false_positive", "fixed", "missed", "harmful_suggestion", "question", "unknown"]),
})) });
const shadowResult = z.object({
  state: z.enum(["partial", "completed", "unknown"]).optional(),
  verdict: z.enum(["confirmed", "refuted", "pre_existing", "insufficient", "unknown"]).optional(),
  checks: z.array(z.object({ verdict: z.string().optional() })).optional(),
  ci: z.discriminatedUnion("state", [
    z.object({ state: z.literal("unavailable") }),
    z.object({ state: z.literal("bound"), checks: z.array(z.object({
      outcome: z.enum(["passed", "failed", "skipped", "pending"]),
    })).min(1).max(3) }),
  ]).optional(),
});

function summarizeShadow(job: { state: string | null; cost: string | number | null; result: string | null }) {
  if (!job.state) return;
  const result = shadowResult.safeParse(job.result ? JSON.parse(job.result) : {});
  const assessment = result.success ? result.data : undefined;
  const ci = job.state === "settled" ? assessment?.ci : undefined;
  const status = !ci ? undefined : ci.state === "unavailable" ? "unavailable" :
    ci.checks.some(check => check.outcome === "failed") ? "failed" :
    ci.checks.some(check => check.outcome !== "passed") ? "incomplete" : "passed";
  return {
    ci: status,
    state: job.state === "settled" ? assessment?.verdict ?? assessment?.state ?? "unknown" : "pending",
    confirmed: assessment?.checks?.filter(check => check.verdict === "confirmed").length ?? 0,
    costMicros: job.cost === null ? null : Number(job.cost),
  } as const;
}

function summarize(rows: { verdict: string | null; suggestion: string | null; userFalsePositive: boolean; disputed: boolean; messages: number; stale: boolean;
  publication: Publication }[]) {
  // Count reports from current authorized users once per finding, independently of adjudication.
  const userFalsePositive = rows.filter(row => row.userFalsePositive).length;
  const decided = rows.filter(row => row.verdict && row.verdict !== "unknown");
  const confirmed = decided.filter(row => row.verdict === "confirmed").length;
  const falsePositive = decided.filter(row => row.verdict === "false_positive").length;
  const harmful = rows.filter(row => row.suggestion === "harmful").length;
  const suggestions = rows.filter(row => row.suggestion === "harmful" || row.suggestion === "supported").length;
  return {
    findings: rows.length, decided: decided.length, confirmed, falsePositive, harmful, suggestions,
    userFalsePositive, userFalsePositiveRate: rows.length ? userFalsePositive / rows.length : null,
    publications: publicationStats(rows),
    stale: rows.filter(row => row.stale).length, pending: rows.length - decided.length,
    byDesign: decided.filter(row => row.verdict === "by_design").length,
    acceptedRisk: decided.filter(row => row.verdict === "accepted_risk").length,
    withFeedback: rows.filter(row => row.messages > 0).length, disputed: rows.filter(row => row.disputed).length,
    coverage: rows.length ? decided.length / rows.length : null,
    falsePositiveRate: decided.length ? falsePositive / decided.length : null,
    confirmedRate: decided.length ? confirmed / decided.length : null,
    harmfulRate: suggestions ? harmful / suggestions : null,
  };
}

export function createQualityReader(store: ReviewFeedbackStore, access: () => Promise<Access>,
  operator: string, analysis?: ReturnType<typeof createFeedbackAnalysisStore>) {
  const actor = contentHashOf([store.namespace, "admin", operator]);
  return async (c: Context) => {
    c.header("Cache-Control", "no-store");
    if (c.req.query("view") !== undefined) return audits(c, store, actor, await access());
    const writing = c.req.method === "POST";
    const action = writing ? z.union([decision, relation, publication]).safeParse(await c.req.json().catch(() => null)) : undefined;
    if (writing && !action?.success) return c.json({ error: "invalid_decision" }, 400);
    const change = action?.data;
    const input = change && "verdict" in change ? change : undefined;
    const { config, webhook, active } = await access();
    const workspaces = Object.entries(config.workspaces.instances).flatMap(([workspace, instance]) => {
      const trigger = config.triggers.find(entry => entry.name === instance.source_repo?.trigger);
      if (!trigger?.review_feedback?.enabled || instance.enabled === false) return [];
      const source = webhook(trigger);
      if (!source?.feedback || source.workspaceId !== workspace || !source.repoRef) return [];
      const project = feedbackProject(store.namespace, workspace, trigger, source.repoRef);
      return [{ workspace, trigger, source, project, repositoryId: source.feedback.repositoryId }];
    });
    const conflict = () => c.json({ error: "quality_changed" }, 409);
    if (!writing && !c.req.query("workspace")) {
      if (c.req.query("format") !== undefined) return c.json({ error: "invalid_filter" }, 400);
      const audit = auditWorkspaces(config);
      return await active() ? c.json({ workspaces: workspaces.map(item => item.workspace),
        ...(audit.length ? { auditWorkspaces: audit } : {}) }) : conflict();
    }
    const parsed = filter.safeParse(change ? { workspace: change.workspace, pull: change.pull, days: "90",
      ...("relation" in change ? { previous: change.previous, current: change.current } : {}) } : c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_filter" }, 400);
    const { workspace, pull, days, previous, current, format } = parsed.data;
    const selected = workspaces.find(item => item.workspace === workspace);
    if (!selected) return c.json({ error: "not_found" }, 404);
    const { trigger, source, project, repositoryId } = selected;
    const target = (pullNumber: number) => ({ triggerName: trigger.name, workspaceId: workspace, repositoryId, pullNumber });
    const scope = pull && targetScope(trigger, source, target(pull));
    if (pull && !scope) return c.json({ error: "not_found" }, 404);
    if (change && "kind" in change) {
      if (!scope || !pull) return c.json({ error: "not_found" }, 404);
      const hit = await store.lookup([project], change.reference);
      if (hit?.scope !== scope || hit.version !== change.version) return c.json({ error: "unavailable" }, 404);
      let link;
      if (change.previous && change.pairRevision) {
        const comparison = await readFindingComparison(store, trigger, source, target(pull), change.previous, change.reference);
        if (!comparison || comparison.currentVersion !== change.version || comparison.sameHead ||
            comparison.unavailable.current.includes(change.reference) || comparison.unavailable.previous.includes(change.previous)) {
          return c.json({ error: "unavailable" }, 404);
        }
        link = { version: comparison.previousVersion, reference: change.previous, revision: change.pairRevision };
      }
      if (!await active()) return conflict();
      const ok = await store.classifyPublication(project, { ...change, scope, actor, ...(link ? { link } : {}) });
      return ok ? c.json({ revision: change.revision + 1 }) : conflict();
    }
    if (previous || current) {
      if (format || !scope || !pull || !previous || !current) return c.json({ error: "invalid_comparison" }, 400);
      const comparison = await readFindingComparison(store, trigger, source, target(pull), previous, current);
      if (!comparison) return c.json({ error: "unavailable" }, 404);
      const pairKey = findingPairKey({ version: comparison.previousVersion, reference: previous },
        { version: comparison.currentVersion, reference: current });
      const pair = await store.pair(scope, pairKey);
      if (!await active()) return conflict();
      if (change && "relation" in change) {
        return await store.judgePair(scope, pairKey, actor, change) ? c.json({ revision: change.revision + 1 }) : conflict();
      }
      return c.json({ ...comparison, pair });
    }
    const asOf = Date.now();
    const since = asOf - Number(days) * 86_400_000;
    const page = await store.qualityReports(project, workspace, since, scope || undefined);
    const reports = page.reports.filter(report => targetScope(trigger, source, target(report.pull)) === report.scope);
    const versions = reports.map(report => report.version);
    const decisions = await store.decisions(versions);
    const publications = input ? [] : await store.publications(versions);
    const classified = new Map(publications.map(row => [row.scope + row.version + row.reference, row]));
    const byRef = new Map(decisions.map(row => [row.scope + row.version + row.reference, row]));
    const messages = new Map<number, ReviewRows>();
    const seen = new Set<string>();
    const costs = { jobs: 0, knownMicros: 0, unknown: 0, partial: 0, refuted: 0, specialistConfirmed: 0 };
    const charges = () => ({ jobs: 0, knownMicros: 0, unknown: 0, pending: 0 });
    const shadow = { candidate: charges(), specialist: charges() };
    const ci = { passed: 0, failed: 0, incomplete: 0, unavailable: 0 };
    const rows = [];
    for (const report of reports) {
      if (input && report.version !== input.version) continue;
      const prior = format || input ? undefined : priorCandidates(reports, report);
      let visible = messages.get(report.pull);
      if (!visible) {
        visible = await readReviewFeedback(store, trigger, source, target(report.pull), config);
        messages.set(report.pull, visible);
      }
      const candidate = summarizeShadow(report.candidate);
      const specialist = summarizeShadow(report.specialist);
      if (!seen.has(report.run)) {
        seen.add(report.run);
        if (specialist?.ci) ci[specialist.ci]++;
        for (const [job, account] of [[candidate, shadow.candidate], [specialist, shadow.specialist]] as const) {
          if (!job) continue;
          account.jobs++;
          if (job.state === "pending") account.pending++;
          if (job.costMicros === null) account.unknown++;
          else account.knownMicros += job.costMicros;
          costs.jobs++;
          if (job.costMicros === null) costs.unknown++;
          else costs.knownMicros += job.costMicros;
          if (job.state === "partial") costs.partial++;
          if (job.state === "refuted") costs.refuted++;
          costs.specialistConfirmed += job.confirmed;
        }
      }
      for (const entry of report.entries) {
        const { reference } = entry;
        if (input && reference !== input.reference) continue;
        const feedback = visible.filter(row => row.reportVersion === report.version &&
          row.findingId === entry.findingId && row.event.references[0] === reference);
        const evidence = contentHashOf([report.scope, report.version, reference, feedback.map(row => contentHashOf(row.event)).sort()]);
        if (input) {
          if (input.evidence !== evidence || !await active()) return conflict();
          const ok = await store.decide({ ...input, scope: report.scope, actor });
          return ok ? c.json({ revision: input.revision + 1 }) : conflict();
        }
        const key = report.scope + report.version + reference;
        const stored = byRef.get(key);
        const classification = classified.get(key);
        const stale = !!stored && stored.verdict !== "withdraw" && stored.evidence !== evidence;
        const currentDecision = stored && stored.verdict !== "withdraw" && !stale ? stored : undefined;
        const statements = [...new Set(feedback.map(row => row.event.statement ?? "needs_review"))].sort();
        const suggested = new Set<string>();
        if (!format && analysis && trigger.review_feedback?.analysis?.mode === "shadow") {
          for (const { event } of feedback) {
            if (!event.analysisDigest) continue;
            const result = signals.safeParse((await analysis.read(workspace, analysisKey(event)))?.assessment);
            if (result.success) for (const item of result.data.items) suggested.add(item.label);
          }
        }
        rows.push({ pull: report.pull, version: report.version, reference, at: report.at, evidence,
          prior: prior?.get(reference),
          publication: { revision: classification?.revision ?? 0, stale: !!classification?.stale,
            previous: classification?.previous_ref || undefined,
            kind: classification && !classification.stale && classification.kind !== "withdraw" ? classification.kind : null },
          candidate: candidate?.state, specialist: specialist?.state, ci: specialist?.ci,
          statements, suggested: [...suggested], messages: feedback.length, im: feedback.filter(row => row.event.imGrant).length,
          userFalsePositive: statements.includes("false_positive"),
          disputed: statements.includes("confirmed") && statements.includes("false_positive"),
          revision: stored?.revision ?? 0, stale, verdict: currentDecision?.verdict ?? null,
          suggestion: currentDecision?.suggestion ?? null });
      }
    }
    if (input || !await active()) return conflict();
    const buckets = new Map<string, typeof rows>();
    for (const row of rows) {
      const date = new Date(row.at).toISOString().slice(0, 10);
      if (!buckets.has(date)) buckets.set(date, []);
      buckets.get(date)!.push(row);
    }
    const trend = [...buckets].map(([date, values]) => ({ date, ...summarize(values) }));
    const aggregate = { since, asOf, truncated: page.truncated, costs, shadow, ci, rounds: reportRounds(reports), summary: summarize(rows), trend };
    if (format === "summary") return c.json(aggregate);
    return c.json({ ...aggregate, workspace, rows });
  };
}
