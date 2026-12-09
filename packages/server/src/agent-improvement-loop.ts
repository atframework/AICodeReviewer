import type { Dirent } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { contentHashOf, scrubText } from "@aicr/core";
import { MAX_DIFF_SUMMARY_REQUESTS, type LlmGatewayChatClient } from "@aicr/llm";
import { issueResolved, type AgentImprovementFinding, type AgentRun, type createAgentOrchestrationStore, type createReviewModelRequestStore, type ModelRequestPhase } from "@aicr/store";
import { z } from "zod";
import type { TgrepStrategyEvaluation } from "./tgrep-strategy-evaluation.js";
import { budgetedTaskJournal, taskRequestCeiling, type TaskModelChain } from "./builtin-long-task-execution.js";

type Queue = ReturnType<typeof createAgentOrchestrationStore>;
type Ledger = ReturnType<typeof createReviewModelRequestStore>;
type ModelRequests = Awaited<ReturnType<Ledger["readRun"]>>;
type Library = Awaited<ReturnType<Queue["readImprovementLibrary"]>>;
type Signal = Omit<AgentImprovementFinding, "analysis" | "check">;

const legacyModelPhases: readonly ModelRequestPhase[] = ["primary", "follow_up", "compaction", "diff_summary", "session_compaction", "classifier", "subagent",
  "long_task_step", "long_task_verify", "planner", "replan", "execute", "verify", "review", "summary", "memory_extraction"];

const maxRequests = 3;
const reviewRequestReference = 64;
const maxOutputTokens = 2048;
const cardId = z.string().regex(/^[a-f0-9]{64}$/u);
const cardDate = z.int().min(0).max(8_640_000_000_000_000);
const cardText = z.string().max(512).refine(value => safeText(value) !== undefined);
const fileCard = z.strictObject({
  id: cardId, component: z.enum(["agent", "model", "tool"]),
  stage: z.string().regex(/^[a-z0-9_]{1,40}$/u), code: z.string().regex(/^[a-z0-9_]{1,96}$/u),
  analysis: cardText, check: cardText, evidence: cardText, count: z.int().positive(),
  firstAt: cardDate, lastAt: cardDate, firstRunId: z.uuid(), lastRunId: z.uuid(),
  samples: z.array(cardText).max(6),
  notes: z.array(z.strictObject({ analysis: cardText, check: cardText })).max(3).optional(),
  resolution: z.strictObject({ at: cardDate, fix: cardText, verification: cardText }).optional(),
  reopenedAt: cardDate.optional(),
}).refine(card => card.firstAt <= card.lastAt);
const fileLibrary = z.strictObject({
  version: z.literal(1), id: cardId, edition: z.int().positive(), publishedAt: cardDate,
  overflow: z.int().nonnegative(), cards: z.array(fileCard).max(256),
  reviewNeeded: z.int().nonnegative().optional(),
  withdrawn: z.array(cardId).max(256).optional(),
  files: z.record(z.string().regex(/^(INDEX\.md|issues\/[a-f0-9]{64}\.md)$/u), cardId),
});
const manifest = z.strictObject({ library: fileLibrary, digest: cardId });
const manifestName = "LIBRARY.json";
export const improvementLeaseMs = 120_000;
export const resolveImprovementIssueInput = z.strictObject({
  expected_edition: z.int().positive(),
  fix: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
  verification: z.string().trim().min(1).max(256).refine(value => safeText(value) !== undefined),
});
export const withdrawImprovementIssueInput = resolveImprovementIssueInput.pick({ expected_edition: true });
const outcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("no_issue") }),
  z.strictObject({ outcome: z.literal("insufficient_evidence") }),
  z.strictObject({ outcome: z.literal("findings"), findings: z.array(z.strictObject({
    id: cardId,
    analysis: z.string().trim().min(1).max(384),
    check: z.string().trim().min(1).max(256),
  })).min(1).max(4) }),
]);

function signalFor(component: Signal["component"], stage: string, code: string, evidence: string, variant?: string): Signal {
  return { id: contentHashOf([1, component, stage, code, variant]), component, stage, code, evidence };
}

