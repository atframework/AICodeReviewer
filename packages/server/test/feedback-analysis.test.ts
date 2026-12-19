import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { contentHashOf, createConfigSecretSealing, loadConfigDocumentFile, parseEffectiveConfig } from "@aicr/core";
import { createResilientChatClient, dispatchDirectModelRequest, LlmProviderError } from "@aicr/llm";
import { createReviewFeedbackStore } from "@aicr/store";
import { afterAll, expect, it, vi } from "vitest";

vi.hoisted(() => { vi.stubEnv("AICR_CONFIG_SECRETS_KEY", "ab".repeat(32)); });
import { bootstrapServerApp, closeServerApp, createServerApp, reviewFeedbackQueue } from "../src/index.js";
import { enqueueFeedbackAnalysis, feedbackBudget, prepareFeedbackAnalysis, validateFeedbackAnalysis } from "../src/feedback-analysis.js";

afterAll(() => vi.unstubAllEnvs());

const cases = JSON.parse(await readFile("eval/feedback/holdout.json", "utf8")) as {
  text: string; items?: [string, string, string][]; skip?: boolean;
}[];
const policy = { enabled: true, repository_id: "4", bot_id: "9", bot_login: "aicr", allowed_user_ids: ["2"] };
const trigger = { name: "git", kind: "github", webhook_secret: "test-only", review_feedback: policy };
const workspaces = { instances: { ws: { source_repo: { trigger: "git", repo: "org/example" } } } };
const reference = "F-ABC123";
it("applies the strictest active analysis cap to the namespace, including an explicit pause", () => {
  const config = parseEffectiveConfig({ workspaces, triggers: [trigger] });
  expect(feedbackBudget(config)).toEqual({});
  const entry = (cap: number, enabled = true) => ({ ...config.triggers[0]!, enabled,
    review_feedback: { ...policy, analysis: { mode: "shadow" as const, global_daily_budget_usd: cap } } });
  expect(feedbackBudget({ ...config, triggers: [entry(1), entry(0.25), entry(0, false)] })).toEqual({ globalBudgetMicros: 250000 });
  expect(feedbackBudget({ ...config, triggers: [entry(1), entry(0)] })).toEqual({ globalBudgetMicros: 0 });
});
function labels(entry: typeof cases[number]) {
  return entry.items!.map(([label, reasonCode, excerpt]) => {
    const pos = entry.text.indexOf(excerpt);
    expect(pos).toBeGreaterThanOrEqual(0);
    const start = Buffer.byteLength(entry.text.slice(0, pos));
    return { targetRef: "t1", label, reasonCode, start, end: start + Buffer.byteLength(excerpt) };
  });
}

it("requires an explicit feedback model chain and a positive independent budget", () => {
  for (const analysis of [{ mode: "shadow" }, { mode: "shadow", model_chain: "missing", daily_budget_usd: 1 },
    { mode: "shadow", model_chain: "missing", daily_budget_usd: 0 }, { mode: "shadow", implicit: true }]) {
    expect(() => parseEffectiveConfig({ workspaces, triggers: [{ ...trigger, review_feedback: { ...policy, analysis } }] })).toThrow();
  }
});

it("validates multilingual byte ranges, independent fix judgments and strict target ownership", () => {
  for (const entry of cases.filter(row => row.items)) {
    const items = labels(entry);
    expect(validateFeedbackAnalysis(entry.text, JSON.stringify({ items }))).toEqual(items);
  }
  const text = cases[0]!.text;
  const item = labels(cases[0]!)[0]!;
  for (const bad of [{ targetRef: "t2" }, { end: 999 }, { start: 1 }, { end: 2 }, { reasonCode: "unsafe_fix" }, { extra: true }]) {
    expect(() => validateFeedbackAnalysis(text, JSON.stringify({ items: [{ ...item, ...bad }] }))).toThrow();
  }
  expect(() => validateFeedbackAnalysis(text, JSON.stringify({ items: [item, {
    ...item, label: "false_positive", reasonCode: "rejects_defect",
  }] }))).toThrow();
  expect(() => validateFeedbackAnalysis(text, '{"items":[],"items":' + JSON.stringify([item]) + '}')).toThrow();
});

