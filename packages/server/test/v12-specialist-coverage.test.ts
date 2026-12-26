import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { ReviewPlan } from "@aicr/plugin-sdk/contracts/routing";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

interface Request {
  model: string;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string; description: string } }[];
}
interface Result {
  run: {
    status: string;
    errorCode?: string;
    routing?: { highRisks: string[] };
    plan: ReviewPlan;
    report?: { summary: string; totalInputTokens: number; totalOutputTokens: number; totalCostMicros: number };
  };
  deliveries: { state: string }[];
}

const initial = ["concurrency", "compatibility", "configuration", "deployment", "performance", "reliability"];
const scenarios = ["medium", "high", "continued", "required", "partial", "blank", "empty-primary", "skip", "shadow"] as const;
const longSummary = "Independent review. ".repeat(1800);

it.each(scenarios)("checks %s coverage, charges and publication through the real SQLite review graph", async (scenario) => {
  const tmp = resolve("build/tmp");
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, "specialist-coverage-"));
  const workspace = "test";
  const repo = join(dir, "repo");
  const dynamic = scenario === "medium" || scenario === "high";
  const shadow = scenario === "shadow";
  const required = scenario === "required";
  const blank = scenario === "blank";
  const roles = dynamic ? [...initial, "recovery"] : shadow ? ["performance"] : blank ? ["reliability"] : ["configuration"];
  const requests: Request[] = [];
  const notices: string[] = [];
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader("content-type", "application/json");
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/feishu" || req.url?.startsWith("/github/")) {
      const im = req.url === "/feishu";
      notices.push(im ? payload.content.text : payload.body);
      res.end(JSON.stringify(im ? { code: 0, data: { message_id: "om-test" } } : { id: 42 }));
      return;
    }
    const body = payload as Request;
    const { model } = body;
    requests.push(body);
    const count = requests.filter((item) => item.model === model).length;
    const primary = model === "main";
    const selected = primary && (dynamic || scenario === "skip") && count === 1;
    const toolName = scenario === "skip" ? "aicr.skip" : "aicr.publish_summary";
    const decision = body.tools?.find(({ function: definition }) =>
      definition.description.startsWith("[" + toolName + "]") || definition.name === toolName);
    const structured = !primary && model !== "classifier" && !body.tools?.length;
    let content = model === "classifier" ? JSON.stringify({ complexity: scenario, risks: initial, reason: "cross-cutting" })
      : selected ? "" : structured ? JSON.stringify({ summary: "Checked", findings: [] }) : "Reviewed assigned scope.";
    let finish = selected ? "tool_calls" : "stop";
    if (blank && model === "reliability") content = "   ";
    if (primary && (scenario === "empty-primary" || scenario === "skip")) content = "   ";
    if (structured && (scenario === "continued" || shadow)) {
      content = count === 1 ? '{"summary":"' + (shadow ? "Background" : longSummary) + " overlapping"
        : 'overlapping evidence","findings":[]}';
      if (count === 1) finish = "length";
    } else if (structured && scenario === "partial") {
      content = count === 1 ? '{"summary":"unfinished' : " round " + count;
      finish = "length";
    }
    const prompt = primary && shadow ? 40_000 : 100;
    res.end(JSON.stringify({
      id: randomUUID(), model, choices: [{ finish_reason: finish, message: { content,
        ...(selected ? { tool_calls: [{ id: "select", type: "function", function: {
          name: decision?.function.name, arguments: JSON.stringify(scenario === "skip" ? { reason: "Documentation only" } : { summary: "Primary",
            additionalSpecialists: [{ roleId: "recovery", reason: "Investigate rollback", evidence: "sample.txt:1" }] }),
        } }] } : {}) } }],
      usage: { prompt_tokens: prompt, completion_tokens: 30, total_tokens: prompt + 30 },
    }));
  });
  let platform: PluginPlatformServerHandle | undefined;
  try {
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Graph test");
    git("config", "user.email", "graph@example.invalid");
    writeFileSync(join(repo, "sample.txt"), "before\n");
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "sample.txt"), required ? "changed line\n".repeat(8_000) : "after\n");
    git("commit", "-am", "change");
    const head = git("rev-parse", "HEAD");
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const endpoint = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
    const token = randomUUID(), admin = randomUUID();
    vi.stubEnv("AICR_COVERAGE_TOKEN", "fixture");
    vi.stubEnv("AICR_COVERAGE_IM", endpoint + "/feishu");
    const model_bindings = Object.fromEntries(["main", "classifier", ...roles].map((model) => [model, {
      provider: "openai_compatible", model, endpoint, workspaces: [workspace],
      input_per_mtok_micros: 1_000_000, output_per_mtok_micros: 1_000_000,
      context_window_tokens: 128_000, max_output_tokens: 32_768,
    }]));
    const role_overrides = Object.fromEntries(roles.map((id) => [id, {
      mode: shadow ? "shadow" : required ? "required" : "parallel", chain: id, ...(!dynamic ? { extra_paths: ["sample.txt"] } : {}),
    }]));
    const platformConfig = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", storage: { backend: "sqlite" }, host: { model_bindings },
      defaults: {
        language: "en", model_chain: { primary: "main" },
        ...(required ? { context: { max_input_tokens: 16_000 } } : {}),
        ...(dynamic ? { review_routing: { enabled: true, chain: "classifier",
          tier_chains: { simple: "main", medium: "main", high: "main" } } } : {}),
        specialists: { enabled_roles: roles, role_overrides, max_parallel: 8, max_per_review: 6 },
      },
      workspaces: { [workspace]: { git_repositories: { "org/repo": repo }, outputs: { channels: [
        { id: "im", plugin_id: "@aicr/plugin-integration-feishu", allow_private_network: true,
          webhook_url_env: "AICR_COVERAGE_IM", no_problem_policy: "skip" },
        { id: "vcs", plugin_id: "@aicr/plugin-integration-github", allow_private_network: true, no_problem_policy: "skip",
          endpoint: endpoint + "/github", token_env: "AICR_COVERAGE_TOKEN", repository_id: "org/repo" },
      ] } } },
    } }));
    platform = await createPluginPlatformServer({
      platformConfig, dataDir: join(dir, "state"), modelEndpoint: { baseUrl: endpoint, apiKey: "fixture" },
      auth: { users: [], apiTokens: [
        { tokenId: "api", tokenSha256: hashApiToken(token), audience: "machine-api",
          scopes: ["review:create", "review:read"], workspaces: [workspace] },
        { tokenId: "administrator", tokenSha256: hashApiToken(admin), audience: "admin-api",
          scopes: ["workspace_admin", "review:read"], workspaces: [workspace] },
      ] },
    });
    const headers = (id: string) => ({ authorization: "Bearer " + id, "x-aicr-workspace": workspace, "content-type": "application/json" });
    const url = platform.url;
    const submit = await fetch(url + "/api/reviews", { method: "POST", headers: headers(token), body: JSON.stringify({
      intent: { sourceInstanceId: "test", sourceEventId: scenario, repositoryId: "org/repo", targetKind: "pull_request",
        targetId: "5", action: "review" }, targetRef: { base, head },
    }) });
    expect(submit.status).toBe(202);
    const { runId } = await submit.json();
    const read = async () => await (await fetch(url + "/api/reviews/" + runId, { headers: headers(token) })).json() as Result;
    const details = async (path: string) => await (await fetch(url + "/api/admin/" + path, { headers: headers(admin) })).json();
    await expect.poll(async () => (await read()).run.status, { timeout: 12_000 })
      .toMatch(/^(?:completed|failed)$/u);
    const { run, deliveries } = await read();
    expect(run.status, run.errorCode).toBe(required || scenario === "empty-primary" ? "failed" : "completed");
    const { events } = await details("runs/" + runId + "/timeline") as { events: { type: string; nodeId: string; bodyRef: string }[] };
    if (scenario === "empty-primary") {
      expect(requests.filter(({ model }) => model === "main")).toHaveLength(1);
      expect(run).toMatchObject({
        errorCode: "invalid_contract:errors.review_primary_output_incomplete",
        coverageGaps: [{ nodeId: "primary", required: true, reasonCode: "errors.review_primary_output_incomplete" }],
      });
      expect(run.report).toBeUndefined();
      expect(deliveries).toEqual([]);
    } else if (scenario === "skip") {
      expect(requests.filter(({ model }) => model === "main")).toHaveLength(2);
      expect(run.report).toMatchObject({ skippedReason: "Documentation only", findings: [], totalCostMicros: 390 });
      expect(run.report!.summary).toContain("Documentation only");
    } else if (required) {
      expect(run.errorCode).toContain("review_graph_incomplete");
      expect(run.report).toBeUndefined();
      expect(deliveries).toEqual([]);
      expect(await details("runs/" + runId + "/report")).toMatchObject({
        report: null,
        coverageFailure: {
          gaps: expect.arrayContaining([expect.objectContaining({ nodeId: "spec:configuration", required: true,
            reasonCode: "errors.required_specialist_incomplete" })]),
          notice: expect.stringContaining("spec:configuration"),
        },
      });
      const event = events.find(({ type, nodeId }) => type === "node.accepted" && nodeId === "spec:configuration");
      expect(await details("runs/" + runId + "/content/" + event!.bodyRef)).toMatchObject({
        state: "failed", reason: "errors.required_specialist_incomplete",
      });
    } else if (dynamic) {
      expect(run.plan.planVersion).toBe(2);
      expect(run.plan.limitExceptions).toEqual([{ roleId: "recovery", reasonCode: "high_risk" }]);
      expect(run.routing?.highRisks).toContain("recovery");
      expect(events.filter(({ type }) => type === "plan.saved")).toHaveLength(2);
      for (const role of roles) expect(requests.filter(({ model }) => model === role), role).toHaveLength(1);
      expect(run.report).toMatchObject({ totalInputTokens: 1000, totalOutputTokens: 300, totalCostMicros: 1300 });
    } else if (shadow) {
      await expect.poll(async () => (await details("operations")).budget.backgroundSettledMicros, { timeout: 10_000 }).toBe(260);
      expect(requests.filter(({ model }) => model === "performance")).toHaveLength(2);
      expect(run.report).toMatchObject({ totalInputTokens: 40_000, totalOutputTokens: 30, totalCostMicros: 40_030 });
      expect((await read()).run.report).toEqual(run.report);
    } else if (blank) {
      expect(requests.filter(({ model }) => model === "reliability")).toHaveLength(1);
      expect(run.report).toMatchObject({ uncoveredNodes: ["spec:reliability"], findings: [],
        coverageGaps: [{ nodeId: "spec:reliability", reasonCode: "errors.specialist_output_incomplete" }],
        totalInputTokens: 200, totalOutputTokens: 60, totalCostMicros: 260 });
      expect((await details("operations")).budget.formalSettledMicros).toBe(260);
    } else {
      const sent = requests.filter(({ model }) => model === "configuration");
      const count = scenario === "continued" ? 2 : 3;
      expect(sent).toHaveLength(count);
      expect(sent[1]!.messages.at(-2)?.role).toBe("assistant");
      expect(sent[1]!.messages.at(-1)?.content).toContain("truncated");
      expect(run.report).toMatchObject({ totalInputTokens: (count + 1) * 100, totalOutputTokens: (count + 1) * 30,
        totalCostMicros: (count + 1) * 130 });
      expect((await details("operations")).budget.formalSettledMicros).toBe(run.report!.totalCostMicros);
      if (scenario === "continued") {
        expect(run.report!.summary).toContain(longSummary + " overlapping evidence");
      } else {
        expect(run.report).toMatchObject({ uncoveredNodes: ["spec:configuration"], findings: [],
          coverageGaps: [{ nodeId: "spec:configuration", reasonCode: "errors.specialist_output_incomplete" }] });
        expect(events.some(({ type }) => type === "model.incomplete")).toBe(true);
      }
    }
    if (scenario === "partial" || blank) {
      await expect.poll(async () => (await read()).deliveries.filter(({ state }) => state === "confirmed").length).toBe(2);
      expect(notices).toHaveLength(2);
      for (const notice of notices) {
        expect(notice).toContain("Review coverage is incomplete");
        expect(notice.match(/Review coverage is incomplete/gu)).toHaveLength(1);
        expect(notice).not.toMatch(/No (?:blocking )?issues found/u);
      }
    } else {
      expect(notices).toEqual([]);
    }
  } finally {
    await platform?.stop();
    gateway.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
