import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { expect } from "vitest";

import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../../src/index.js";

export async function verifyNativeCodeSearch(backend: "sqlite" | "postgres", executable: string) {
  const tmp = resolve("build/tmp");
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, "c02-tgrep-review-"));
  const repo = join(root, "repo");
  const native = join(root, process.platform === "win32" ? "tgrep.exe" : "tgrep");
  const workspace = `tgrep-${randomUUID()}`;
  const token = randomUUID();
  const searches = [
    { query: "[fixture]" },
    { query: "[fixture]", pathPrefix: "search" },
    { query: "excluded token" },
    { query: "[fixture]", cursor: "0" },
    { query: "[fixture]", pathPrefix: "search/pinned.ts" },
  ];
  const results = new Map<string, unknown>();
  let platform: PluginPlatformServerHandle | undefined;
  let sends = 0;
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: { role: string; tool_call_id?: string; content: string }[];
    };
    for (const message of request.messages) {
      if (message.role === "tool" && message.tool_call_id?.startsWith("search-")) {
        try { results.set(message.tool_call_id, JSON.parse(message.content)); }
        catch { results.set(message.tool_call_id, message.content); }
      }
    }
    const search = searches[sends++];
    if (sends === searches.length) renameSync(native, `${native}.unavailable`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `search-fixture-${sends}`, choices: [{
      finish_reason: search ? "tool_calls" : "stop",
      message: { content: search ? "" : "Pinned search proof complete.",
        ...(search ? { tool_calls: [{ id: `search-${sends}`, type: "function",
          function: { name: BuiltinTool.SearchCode, arguments: JSON.stringify(search) } }] } : {}),
      },
    }], usage: { prompt_tokens: 25, completion_tokens: 5, total_tokens: 30 } }));
  });

  try {
    copyFileSync(resolve(executable), native);
    mkdirSync(join(repo, "search"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "AICR fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, ".gitattributes"), "search/excluded.ts export-ignore\n");
    writeFileSync(join(repo, "search", "pinned.ts"), "before\n");
    writeFileSync(join(repo, "search", "excluded.ts"), "excluded token; [fixture]\n");
    git("add", ".");
    git("commit", "-m", "fixed search base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "search", "pinned.ts"), "committed text; [FiXtUrE]\n");
    git("commit", "-am", "fixed search head");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "search", "pinned.ts"), "dirty worktree; [fixture]\n");
    await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
    const config = parsePluginPlatformConfig(`plugin_platform:\n  schema_version: "1.0.0"\n  storage:\n    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}\n  defaults: {}`);
    config.plugin_platform.host.tgrep_executable = native;
    config.plugin_platform.workspaces[workspace] = { git_repositories: { project: repo } };
    const dataDir = join(root, "data");
    platform = await createPluginPlatformServer({ dataDir, platformConfig: config, postgresNamespace: workspace,
      modelEndpoint: { baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, apiKey: "fixture" },
      auth: { users: [], apiTokens: [{ tokenId: "fixture", tokenSha256: hashApiToken(token), audience: "machine-api",
        workspaces: [workspace], scopes: ["review:create", "review:read"] }] },
    });
    const url = `${platform.url}/api/reviews`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-aicr-workspace": workspace };
    const submitted = await fetch(url, { method: "POST", headers, body: JSON.stringify({
      intent: { sourceInstanceId: "fixture", sourceEventId: workspace, repositoryId: "project", targetKind: "commit", targetId: "search", action: "review" },
      targetRef: { base, head },
    }) });
    expect(submitted.status).toBe(202);
    const { runId } = await submitted.json() as { runId: string };
    await expect.poll(async () => {
      const { run } = await (await fetch(`${url}/${runId}`, { headers })).json() as { run: { status: string; errorCode?: string } };
      if (run.status === "failed") throw Error(run.errorCode);
      return run.status;
    }, { timeout: 15_000 }).toBe("completed");
    const pinned = { path: "search/pinned.ts", line: 1, preview: "committed text; [FiXtUrE]" };
    const excluded = { path: "search/excluded.ts", line: 1, preview: "excluded token; [fixture]" };
    for (const id of ["search-1", "search-2"]) {
      expect(results.get(id)).toMatchObject({ revision: head, backend: "tgrep", hits: [pinned], nextCursor: "0", truncated: true });
    }
    expect(results.get("search-3")).toMatchObject({ revision: head, backend: "vcs", hits: [excluded], truncated: false });
    expect(results.get("search-4")).toMatchObject({ revision: head, backend: "vcs", hits: [excluded, pinned], truncated: false });
    expect(results.get("search-5")).toMatchObject({ revision: head, backend: "vcs", hits: [pinned], truncated: false });
    const cache = join(dataDir, "search", "tgrep");
    const scope = readdirSync(cache).filter((name) => name.startsWith(workspace));
    expect(scope).toHaveLength(1);
    expect(readdirSync(join(cache, scope[0]!)).filter((name) => name.startsWith("aicr-tgrep-"))).toHaveLength(1);
    expect(sends).toBe(6);
  } finally {
    await platform?.stop();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}
