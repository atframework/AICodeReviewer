import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { createTestCall } from "@aicr/plugin-sdk/testing";
import { parsePluginPlatformConfig, type DailyBudgetRecord } from "@aicr/runtime";
import { describe, expect, it } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";

/**
 * P16 / T102 / T104 / T109 End-to-End Two-Version Plan Verification (agent-execution.md §两版计划对照):
 * - v1 launches M (primary), A (migration), B (recovery).
 * - B hits HTTP 429 on attempt 1, emits rich retry metadata, yields slot, retries without re-running M or A.
 * - V (verifier) discovers unverified legacy read path (`src/legacy/read.ts:2`) and triggers plan v2 adding C (`compatibility`) depending on `spec:migration`.
 * - v1 compose (D1) is skipped; v2 reuses M, A, B with explicit `reusedFrom` provenance pointing to v1!
 * - C executes, finds compatibility defect, V confirms it, D2 publishes final report including C's defect!
 * - Admin timeline exposes both v1 and v2 plans, `reusedFrom` links, and rich 429 retry metadata.
 */
async function verifyTwoVersionPlan(backend: "sqlite" | "postgres") {
  mkdirSync(resolve("build/tmp"), { recursive: true });
  const root = mkdtempSync(resolve("build/tmp/p16-two-version-"));
  const repo = join(root, "repo");
  const workspace = `p16-plan-${randomUUID()}`;
  let platform: PluginPlatformServerHandle | undefined;
  let model: Server | undefined;
  try {
    mkdirSync(join(repo, "migrations"), { recursive: true });
    mkdirSync(join(repo, "src", "legacy"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "P16 Fixture");
    git("config", "user.email", "p16@example.invalid");
    writeFileSync(join(repo, "migrations", "001_drop_col.sql"), "-- base\nSELECT 1;\n");
    writeFileSync(join(repo, "rollback.sql"), "-- rollback base\nSELECT 1;\n");
    writeFileSync(join(repo, "src", "legacy", "read.ts"), "export const oldCol = 'legacy';\nexport function readLegacy() { return oldCol; }\n");
    git("add", ".");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "migrations", "001_drop_col.sql"), "ALTER TABLE payments DROP COLUMN legacy_col;\n");
    writeFileSync(join(repo, "rollback.sql"), "-- missing column restore\nSELECT 2;\n");
    writeFileSync(join(repo, "src", "legacy", "read.ts"), "export const oldCol = 'legacy';\nexport function readLegacy(row: Record<string, unknown>) { return row['legacy_col']; }\n");
    git("commit", "-am", "Drop legacy column and update rollback");
    const head = git("rev-parse", "HEAD");

    const callCounts = { primary: 0, migration: 0, recovery: 0, verifyV1: 0, verifyV2: 0, compatibility: 0 };
    let recoveryFailedOnce = false;
    let verifierRequestedReplan = false;
    let secondPrompt = "";
    const independent = { file: "rollback.sql", line: 1, severity: "medium", title: "Missing guard", description: "Rollback has no guard" };
    const claim = (id: string) => ({ id, type: "function" as const, function: {
      name: BuiltinTool.ReportProblem, arguments: JSON.stringify(independent),
    } });

    model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: { role: string; content: string | { type: string; text?: string }[] }[];
        tools?: { function: { name: string } }[];
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      const sysText = typeof sys === "string" ? sys : JSON.stringify(sys);
      const userText = body.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
      const toolResults = body.messages.filter((m) => m.role === "tool").length;
      const hasTool = (name: string) => (body.tools ?? []).some((t) => t.function.name === name);

      const respond = (payload: { content?: string; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: randomUUID(),
          choices: [{ finish_reason: payload.tool_calls?.length ? "tool_calls" : "stop", message: { role: "assistant", content: payload.content ?? "", ...(payload.tool_calls ? { tool_calls: payload.tool_calls } : {}) } }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }));
      };

      // C: Compatibility recheck node added in v2
      if (userText.includes("src/legacy/read.ts") && userText.includes("Independently inspect")) {
        callCounts.compatibility++;
        if (toolResults === 0 && hasTool(BuiltinTool.FetchMoreContext)) {
          respond({ tool_calls: [{ id: `tc-c-read-${callCounts.compatibility}`, type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "src/legacy/read.ts", startLine: 1, endLine: 3 }) } }] });
          return;
        }
        if (toolResults === 1 && hasTool(BuiltinTool.ReportProblem)) {
          respond({ tool_calls: [{ id: `tc-c-rep-${callCounts.compatibility}`, type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "src/legacy/read.ts", line: 2, severity: "high", title: "Legacy reader still accesses dropped legacy_col", description: "readLegacy accesses dropped column legacy_col" }) } }] });
          return;
        }
        respond({ content: "Compatibility check confirmed dropped column reader." });
        return;
      }

      // Verifier V
      if (sysText.includes("Verify each candidate independently")) {
        const isV2 = userText.includes("Legacy reader still accesses dropped legacy_col");
        if (!isV2) {
          callCounts.verifyV1++;
          if (toolResults === 0) {
            respond({ tool_calls: [
              { id: "tc-v1-other", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "rollback.sql", startLine: 1, endLine: 2 }) } },
              { id: "tc-v1-1", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "migrations/001_drop_col.sql", startLine: 1, endLine: 2 }) } },
              { id: "tc-v1-2", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "src/legacy/read.ts", startLine: 1, endLine: 3 }) } },
            ] });
            return;
          }
          if (!verifierRequestedReplan && hasTool(BuiltinTool.RequestEvidenceCheck)) {
            verifierRequestedReplan = true;
            respond({ tool_calls: [
              { id: "tc-v1-replan", type: "function", function: { name: BuiltinTool.RequestEvidenceCheck, arguments: JSON.stringify({ path: "src/legacy/read.ts", line: 2, roleId: "compatibility", dependsOn: ["spec:migration"] }) } },
              claim("tc-v1-other-confirm"),
              { id: "tc-v1-confirm", type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "migrations/001_drop_col.sql", line: 1, severity: "high", title: "Drop column breaks rollback", description: "Rollback SQL does not restore legacy_col" }) } },
            ] });
            return;
          }
          respond({ content: "V1 discovered legacy read path requiring compatibility check." });
          return;
        }
        // V2 verifies both migration + new C compatibility finding
        callCounts.verifyV2++;
        secondPrompt = userText;
        if (toolResults === 0) {
          respond({ tool_calls: [
            { id: "tc-v2-1", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "migrations/001_drop_col.sql", startLine: 1, endLine: 2 }) } },
            { id: "tc-v2-2", type: "function", function: { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "src/legacy/read.ts", startLine: 1, endLine: 3 }) } },
          ] });
          return;
        }
        if (toolResults === 2) {
          respond({ tool_calls: [
            claim("tc-v2-other-confirm"),
            { id: "tc-v2-c1", type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "migrations/001_drop_col.sql", line: 1, severity: "high", title: "Drop column breaks rollback", description: "Rollback SQL does not restore legacy_col" }) } },
            { id: "tc-v2-c2", type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "src/legacy/read.ts", line: 2, severity: "high", title: "Legacy reader still accesses dropped legacy_col", description: "readLegacy accesses dropped column legacy_col" }) } },
          ] });
          return;
        }
        respond({ content: "V2 verified migration and compatibility findings." });
        return;
      }

      // Specialist B: recovery — returns HTTP 429 on first attempt!
      if (sysText.includes("Review failure recovery.")) {
        callCounts.recovery++;
        if (!recoveryFailedOnce) {
          recoveryFailedOnce = true;
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ error: { message: "rate limited" } }));
          return;
        }
        respond({ content: "Recovery checked rollback script after retry." });
        return;
      }

      // Specialist A: migration
      if (sysText.includes("Review migration safety.")) {
        callCounts.migration++;
        if (toolResults === 0) {
          respond({ tool_calls: [{ id: "tc-a-rep", type: "function", function: { name: BuiltinTool.ReportProblem, arguments: JSON.stringify({ file: "migrations/001_drop_col.sql", line: 1, severity: "high", title: "Drop column breaks rollback", description: "Rollback SQL does not restore legacy_col" }) } }] });
          return;
        }
        respond({ content: "Migration specialist inspected column drop." });
        return;
      }

      // Main M
      callCounts.primary++;
      if (!toolResults) respond({ tool_calls: [claim("tc-main-other")] });
      else respond({ content: "Main review finished." });
    });
    const listener = model;
    await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));

    const config = parsePluginPlatformConfig(`plugin_platform:
  schema_version: "1.0.0"
  storage:
    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}
  defaults:
    # The mock gateway distinguishes nodes using their English system prompts.
    language: "en"
    specialists:
      enabled_roles:
        - migration
        - recovery
        - compatibility
      max_parallel: 2
`);
    config.plugin_platform.workspaces[workspace] = { git_repositories: { payments: repo } };
    const apiToken = randomUUID();
    const adminToken = randomUUID();
    platform = await createPluginPlatformServer({
      platformConfig: config,
      dataDir: join(root, "data"),
      postgresNamespace: workspace,
      auth: {
        users: [],
        apiTokens: [
          { tokenId: "api", tokenSha256: hashApiToken(apiToken), audience: "machine-api", workspaces: [workspace], scopes: ["review:create", "review:read"] },
          { tokenId: "admin", tokenSha256: hashApiToken(adminToken), audience: "admin-api", workspaces: [workspace], scopes: ["review:read", "config:read"] },
        ],
      },
      modelEndpoint: { baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`, apiKey: "fixture" },
    });

    const apiHeaders = { authorization: `Bearer ${apiToken}`, "x-aicr-workspace": workspace, "content-type": "application/json" };
    const adminHeaders = { authorization: `Bearer ${adminToken}`, "x-aicr-workspace": workspace };
    const submit = await fetch(`${platform.url}/api/reviews`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        intent: { sourceInstanceId: "p16-test", sourceEventId: `ev-${randomUUID()}`, repositoryId: "payments", targetKind: "pr", targetId: "482", action: "review" },
        targetRef: { base, head },
      }),
    });
    expect(submit.status).toBe(202);
    const { runId } = await submit.json() as { runId: string };

    let run: { status: string; errorCode?: string; plan?: { planVersion: number; nodes: { nodeId: string; roleId: string; dependsOn: string[] }[] }; report?: { findings: { file: string; line: number; title: string }[] } } | undefined;
    await expect.poll(async () => {
      const res = await fetch(`${platform!.url}/api/reviews/${runId}`, { headers: apiHeaders });
      run = (await res.json() as { run: typeof run }).run;
      return run?.status === "failed" ? `failed:${run.errorCode}` : run?.status;
    }, { timeout: 10_000 }).toBe("completed");

    // 1. Final plan is v2 and includes added compatibility node C depending on spec:migration
    expect(run?.plan?.planVersion).toBe(2);
    const addedNode = run?.plan?.nodes.find((n) => n.roleId === "compatibility" && n.nodeId.startsWith("recheck:"));
    expect(addedNode).toBeTruthy();
    expect(addedNode?.dependsOn).toContain("spec:migration");

    // 2. Final report includes BOTH migration finding AND C's newly discovered compatibility finding!
    const titles = (run?.report?.findings ?? []).map((f) => f.title);
    expect(titles).toContain("Drop column breaks rollback");
    expect(titles).toContain("Legacy reader still accesses dropped legacy_col");

    // 3. M and A ran ONLY ONCE (reused in v2; B's 429 retry did NOT re-run M or A!)
    // The independent main finding has a pinned excerpt and still needs
    // explicit confirmation. The migration dependency must be fetched again.
    expect(secondPrompt).toContain("-- missing column restore");
    expect(secondPrompt).not.toContain("ALTER TABLE payments");
    expect(secondPrompt).not.toContain("V1 discovered legacy");
    expect(titles).toContain(independent.title);
    expect(callCounts.primary).toBe(2); // one staged finding and one final response, both in v1
    expect(callCounts.migration).toBe(2); // 1 tool call + 1 final response in v1 only
    expect(callCounts.recovery).toBe(2); // 1x 429 + 1x success in v1 only
    expect(callCounts.compatibility).toBeGreaterThanOrEqual(1);

    // 4. Inspect Admin timeline: both v1 & v2 plans saved, v1 compose D1 skipped, v2 reused M/A/B with reusedFrom provenance, rich 429 retry metadata present!
    const timelineRes = await fetch(`${platform.url}/api/admin/runs/${runId}/timeline`, { headers: adminHeaders });
    expect(timelineRes.status).toBe(200);
    const timeline = await timelineRes.json() as {
      events: { seq: number; type: string; nodeId: string; nodeState?: string; bodyRef?: string; reusedFrom?: { planVersion: number; attemptId: string } }[];
    };
    expect(timeline.events.filter((e) => e.type === "verification.evidence_reused")).toHaveLength(1);
    const planEvents = timeline.events.filter((e) => e.type === "plan.saved");
    expect(planEvents).toHaveLength(2);

    // D1 compose was NOT executed in v1; only one compose node.accepted (for v2)!
    const composeAccepted = timeline.events.filter((e) => e.type === "node.accepted" && e.nodeId === "compose");
    expect(composeAccepted).toHaveLength(1);

    // Reused nodes in v2 carry explicit `reusedFrom` provenance pointing back to v1!
    const restored = timeline.events.filter((e) => e.type === "node.restored" && e.nodeState === "reused");
    expect(restored.map((e) => e.nodeId).sort()).toEqual(["primary", "spec:migration", "spec:recovery"]);
    for (const ev of restored) {
      expect(ev.reusedFrom?.planVersion).toBe(1);
      expect(ev.reusedFrom?.attemptId).toBeTruthy();
    }

    // Rich 429 retry metadata recorded on B
    const retryEvent = timeline.events.find((e) => e.type === "model.retry_scheduled" && e.nodeId === "spec:recovery");
    expect(retryEvent?.bodyRef).toBeTruthy();
    const retryBodyRes = await fetch(`${platform.url}/api/admin/runs/${runId}/content/${encodeURIComponent(retryEvent!.bodyRef!)}`, { headers: adminHeaders });
    const retryBody = JSON.parse(await retryBodyRes.text()) as { sendId: string; httpStatus: number; costStatus: string; preRetryChecks: string[] };
    expect(retryBody.httpStatus).toBe(429);
    expect(retryBody.costStatus).toBe("not_charged");
    const ledger = await platform.storage.stateStore.scan<DailyBudgetRecord>({ collection: "background_budget" }, createTestCall());
    const rejected = ledger.items.flatMap(({ value }) => value.calls[retryBody.sendId] ?? []);
    expect(rejected).toMatchObject([{ purpose: "formal", state: "settled", settledMicros: 0 }]);
    expect(rejected[0]?.unknownCost).toBeUndefined();
    expect(retryBody.preRetryChecks).toContain("retry_only_current_node");
  } finally {
    await platform?.stop();
    if (model) await new Promise<void>((ready) => model?.close(() => ready()));
    rmSync(root, { recursive: true, force: true });
  }
}

describe("P16 Two-Version Plan (M/A/B/C/S/V/D) Dual-DB Verification", () => {
  it("SQLite: runs M/A/B (429 retry), V triggers v2 skipping D1, reuses v1 nodes with provenance, C enters final report", () => verifyTwoVersionPlan("sqlite"), 30_000);

  it.skipIf(!process.env["AICR_PG_TEST_URL"])(
    "PostgreSQL: runs M/A/B (429 retry), V triggers v2 skipping D1, reuses v1 nodes with provenance, C enters final report",
    () => verifyTwoVersionPlan("postgres"),
    30_000,
  );
});