function summarizeHostedReviewRequests(requests: ModelRequests) {
  const empty = () => ({ completed: 0, with_token_usage: 0, reported_total_tokens: 0 });
  const phases = { diff_summary: empty(), review_session: empty(), session_compaction: empty(), legacy_compaction: empty() };
  const summaryPasses = new Map<string, number>();
  let largestSummaryPass = 0;
  for (const row of requests) {
    if (row.receipt?.state !== "completed") continue;
    const phase = row.phase === "primary" || row.phase === "follow_up" ? "review_session"
      : row.phase === "compaction" ? "legacy_compaction" : row.phase;
    if (phase !== "diff_summary" && phase !== "review_session" && phase !== "session_compaction" && phase !== "legacy_compaction") continue;
    const usage = phases[phase];
    usage.completed++;
    if (row.receipt.usage?.totalTokens !== undefined) {
      usage.with_token_usage++;
      usage.reported_total_tokens += row.receipt.usage.totalTokens;
    }
    if (phase === "diff_summary") {
      const count = (summaryPasses.get(row.invocationId) ?? 0) + 1;
      summaryPasses.set(row.invocationId, count);
      largestSummaryPass = Math.max(largestSummaryPass, count);
    }
  }
  return { phases, largestSummaryPass };
}

function collectSignals(run: AgentRun, requests: ModelRequests) {
  const signals = new Map<string, Signal>();
  const model429 = new Map<string, Set<ModelRequestPhase>>();
  const responseLimitPhases = new Set<ModelRequestPhase>();
  function add(signal: Signal) { signals.set(signal.id, signal); }
  if (run.stopReason && run.stopReason !== "cancelled") {
    const agent = ["plan_not_submitted", "no_progress", "replan_limit"].includes(run.stopReason);
    const stage = run.stopReason.startsWith("publication_") ? "publishing" : "task";
    add(signalFor(agent ? "agent" : "tool", stage, run.stopReason, `v2 reported ${run.stopReason}.`));
  }
  for (const [code, count] of Object.entries(run.diagnosticSignals ?? {})) {
    add(signalFor(code === "source_read_failed" ? "tool" : "agent", "execution", code, `${code} occurred ${count} time(s).`));
  }
  const execution = requests.filter(row => row.phase !== "improvement_loop");
  const review = run.hostedReview && summarizeHostedReviewRequests(execution);
  if (review) {
    if (review.largestSummaryPass > MAX_DIFF_SUMMARY_REQUESTS) {
      add(signalFor("tool", "diff_summary", "diff_summary_request_limit_exceeded",
        `A single diff-summary pass completed ${review.largestSummaryPass} model requests. The per-pass limit is ${MAX_DIFF_SUMMARY_REQUESTS}, including retries and model switches.`));
    }
    const count = review.phases.review_session.completed;
    if (count > reviewRequestReference) {
      add(signalFor("agent", "review_session", "review_request_count_high",
        `The review completed ${count} primary or follow-up model requests. This exceeds the diagnostic reference of ${reviewRequestReference}. Check for repeated work in the review session.`));
    }
  }
  for (const row of execution) {
    const state = row.receipt?.state ?? "unknown_receipt";
    if (state === "not_sent" || state === "completed") continue;
    if (state === "interrupted" && row.receipt?.interruptionReason === "response_limit") {
      responseLimitPhases.add(row.phase);
      continue;
    }
    const http = row.receipt?.status;
    const code = http && http >= 400 ? `${state}_http_${http}` : state;
    const variant = contentHashOf([row.providerId, row.modelId]);
    if (state === "rejected" && http === 429) {
      const phases = model429.get(variant) ?? new Set<ModelRequestPhase>();
      phases.add(row.phase);
      model429.set(variant, phases);
      continue;
    }
    add(signalFor("model", row.phase, code, `${row.phase}: ${code} (model ${variant.slice(0, 12)}).`, variant));
  }
  if (responseLimitPhases.size) {
    const phases = [...responseLimitPhases].sort().join(", ");
    add(signalFor("tool", "request", "response_limit", `The built-in host reached its response byte limit in: ${phases}.`));
  }
  for (const [variant, phases] of model429) {
    const code = "rejected_http_429";
    const signal = signalFor("model", "request", code,
      `${[...phases].sort().join(", ")}: ${code} (model ${variant.slice(0, 12)}).`, variant);
    add({ ...signal, relatedIds: legacyModelPhases.map(phase => contentHashOf([1, "model", phase, code, variant])) });
  }
  return { evidence: [...signals.values()].slice(0, 16), omitted: Math.max(0, signals.size - 16),
    requests: execution.length, completed_requests: execution.filter(row => row.receipt?.state === "completed").length,
    ...(review ? { review_request_usage: review.phases } : {}) };
}