it("blocks a revoked grant before dispatch, rejects unpriced models and prevents paid retries", async () => {
  const sealing = createConfigSecretSealing(randomBytes(32));
  const common = { scope: "a".repeat(64), messageKey: "b".repeat(64), version: 1 };
  const target = { triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber: 11 };
  const text = cases[0]!.text;
  const enqueue = vi.fn(async (_key: string, _ws: string, _digest: string, _snapshot: string, _sealed: string) => true);
  await enqueueFeedbackAnalysis({ enqueue }, "default", sealing, "v1", target, {
    ...common, operation: "record", statement: "needs_review", references: [reference], analysisDigest: contentHashOf([common, text]),
  }, text);
  const [runId, workspaceId, decisionId, configSnapshotId, sealed] = enqueue.mock.calls[0]!;
  const job = { runId, workspaceId, decisionId, configSnapshotId, source: { sealed }, phase: "shadow" as const,
    executionId: "exec", fence: "fence", remainingMs: 15000, deadline: Date.now() + 15000 };
  const model = { providerId: "mock", providerKind: "openai_compatible" as const, modelId: "judge",
    costInputPerMTok: 1, costOutputPerMTok: 2, contextWindow: 10000, maxOutputTokens: 512 };
  const send = vi.fn(async () => { throw new LlmProviderError("busy", { status: 503 }); });
  const llm = createResilientChatClient({ providers: [], fallbackChain: [],
    retry: { maxAttempts: 3, backoff: { kind: "constant", baseMs: 1, jitter: false } },
    clientFactory: () => ({ complete: input => dispatchDirectModelRequest(input, send) }) });
  const journal = { begin: vi.fn(async () => async () => {}) };
  const grant = { model, llm, findingId: "f", reportVersion: "v", budgetMicros: 100000 };
  let active = true;
  const authorize = async () => active ? grant : undefined;
  await expect(prepareFeedbackAnalysis(job, "other", sealing, journal, authorize)).rejects.toThrow();
  const { costInputPerMTok: _price, ...unpriced } = model;
  expect(await prepareFeedbackAnalysis(job, "default", sealing, journal,
    async () => ({ ...grant, model: unpriced }))).toBe("unpriced_model");
  const plan = await prepareFeedbackAnalysis(job, "default", sealing, journal, authorize);
  if (typeof plan === "string") throw new Error(plan);
  active = false;
  expect(await plan.execute(new AbortController().signal)).toMatchObject({ assessment: { state: "unknown", requests: 0 } });
  expect(send).not.toHaveBeenCalled();
  active = true;
  expect(await plan.execute(new AbortController().signal)).toMatchObject({ assessment: { state: "unknown", requests: 1 }, costMicros: null });
  expect(send).toHaveBeenCalledOnce();
  expect(journal.begin).toHaveBeenCalledOnce();
});

