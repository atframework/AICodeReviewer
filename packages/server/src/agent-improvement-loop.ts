import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { contentHashOf, scrubText } from "@aicr/core";
import type { LlmGatewayChatClient } from "@aicr/llm";
import { issueResolved, type AgentImprovementFinding, type AgentRun, type createAgentOrchestrationStore, type createReviewModelRequestStore, type ModelRequestPhase } from "@aicr/store";
import { z } from "zod";
import { budgetedTaskJournal, taskRequestCeiling, type TaskModelChain } from "./builtin-long-task-execution.js";

type Queue = ReturnType<typeof createAgentOrchestrationStore>;
type Ledger = ReturnType<typeof createReviewModelRequestStore>;
type Library = Awaited<ReturnType<Queue["readImprovementLibrary"]>>;
type Signal = Omit<AgentImprovementFinding, "analysis" | "check">;

const legacyModelPhases: readonly ModelRequestPhase[] = ["primary", "follow_up", "compaction", "classifier", "subagent",
  "long_task_step", "long_task_verify", "planner", "replan", "execute", "verify", "review", "summary", "memory_extraction"];

const maxRequests = 3;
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

function collectSignals(run: AgentRun, requests: Awaited<ReturnType<Ledger["readRun"]>>) {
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
    requests: execution.length, completed_requests: execution.filter(row => row.receipt?.state === "completed").length };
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

async function directory(path: string, create: boolean): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await directory(parent, create)) return false;
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Improvement path must contain real directories.");
    return true;
  }
  if (!create) return false;
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const created = await lstat(path);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new Error("Improvement directory changed while opening it.");
  return true;
}

const editionName = (edition: number) => String(edition).padStart(10, "0");
const editionPattern = /^[0-9]{10}$/u;
const markdown = (value: string) => value.replace(/[\\`*_[\](){}!|#~&]/gu, "\\$&");

async function readLibraryFile(folder: string, name: string, limit: number) {
  const path = join(folder, name);
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > limit) throw new Error("Invalid improvement library file.");
  return await readFile(path, "utf8");
}

async function readPublishedLibrary(root: string, libraryId: string, edition: string) {
  const folder = join(root, edition);
  if (!await directory(join(folder, "issues"), false)) throw new Error("Missing improvement issue directory.");
  const value = manifest.parse(JSON.parse(await readLibraryFile(folder, manifestName, 2_097_152)));
  const library = value.library;
  const withdrawn = new Set(library.withdrawn);
  const expected = new Set(["INDEX.md", ...library.cards.map(card => `issues/${card.id}.md`)]);
  if (library.id !== libraryId || editionName(library.edition) !== edition || contentHashOf(library) !== value.digest ||
      expected.size !== library.cards.length + 1 || expected.size !== Object.keys(library.files).length ||
      withdrawn.size !== (library.withdrawn?.length ?? 0) || library.cards.some(card => withdrawn.has(card.id))) {
    throw new Error("Improvement library does not match its manifest.");
  }
  for (const name of expected) {
    if (contentHashOf(await readLibraryFile(folder, name, name === "INDEX.md" ? 131_072 : 8192)) !== library.files[name]) {
      throw new Error("Improvement library has a changed index or issue card.");
    }
  }
  return { library: { edition: library.edition, overflow: library.overflow, cards: library.cards as Library["cards"],
    ...(library.reviewNeeded !== undefined ? { reviewNeeded: library.reviewNeeded } : {}),
    ...(library.withdrawn ? { withdrawn: library.withdrawn } : {}) },
    publishedAt: library.publishedAt };
}

async function publish(root: string, libraryId: string, library: Library, authorized: () => Promise<boolean>) {
  await directory(root, true);
  const edition = editionName(library.edition);
  const target = join(root, edition);
  async function verifyExisting() {
    const saved = await readPublishedLibrary(root, libraryId, edition);
    if (contentHashOf(saved.library) !== contentHashOf(library)) throw new Error("Improvement edition differs from the database.");
  }
  if (await directory(target, false)) {
    await verifyExisting();
  } else {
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
        if (!await directory(target, false)) throw error;
        await verifyExisting();
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const entries = await readdir(root, { withFileTypes: true });
  const editions = entries.filter(entry => entry.isDirectory() && editionPattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  const obsolete = new Set(editions.slice(2));
  const newest = editions[0];
  const withdrawn = newest && newest > edition
    ? (await readPublishedLibrary(root, libraryId, newest)).library.withdrawn : library.withdrawn;
  for (const name of editions) {
    if (!withdrawn?.length || obsolete.has(name) || name === newest) continue;
    const folder = join(root, name, "issues");
    if (await directory(folder, false) && (await readdir(folder)).some(file => withdrawn.includes(file.slice(0, -3)))) {
      obsolete.add(name);
    }
  }
  for (const name of obsolete) await rm(join(root, name), { recursive: true, force: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.export-[a-zA-Z0-9]{6}$/u.test(entry.name)) continue;
    const path = join(root, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < Date.now() - 86_400_000) await rm(path, { recursive: true, force: true });
  }
  return true;
}

export async function executeAgentImprovement(options: {
  queue: Queue; ledger: Ledger; run: AgentRun; lease: string; root: string; prompt: string;
  chain: TaskModelChain & { gateway: LlmGatewayChatClient }; authorized: () => Promise<boolean>;
  stopping: AbortSignal; budgetMicros?: number;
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
  let library = await queue.readImprovementLibrary(libraryId);
  if (run.improvementJob?.status !== "applied") {
    if (library.edition === 0 && await directory(root, false)) {
      const existing = (await readdir(root)).filter(name => editionPattern.test(name)).sort().at(-1);
      if (existing) {
        let published: Awaited<ReturnType<typeof readPublishedLibrary>>;
        try { published = await readPublishedLibrary(root, libraryId, existing); }
        catch { await finish("failed", "library_validation_failed"); return; }
        if (!run.finishedAt || run.finishedAt <= published.publishedAt || !await authorized()) {
          await finish("skipped", "outside_library_restore_window");
          return;
        }
        library = published.library;
        if (run.mode === "execute") library = await queue.restoreImprovementLibrary(libraryId, library);
      }
    }
    const collected = collectSignals(run, await ledger.readRun(run));
    const evidence = collected.evidence.filter(item => ![item.id, ...item.relatedIds ?? []].some(id => library.withdrawn?.includes(id)));
    const candidateIds = new Set(evidence.flatMap(item => [item.id, ...item.relatedIds ?? []]));
    const candidates = library.cards.filter(card => candidateIds.has(card.id)).slice(0, 5)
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
    if (!await queue.applyImprovement(run, lease, output.findings)) return;
    library = await queue.readImprovementLibrary(libraryId);
  }
  if (await authorized() && await publish(root, libraryId, library, authorized)) {
    await finish("exported");
  } else if (!stopping.aborted) {
    await finish("skipped", "source_or_configuration_unavailable");
  }
}