export function withTgrepStrategyEvaluation<T extends ReturnType<typeof collectSignals>>(collected: T,
  evaluation: TgrepStrategyEvaluation | undefined, incrementalEnabled: boolean): T {
  const code = evaluation?.decision === "candidate_enable" && !incrementalEnabled ? "search_incremental_candidate"
    : evaluation?.decision === "keep_disabled" && incrementalEnabled ? "search_incremental_regression" : undefined;
  if (!evaluation || !code) return collected;
  const evidence = JSON.stringify({ kind: "tgrep_strategy_evaluation", decision: evaluation.decision,
    reasons: evaluation.reasons, repositories: evaluation.cases.length });
  return { ...collected, evidence: [...collected.evidence, signalFor("tool", "search_index", code, evidence, evaluation.decision)] };
}

function safeText(input: string) {
  if (scrubText(input).text !== input || /[\p{Cc}<>]|https?:\/\//u.test(input)) return undefined;
  return input;
}

function parseFindings(content: string, evidence: readonly Signal[]) {
  if (Buffer.byteLength(content) > 8192) throw new Error("Improvement output exceeds its size limit.");
  const output = outcomeSchema.parse(JSON.parse(content));
  if (output.outcome !== "findings") return output;
  const used = new Set<string>();
  const findings = output.findings.map(finding => {
    const signal = evidence.find(candidate => candidate.id === finding.id);
    const analysis = safeText(finding.analysis);
    const check = safeText(finding.check);
    if (!signal || used.has(signal.id) || !analysis || !check || Buffer.byteLength(analysis) > 384 || Buffer.byteLength(check) > 256) {
      throw new Error("Invalid improvement evidence.");
    }
    used.add(signal.id);
    return { ...signal, analysis, check };
  });
  return { outcome: output.outcome, findings };
}

export class InvalidImprovementLibrary extends Error {
  constructor(readonly reason: "library_path_invalid" | "library_validation_failed") {
    super(reason);
  }
}

async function directory(path: string, create: boolean): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await directory(parent, create)) return false;
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InvalidImprovementLibrary("library_path_invalid");
    return true;
  }
  if (!create) return false;
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const created = await lstat(path);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new InvalidImprovementLibrary("library_path_invalid");
  return true;
}