it("queues only eligible signed mentions, journals the dedicated chain once and leaves the claim unresolved", async () => {
  const parent = resolve("build/tmp/review-quality");
  await mkdir(parent, { recursive: true });
  const baseDir = await mkdtemp(join(parent, "feedback-analysis-"));
  const path = join(baseDir, "config.yaml");
  vi.stubEnv("FEEDBACK_MOCK_TOKEN", randomBytes(8).toString("hex"));
  await writeFile(path, JSON.stringify({ workspaces,
    triggers: [{ ...trigger, review_feedback: { ...policy, analysis: { mode: "shadow", model_chain: "feedback", daily_budget_usd: 1 } } }],
    storage: { database: { kind: "sqlite", sqlite: { path: join(baseDir, "store.db") } } },
    llm: { providers: [{ id: "test", kind: "openai_compatible", base_url: "https://model.invalid/v1", api_key_env: "FEEDBACK_MOCK_TOKEN" }],
      model_catalog: { enabled: true, offline: true, cache: { backend: "memory" }, overrides: {
        "test/classify": { context_window: 16000, max_output_tokens: 1024, cost_input_per_mtok: 1, cost_output_per_mtok: 2 },
      } },
      default_model_chain: "main", model_chain: {
        main: [{ provider: "test", model: "main", role: "heavy" }],
        feedback: [{ provider: "test", model: "classify", role: "any" }],
      } },
  }));
  const loaded = await loadConfigDocumentFile(path);
  const entry = cases[2]!;
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ model: "classify",
    choices: [{ message: { role: "assistant", content: JSON.stringify({ items: labels(entry) }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
  }));
  vi.stubGlobal("fetch", send);
  const options = await bootstrapServerApp({ config: loaded.config, baseDir, baseSystemPrompt: "test",
    configDocument: { document: loaded.document, digest: loaded.digest } });
  try {
    const app = createServerApp(options);
    const db = options.store!;
    if (db.kind !== "sqlite") throw new Error("expected SQLite");
    const store = createReviewFeedbackStore(db, "default");
    const deliver = async (id: number, text: string, action = "created") => {
      const raw = JSON.stringify({ action, repository: { id: 4, full_name: "org/example" }, sender: { id: 2 }, issue: { number: 11 },
        comment: { id, user: { id: 2 }, body: "@aicr " + reference + " " + text, updated_at: "2026-01-01T00:00:00Z" } });
      const signature = createHmac("sha256", "test-only").update(raw).digest("hex");
      const response = await app.request("/webhooks/github", { method: "POST", body: raw, headers: {
        "x-github-event": "issue_comment", "x-hub-signature-256": "sha256=" + signature, "content-type": "application/json",
      } });
      expect(response.status).toBe(202);
    };
    await deliver(10, "Unbound claim");
    const { scope } = db.sqlite.prepare("SELECT scope FROM review_feedback_events").get() as { scope: string };
    const report = "b".repeat(64);
    await store.reserve(scope, report, [{ reference, findingId: "a".repeat(64), fingerprint: "c".repeat(64) }]);
    await store.confirm(scope, report, "777");
    let id = 11;
    for (const row of cases.filter(row => row.skip)) await deliver(id++, row.text);
    for (const text of ["needs_review", "xapp-test-token", "a".repeat(4097), "body\n> quote"]) await deliver(id++, text);
    const jobs = () => db.sqlite.prepare("SELECT state,source_json,assessment_json FROM feedback_analysis_jobs").all() as {
      state: string; source_json: string | null; assessment_json: string;
    }[];
    expect(jobs()).toHaveLength(0);
    await deliver(99, entry.text);
    await deliver(99, entry.text);
    expect(JSON.stringify(jobs())).not.toContain(entry.text);
    await vi.waitFor(() => expect(jobs()).toMatchObject([{ state: "settled", source_json: null }]), { timeout: 8000 });
    expect(JSON.parse(jobs()[0]!.assessment_json)).toMatchObject({ state: "suggested", requests: 1, items: labels(entry) });
    expect(send).toHaveBeenCalledOnce();
    const body = JSON.parse(String(send.mock.calls[0]![1].body));
    expect(body.model).toBe("classify");
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.messages).toHaveLength(2);
    expect(JSON.parse(body.messages[1].content)).toEqual({ targetRef: "t1", text: entry.text });
    expect(db.sqlite.prepare("SELECT phase FROM review_model_requests").all()).toEqual([{ phase: "feedback_analysis" }]);
    const read = () => options.readReviewFeedback!({ triggerName: "git", workspaceId: "ws", repositoryId: "4", pullNumber: 11 });
    const rows = await read();
    expect(JSON.stringify(rows)).not.toContain(entry.text);
    const before = reviewFeedbackQueue(rows);
    expect(before.some(row => row.reasons.includes("needs_review"))).toBe(true);
    await deliver(99, "", "deleted");
    expect(reviewFeedbackQueue(await read())).toHaveLength(before.length - 1);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await closeServerApp(options);
    vi.unstubAllGlobals();
  }
});
