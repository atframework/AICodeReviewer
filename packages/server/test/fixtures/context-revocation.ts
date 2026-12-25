import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { BillionContextTool } from "@aicr/plugin-context-billion-context";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { ContextBackend } from "@aicr/plugin-sdk/context";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { expect } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../../src/index.js";

function makeRepo(repo: string) {
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "AICR fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "target.ts"), "export const timeout = 30;\n");
  writeFileSync(join(repo, "large.ts"), Array.from({ length: 400 }, (_, index) =>
    `export const row_${index} = ${JSON.stringify("fixture context source ".repeat(8))};`).join("\n"));
  git("add", ".");
  git("commit", "-m", "fixture base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "target.ts"), "export const timeout = 3;\n");
  git("commit", "-am", "review the timeout");
  return { base, head: git("rev-parse", "HEAD") };
}

export async function verifyBillionContextFlow(backend: "sqlite" | "postgres", mode: "revocation" | "proposal" | "rejected-proposal" = "revocation") {
  const explicitProposal = mode !== "revocation";
  const dir = resolve("build/tmp");
  mkdirSync(dir, { recursive: true });
  const root = mkdtempSync(join(dir, "p17-context-revocation-"));
  const repo = join(root, "repo");
  const workspace = `context-${randomUUID()}`;
  const token = randomUUID();
  const admin = randomUUID();
  const summary = "Pinned fixture context summarizes completed reads and the current timeout check.";
  let platform: PluginPlatformServerHandle | undefined;
  let reads = 0;
  let modelSends = 0;
  let sentAtRevocation: number | undefined;
  let searchWasAvailable = false;
  let proposalRequests = 0;
  let summaryRequests = 0;
  const outcomes: string[] = [];
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    modelSends++;
    if (!request.tools?.length) summaryRequests++;
    let tool: { name: string; arguments: string } | undefined;
    if (request.tools?.length) {
      if (reads < (mode === "proposal" ? 9 : 6)) {
        const startLine = 40 * reads++ + 1;
        tool = { name: BuiltinTool.FetchMoreContext, arguments: JSON.stringify({ path: "large.ts", startLine, endLine: startLine + 39 }) };
      } else if (explicitProposal) {
        const hasSummary = request.messages.some(({ content }) => typeof content === "string" && content.includes(summary));
        if (proposalRequests > 0) {
          const result = request.messages.filter(({ role }) => role === "tool").at(-1)?.content;
          if (typeof result === "string") outcomes.push(result);
        }
        if (proposalRequests === 0 || (hasSummary && proposalRequests === 1)) {
          proposalRequests++;
          tool = { name: BillionContextTool.Compress, arguments: "{}" };
        }
      } else if (sentAtRevocation === undefined && request.messages.some(({ content }) => typeof content === "string" && content.includes(summary))) {
        searchWasAvailable = request.tools.some(({ function: method }) => method.name === BillionContextTool.Search);
        platform?.pluginHost.revokeAuthorization({ workspaceId: workspace, reason: "fixture_revocation" });
        sentAtRevocation = modelSends;
        tool = { name: BillionContextTool.Search, arguments: JSON.stringify({ query: "fixture context" }) };
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `fixture-${modelSends}`, choices: [{
      finish_reason: tool ? "tool_calls" : "stop",
      message: { content: request.tools?.length ? "Done" : summary,
        ...(tool ? { tool_calls: [{ id: `tool-${modelSends}`, type: "function", function: tool }] } : {}) },
    }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }));
  });
  try {
    const targetRef = makeRepo(repo);
    await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
    const config = parsePluginPlatformConfig(`plugin_platform:\n  schema_version: "1.0.0"\n  storage:\n    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}\n  defaults: {}`);
    config.plugin_platform.workspaces[workspace] = {
      git_repositories: { project: repo }, engine: { session_context_plugin: ContextBackend.BillionContext },
      context: { compaction: { auto: !explicitProposal, trigger_tokens: explicitProposal ? 24_000 : 1_000 } },
    };
    platform = await createPluginPlatformServer({ platformConfig: config, dataDir: join(root, "data"), postgresNamespace: workspace,
      modelEndpoint: { baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, apiKey: "fixture" },
      auth: { users: [], apiTokens: [
        { tokenId: "fixture", tokenSha256: hashApiToken(token), audience: "machine-api", scopes: ["review:create", "review:read"], workspaces: [workspace] },
        { tokenId: "audit", tokenSha256: hashApiToken(admin), audience: "admin-api", scopes: ["review:read"], workspaces: [workspace] },
      ] },
    });
    const url = `${platform.url}/api/reviews`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-aicr-workspace": workspace };
    const accepted = await fetch(url, { method: "POST", headers, body: JSON.stringify({ targetRef,
      intent: { sourceInstanceId: "fixture", sourceEventId: workspace, repositoryId: "project", targetKind: "commit", targetId: "1", action: "review" },
    }) });
    expect(accepted.status).toBe(202);
    const { runId } = await accepted.json() as { runId: string };
    if (explicitProposal) {
      await expect.poll(async () => {
        const response = await fetch(`${url}/${runId}`, { headers });
        const { run } = await response.json() as { run: { status: string; errorCode?: string } };
        if (run.status === "failed") throw Error(run.errorCode);
        return run.status;
      }, { timeout: 15_000 }).toBe("completed");
      const history = `${platform.url}/api/admin/runs/${runId}`;
      const adminHeaders = { ...headers, authorization: `Bearer ${admin}` };
      const { events } = await (await fetch(`${history}/timeline`, { headers: adminHeaders })).json() as {
        events: { type: string; bodyRef?: string }[];
      };
      const phases = await Promise.all(events.filter(({ type }) => type.startsWith("context.compaction")).map(async ({ type, bodyRef }) => ({
        type, ...(bodyRef ? { details: await (await fetch(`${history}/content/${bodyRef}`, { headers: adminHeaders })).json() as object } : {}),
      })));
      if (mode === "rejected-proposal") {
        expect(summaryRequests, JSON.stringify(phases)).toBe(0);
        expect(phases).toContainEqual(expect.objectContaining({ type: "context.compaction_rejected" }));
        expect(outcomes.map((value) => JSON.parse(value))).toEqual([{ state: "requested" }]);
        return;
      }
      expect(summaryRequests, JSON.stringify(phases)).toBe(1);
      expect(phases).toContainEqual(expect.objectContaining({ type: "context.compaction_committed" }));
      expect(outcomes.map((value) => JSON.parse(value))).toEqual([{ state: "requested" }, { state: "unavailable" }]);
      expect(proposalRequests).toBe(2);
      return;
    }
    await expect.poll(async () => {
      const response = await fetch(`${url}/${runId}`, { headers });
      const body = await response.json() as { run: { status: string; errorCode?: string }; deliveries: unknown[] };
      return body.run.status === "failed" ? { errorCode: body.run.errorCode, deliveries: body.deliveries } : undefined;
    }, { timeout: 15_000 }).toEqual({ errorCode: "denied:errors.review_context_source_revoked", deliveries: [] });
    expect(searchWasAvailable).toBe(true);
    expect(sentAtRevocation).toBeDefined();
    expect(modelSends).toBe(sentAtRevocation);
  } finally {
    await platform?.stop();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