const editionName = (edition: number) => String(edition).padStart(10, "0");
const editionPattern = /^[0-9]{10}$/u;
const markdown = (value: string) => value.replace(/[\\`*_[\](){}!|#~&]/gu, "\\$&");

async function removeStaleExportStages(root: string, entries: readonly Dirent[]) {
  const expiredBefore = Date.now() - 86_400_000;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.export-[a-zA-Z0-9]{6}$/u.test(entry.name)) continue;
    const path = join(root, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < expiredBefore) await rm(path, { recursive: true, force: true });
  }
}

export async function cleanImprovementExports(root: string, libraryId: string) {
  if (!cardId.safeParse(libraryId).success) return;
  const folder = join(root, libraryId);
  if (await directory(folder, false)) await pruneImprovementExports(folder, libraryId);
}

async function readLibraryFile(folder: string, name: string, limit: number) {
  const path = join(folder, name);
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new InvalidImprovementLibrary("library_validation_failed");
    throw error;
  });
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > limit) throw new InvalidImprovementLibrary("library_validation_failed");
  return await readFile(path, "utf8");
}

async function readPublishedLibrary(root: string, libraryId: string, edition: string) {
  const folder = join(root, edition);
  if (!await directory(join(folder, "issues"), false)) throw new InvalidImprovementLibrary("library_validation_failed");
  const text = await readLibraryFile(folder, manifestName, 2_097_152);
  let decoded: unknown;
  try { decoded = JSON.parse(text); }
  catch { throw new InvalidImprovementLibrary("library_validation_failed"); }
  const parsed = manifest.safeParse(decoded);
  if (!parsed.success) throw new InvalidImprovementLibrary("library_validation_failed");
  const { library, digest } = parsed.data;
  const withdrawn = new Set(library.withdrawn);
  const expected = new Set(["INDEX.md", ...library.cards.map(card => `issues/${card.id}.md`)]);
  if (library.id !== libraryId || editionName(library.edition) !== edition || contentHashOf(library) !== digest ||
      expected.size !== library.cards.length + 1 || expected.size !== Object.keys(library.files).length ||
      withdrawn.size !== (library.withdrawn?.length ?? 0) || library.cards.some(card => withdrawn.has(card.id))) {
    throw new InvalidImprovementLibrary("library_validation_failed");
  }
  for (const name of expected) {
    if (contentHashOf(await readLibraryFile(folder, name, name === "INDEX.md" ? 131_072 : 8192)) !== library.files[name]) {
      throw new InvalidImprovementLibrary("library_validation_failed");
    }
  }
  return { library: { edition: library.edition, overflow: library.overflow, cards: library.cards as Library["cards"],
    ...(library.reviewNeeded !== undefined ? { reviewNeeded: library.reviewNeeded } : {}),
    ...(library.withdrawn ? { withdrawn: library.withdrawn } : {}) },
    publishedAt: library.publishedAt };
}

function publishedEditions(entries: readonly Dirent[]) {
  return entries.map(entry => entry.name).filter(name => editionPattern.test(name)).sort().reverse();
}

async function latestPublishedEdition(root: string) {
  return publishedEditions(await readdir(root, { withFileTypes: true }))[0];
}

async function readPublishedOrNewer(root: string, libraryId: string, edition: string) {
  for (;;) {
    try {
      return { ...await readPublishedLibrary(root, libraryId, edition), edition };
    } catch (error) {
      if (!(error instanceof InvalidImprovementLibrary) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Another writer can replace the edition while its files are being read.
      const newer = await latestPublishedEdition(root);
      if (!newer || newer <= edition) throw error;
      edition = newer;
    }
  }
}

async function pruneImprovementExports(root: string, libraryId: string, verifiedEdition?: string) {
  const entries = await readdir(root, { withFileTypes: true });
  await removeStaleExportStages(root, entries);
  const editions = publishedEditions(entries);
  const newest = editions[0];
  if (!newest || editions.length === 1) return;
  const retained = newest === verifiedEdition ? newest : (await readPublishedOrNewer(root, libraryId, newest)).edition;
  for (const entry of entries) {
    if (entry.isDirectory() && editionPattern.test(entry.name) && entry.name < retained) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

async function publish(root: string, libraryId: string, library: Library, authorized: () => Promise<boolean>) {
  await directory(root, true);
  const edition = editionName(library.edition);
  const target = join(root, edition);
  async function verifyExisting() {
    const newest = await latestPublishedEdition(root);
    if (!newest || newest < edition) return undefined;
    const saved = await readPublishedOrNewer(root, libraryId, newest);
    if (saved.edition === edition && contentHashOf(saved.library) !== contentHashOf(library)) {
      throw new InvalidImprovementLibrary("library_validation_failed");
    }
    return saved.edition;
  }
  let verified = await verifyExisting();
  if (!verified) {
    const stage = await mkdtemp(join(root, ".export-"));
    try {
      await mkdir(join(stage, "issues"), { mode: 0o700 });
      const files: Record<string, string> = {};
      async function write(name: string, value: string) {
        files[name] = contentHashOf(value);
        await writeFile(join(stage, name), value, { flag: "wx", mode: 0o600 });
      }
      const cards = [...library.cards].sort((a, b) => Number(issueResolved(a)) - Number(issueResolved(b)) ||
        b.count - a.count || a.id.localeCompare(b.id));
      for (const card of cards) {
        const body = [
          `# ${markdown(card.code)}`, "", `Component: ${card.component} (${card.stage})`,
          `Affected tasks: ${card.count}`, `First seen: ${new Date(card.firstAt).toISOString()} (${card.firstRunId})`,
          `Last seen: ${new Date(card.lastAt).toISOString()} (${card.lastRunId})`, "",
          "## Observations", "", ...card.samples.map(sample => `- ${markdown(sample)}`), "",
          "## Possible cause", "", markdown(card.analysis), "", "## Suggested check", "", markdown(card.check), "",
        ];
        if (card.notes?.length) body.push("## Other explanations to verify", "",
          ...card.notes.map(note => `- ${markdown(note.analysis)} Check: ${markdown(note.check)}`), "");
        if (card.resolution) body.push("## Resolution", "", `Fix: ${markdown(card.resolution.fix)}`,
          `Verified: ${markdown(card.resolution.verification)}`, `Recorded: ${new Date(card.resolution.at).toISOString()}`, "",
          ...(issueResolved(card) || !card.reopenedAt ? [] : [`Reopened: ${new Date(card.reopenedAt).toISOString()}`, ""]));
        await write(`issues/${card.id}.md`, body.join("\n"));
      }
      const index = ["# Agent Improvement Loop", "", `Edition: ${library.edition}`, `Findings above capacity: ${library.overflow}`,
        `Findings with more than one matching card: ${library.reviewNeeded ?? 0}`, "",
        ...cards.map(card => `- [${markdown(card.code)}](issues/${card.id}.md) · ${card.component}/${card.stage} · ${card.count} task(s) · ${issueResolved(card) ? "resolved" : card.reopenedAt ? "reopened" : "open"}`), ""];
      await write("INDEX.md", index.join("\n"));
      const payload = { version: 1, id: libraryId, ...library, files, publishedAt: Date.now() };
      await writeFile(join(stage, manifestName), JSON.stringify({ library: payload, digest: contentHashOf(payload) }),
        { flag: "wx", mode: 0o600 });
      if (!await authorized()) return false;
      try { await rename(stage, target); }
      catch (error) {
        verified = await verifyExisting();
        if (!verified) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    verified ??= await verifyExisting();
    if (!verified) throw new InvalidImprovementLibrary("library_validation_failed");
  }
  if (!await authorized()) return false;
  await pruneImprovementExports(root, libraryId, verified);
  return true;
}

export async function executeAgentImprovement(options: {
  queue: Queue; ledger: Ledger; run: AgentRun; lease: string; root: string; prompt: string;
  chain: TaskModelChain & { gateway: LlmGatewayChatClient }; authorized: () => Promise<boolean>;
  capacityMib: () => Promise<number>;
  stopping: AbortSignal; budgetMicros?: number;
  searchEvaluation?: () => Promise<TgrepStrategyEvaluation | undefined>;
  incrementalEnabled?: () => boolean;
}) {
  const { queue, ledger, run, lease, chain, stopping } = options;
  const signal = AbortSignal.any([stopping, AbortSignal.timeout(60_000)]);
  const authorized = async () => !stopping.aborted && await options.authorized() && await queue.ownsImprovement(run, lease);
  const finish = (status: Parameters<Queue["finishImprovement"]>[2], reason?: string, preview?: readonly AgentImprovementFinding[]) =>
    queue.finishImprovement(run, lease, status, reason, preview);
  if (!await authorized()) {
    if (!stopping.aborted) await finish("skipped", "source_or_configuration_unavailable");
    return;
  }
  const libraryId = run.improvement!.library;
  const root = resolve(options.root, libraryId);
  if (run.improvementJob?.status !== "applied") {
    const collected = withTgrepStrategyEvaluation(collectSignals(run, await ledger.readRun(run)),
      options.searchEvaluation ? await options.searchEvaluation() : undefined, options.incrementalEnabled?.() ?? false);
    const signalIds = ({ id, relatedIds }: Signal) => [id, ...relatedIds ?? []];
    const issueIds = collected.evidence.flatMap(signalIds);
    let matches = await queue.readImprovementMatches(libraryId, issueIds);
    if (matches.edition === 0 && run.mode === "execute" && !await queue.hasImprovementLibraryCapacity(libraryId, await options.capacityMib())) {
      await finish("skipped", "knowledge_capacity_reached");
      return;
    }
    const hasLocalLibrary = await directory(root, false);
    if (matches.edition === 0 && hasLocalLibrary) {
      const existing = await latestPublishedEdition(root);
      if (existing) {
        const published = await readPublishedOrNewer(root, libraryId, existing);
        if (!run.finishedAt || run.finishedAt <= published.publishedAt || !await authorized()) {
          await finish("skipped", "outside_library_restore_window");
          return;
        }
        matches = published.library;
        if (run.mode === "execute") {
          const restored = await queue.restoreImprovementLibrary(libraryId, published.library, await options.capacityMib());
          if (!restored) {
            await finish("skipped", "knowledge_capacity_reached");
            return;
          }
          matches = restored;
        }
      }
    }
    const withdrawn = new Set(matches.withdrawn);
    const evidence = collected.evidence.filter(item => !signalIds(item).some(id => withdrawn.has(id)));
    const candidateIds = new Set(evidence.flatMap(signalIds));
    const candidates = matches.cards.filter(card => candidateIds.has(card.id)).slice(0, 5)
      .map(({ id, code, count, analysis }) => ({ id, code, count, analysis: analysis.slice(0, 96) }));
    const input = JSON.stringify({ result: run.status, plans: run.activeVersion, attempts: run.attemptsStarted,
      ...collected, evidence: evidence.map(({ id, component, stage, code, evidence }) => ({ id, component, stage, code, evidence })), candidates });
    const model = chain.members[0];
    const ceiling = taskRequestCeiling(chain, maxRequests);
    if (!model || ceiling === undefined || Buffer.byteLength(input) > 8192) {
      await finish("failed", "request_limit_unavailable");
      return;
    }
    const priorRequests = run.improvementJob?.requests ?? 0;
    const capacity = Math.max(0, Math.min(ceiling, options.budgetMicros ?? ceiling) - priorRequests * (ceiling / maxRequests));
    const journal = budgetedTaskJournal(ledger, run, chain, capacity, maxRequests).open("improvement_loop");
    let output: ReturnType<typeof parseFindings>;
    try {
      const reply = await chain.gateway.complete({
        model, signal, maxTokens: maxOutputTokens, useModelRequestOverrides: false,
        messages: [{ role: "system", content: options.prompt }, { role: "user", content: input }],
        async beginModelRequest(candidate) {
          signal.throwIfAborted();
          if (!await authorized()) throw new Error("Improvement authorization changed.");
          const turn = await queue.reserveImprovementRequest(run, lease, maxRequests);
          if (!turn) throw new Error("Improvement request limit reached.");
          return journal.begin(turn, "improvement_loop", candidate);
        },
      });
      if (reply.budgetExceeded) throw new Error("Improvement budget exceeded.");
      output = parseFindings(reply.content, evidence);
    } catch {
      if (!stopping.aborted) await finish("failed", signal.aborted ? "timeout" : "model_or_output_unavailable");
      return;
    }
    if (!await authorized()) {
      if (!stopping.aborted) await finish("skipped", "source_or_configuration_unavailable");
      return;
    }
    if (output.outcome !== "findings") {
      await finish(output.outcome);
      return;
    }
    if (run.mode === "shadow") {
      await finish("preview", undefined, output.findings);
      return;
    }
    const applied = await queue.applyImprovement(run, lease, output.findings, await options.capacityMib());
    if (applied === "capacity_reached") {
      await finish("skipped", "knowledge_capacity_reached");
      return;
    }
    if (!applied) return;
  }
  const library = await queue.readImprovementLibrary(libraryId);
  if (await authorized() && await publish(root, libraryId, library, authorized)) {
    await finish("exported");
  } else if (!stopping.aborted) {
    await finish("skipped", "source_or_configuration_unavailable");
  }
}
