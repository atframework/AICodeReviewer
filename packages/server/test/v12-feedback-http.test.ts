import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { AdminFeedbackView, DiagramFeedbackItem, DiagramFeedbackView } from "@aicr/plugin-sdk/browser";
import { reportAnchor } from "@aicr/plugin-sdk/contracts/output";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

const workspace = "feedback-team";
const repositoryId = "org/payments";
const app = "review-bot";
const token = randomUUID();
const key = randomBytes(32);
const encryptKey = key.toString("base64").replace(/=+$/u, "");
const gitlabToken = "whsec_" + key.toString("base64");
const forge = ["github", "gitea", "gitlab"] as const;
const platforms = [...forge, "feishu", "wecom"] as const;
type Provider = typeof platforms[number];
const secret = "ghp_" + "x".repeat(32);

function gitFixture(dir: string) {
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Feedback test");
  git("config", "user.email", "test@example.invalid");
  const commit = (value: string) => {
    writeFileSync(join(cwd, "state.ts"), "export const state = " + value + ";\n");
    git("add", "state.ts");
    git("commit", "-m", value);
    return git("rev-parse", "HEAD");
  };
  return { repo: cwd, base: commit("true"), head: commit("false") };
}

function callback(provider: Provider, payload: object, eventId: string, forged = false) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-aicr-actor": "forged" };
  let path = "/webhooks/" + workspace + "/" + provider;
  let body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  if (provider === "github" || provider === "gitea") {
    const mac = createHmac("sha256", token).update(body).digest("hex");
    headers["x-" + provider + "-event"] = "issue_comment";
    headers["x-" + provider + "-delivery"] = eventId;
    if (provider === "github") {
      path = "/webhooks/github";
      headers["x-hub-signature-256"] = "sha256=" + mac;
    } else headers["x-gitea-signature"] = mac;
  } else if (provider === "gitlab") {
    headers["x-gitlab-event"] = "Note Hook";
    headers["webhook-id"] = eventId;
    headers["webhook-timestamp"] = timestamp;
    headers["webhook-signature"] = "v1," + createHmac("sha256", key).update([eventId, timestamp, body].join(".")).digest("base64");
  } else if (provider === "feishu") {
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey).digest(), iv);
    body = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(body), cipher.final()]).toString("base64") });
    headers["x-lark-request-timestamp"] = timestamp;
    headers["x-lark-request-nonce"] = nonce;
    headers["x-lark-signature"] = createHash("sha256").update(timestamp + nonce + encryptKey + body).digest("hex");
  } else {
    const message = Buffer.from(body);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    const data = Buffer.concat([randomBytes(16), length, message]);
    const padding = 32 - data.length % 32;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const encrypt = Buffer.concat([cipher.update(data), cipher.update(Buffer.alloc(padding, padding)), cipher.final()]).toString("base64");
    const mac = createHash("sha1").update([token, timestamp, nonce, encrypt].sort().join("")).digest("hex");
    path += "?" + new URLSearchParams({ msg_signature: forged ? "a".repeat(40) : mac, timestamp, nonce });
    body = JSON.stringify({ encrypt });
  }
  return { path, headers, body: forged ? body + " " : body };
}

it("routes five verified callbacks through local HTTP, the background classifier and guarded review API", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "feedback-http-"));
  const { repo, base, head } = gitFixture(dir);
  const output = new Map<string, string>();
  const classifierRequests: string[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const route = req.url!.split("/")[1]!;
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      const authorized = route === "gitlab" ? req.headers["private-token"] === token :
        req.headers.authorization === (route === "gitea" ? "token " : "Bearer ") + token;
      if (!authorized) { res.writeHead(401).end(); return; }
      const user = { id: 27, login: "alice", type: "User" };
      if (req.url === "/github/user/27") res.end(JSON.stringify(user));
      else if (req.url === "/gitea/users/search?uid=27") res.end(JSON.stringify({ data: [user] }));
      else if (req.url === "/gitlab/projects/org%2Fpayments/members/all/27") res.end(JSON.stringify({ id: 27, state: "active", access_level: 30 }));
      else if (req.url === "/gitlab/users/27") res.end(JSON.stringify({ id: 27, state: "active", bot: false }));
      else if (/^\/(github|gitea)\/repos\/org\/payments\/collaborators\/alice\/permission$/u.test(req.url!)) {
        res.end(JSON.stringify({ permission: "write", user }));
      } else res.writeHead(404).end();
      return;
    }
    if (platforms.some((provider) => provider === route)) {
      output.set(route, raw);
      if (route === "wecom") res.end(JSON.stringify({ errcode: 0, msgid: "wx-parent", aibotid: app, chatid: "wx-chat" }));
      else if (route === "feishu") res.end(JSON.stringify({ code: 0, data: { message_id: "fs-parent", chat_id: "fs-chat",
        sender: { sender_type: "app", id: app } } }));
      else res.writeHead(201).end(JSON.stringify({ id: 55 }));
      return;
    }
    const request = JSON.parse(raw);
    const classify = request.model === "classify-fixture";
    if (classify) classifierRequests.push(raw);
    const count = request.messages.filter((message: { role: string }) => message.role === "tool").length;
    const done = count > 1;
    const content = classify ? JSON.stringify({ category: "confirmed", confidence: raw.includes("uncertain") ? 0.3 : 0.95,
      reason: "feedback evidence" }) : done ? "reviewed" : "";
    const tool_calls = count === 0 ? [
      { id: "read", type: "function", function: { name: "aicr.get_review_context", arguments: "{}" } },
    ] : [
      { id: "finding", type: "function", function: { name: "aicr.report_problem", arguments: JSON.stringify({
        file: "state.ts", line: 1, title: "State changed", description: "Initial state changed", severity: "medium",
        impact: { nodes: [{ id: "a", kind: "function", label: "init" }, { id: "b", kind: "data", label: "state" }],
          edges: [{ id: "assignment", from: "a", to: "b", kind: "write", evidence: { side: "head", file: "state.ts", line: 1 } }],
          risk: "assignment" },
      }) } },
      { id: "summary", type: "function", function: { name: "aicr.publish_summary", arguments: JSON.stringify({ summary: "one finding" }) } },
    ];
    res.end(JSON.stringify({
      id: randomUUID(), model: request.model,
      choices: [{ finish_reason: content ? "stop" : "tool_calls", message: { content, ...(!content ? { tool_calls } : {}) } }],
      // Provide a formal review budget for the five background decisions.
      usage: { prompt_tokens: classify ? 50 : 40_000, completion_tokens: 40, total_tokens: classify ? 90 : 40_040 },
    }));
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  const endpoint = "http://127.0.0.1:" + (receiver.address() as { port: number }).port;
  const testEnv: Record<string, string> = {
    AICR_FB_TOKEN: token, AICR_FB_ENCRYPT: encryptKey, AICR_FB_SIGNING: gitlabToken,
    AICR_FB_FEISHU_URL: endpoint + "/feishu", AICR_FB_WECOM_URL: endpoint + "/wecom",
  };
  const oldEnv = new Map(Object.keys(testEnv).map((name) => [name, process.env[name]]));
  Object.assign(process.env, testEnv);
  let server: Awaited<ReturnType<typeof createPluginPlatformServer>> | undefined;
  try {
    const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", storage: { backend: "sqlite" }, review_workers: 1,
      defaults: {
        model_chain: { primary: "review-fixture" }, background_budget: { zero_review_extra_allowance_micros: 1_000_000 },
        feedback: {
          classification_chain: "classify-fixture", confidence_threshold: 0.8,
          application_ids: Object.fromEntries(platforms.map((name) => [name, app])),
          tenant_ids: { feishu: "tenant", wecom: app },
        },
      },
      workspaces: {
        [workspace]: {
          git_repositories: { [repositoryId]: repo },
          webhooks: platforms.map((provider) => ({
            provider, secret_env: provider === "gitlab" ? "AICR_FB_SIGNING" : "AICR_FB_TOKEN", repositories: [repositoryId],
            ...(provider === "feishu" || provider === "wecom" ? { encrypt_key_env: "AICR_FB_ENCRYPT" } : {}),
          })),
          outputs: { channels: platforms.map((name) => ({
            id: name, plugin_id: "@aicr/plugin-integration-" + name, enabled: true, allow_private_network: true,
            ...(name === "wecom" && { diagram: { max_messages: 1 } }),
            ...(name === "feishu" || name === "wecom" ? { webhook_url_env: "AICR_FB_" + name.toUpperCase() + "_URL" }
              : { repository_id: repositoryId, endpoint: endpoint + "/" + name, token_env: "AICR_FB_TOKEN" }),
          })) },
        },
        outside: {},
      },
    } }));
    const machine = randomUUID(), admin = randomUUID(), viewer = randomUUID(), platform = randomUUID();
    server = await createPluginPlatformServer({
      dataDir: join(dir, "data"), platformConfig: config, modelEndpoint: { baseUrl: endpoint, apiKey: "fixture" },
      auth: { users: [], apiTokens: [
        { tokenId: "machine", tokenSha256: hashApiToken(machine), audience: "machine-api", scopes: ["review:create", "review:read"], workspaces: [workspace] },
        { tokenId: "admin", tokenSha256: hashApiToken(admin), audience: "admin-api", scopes: ["workspace_admin"], workspaces: [workspace] },
        { tokenId: "platform", tokenSha256: hashApiToken(platform), audience: "admin-api", scopes: ["platform_admin"], workspaces: [workspace] },
        { tokenId: "viewer", tokenSha256: hashApiToken(viewer), audience: "admin-api", scopes: ["workspace_viewer"], workspaces: [workspace] },
      ] },
    });
    const { url } = server;
    const auth = (value: string) => ({ authorization: "Bearer " + value, "x-aicr-workspace": workspace, "content-type": "application/json" });
    const review = await fetch(url + "/api/reviews", { method: "POST", headers: auth(machine), body: JSON.stringify({
      intent: { sourceInstanceId: "test", sourceEventId: "pr", repositoryId, targetKind: "pull_request", targetId: "8", action: "review" },
      targetRef: { base, head },
    }) });
    expect(review.status, await review.clone().text()).toBe(202);
    const { runId } = await review.json() as { runId: string };
    await expect.poll(async () => {
      const response = await fetch(url + "/api/reviews/" + runId, { headers: auth(machine) });
      const { run, deliveries } = await response.json() as {
        run: { status: string; errorCode?: string; report?: { findings: unknown[] } }; deliveries: { state: string }[];
      };
      return [run.status, run.errorCode, run.report?.findings.length, deliveries.filter((d) => d.state === "confirmed").length];
    }, { timeout: 10_000 }).toEqual(["completed", undefined, 1, 5]);
    const anchor = reportAnchor("rpt-" + runId);
    expect(output.size).toBe(5);
    for (const raw of output.values()) expect(raw).toContain(anchor);
    const post = (provider: Provider, payload: object, forged = false) => {
      const { path, headers, body } = callback(provider, payload, randomUUID(), forged);
      return fetch(url + path, { method: "POST", headers, body });
    };
    const comment = (id: number, user = 27) => ({
      repository: { full_name: repositoryId }, sender: { id: user }, issue: { number: 8, pull_request: {} },
      action: "created", comment: { id, body: "@review-bot 确实如此 " + secret, user: { id: user } },
    });
    const events = {
      github: comment(17), gitea: comment(18),
      gitlab: { object_kind: "note", project: { path_with_namespace: repositoryId }, user: { id: 27 },
        merge_request: { iid: 8, last_commit: { id: head } },
        object_attributes: { id: 77, noteable_type: "MergeRequest", author_id: 27, action: "create", note: "@review-bot correct" } },
      feishu: {
        header: { event_type: "im.message.receive_v1", token, app_id: app, event_id: "event-inbound", tenant_key: "tenant" },
        event: { sender: { sender_type: "user", sender_id: { open_id: "27" } },
          message: { message_id: "fs-reply", chat_id: "fs-chat", parent_id: "fs-parent", message_type: "text",
            content: JSON.stringify({ text: "review uncertain" }) } },
      },
      wecom: { msgid: "wx-reply", msgtype: "text", aibotid: app, chatid: "wx-chat", from: { userid: "27" },
        text: { content: "review 确实是这样" }, quote: { msgid: "wx-parent" } },
    };
    const access = url + "/api/admin/feedback/access?workspace=" + workspace;
    expect((await fetch(access, { headers: auth(viewer) })).status).toBe(403);
    for (const imProvider of ["feishu", "wecom"] as const) {
      const challenge = (actor: string) => fetch(access, { method: "POST", headers: auth(actor),
        body: JSON.stringify({ action: "challenge", provider: "github", repositoryId, externalId: "27", imProvider,
          imExternalId: "27", tenantId: imProvider === "feishu" ? "tenant" : app }) });
      expect((await challenge(admin)).status).toBe(403);
      const response = await challenge(platform);
      expect(response.status, await response.clone().text()).toBe(200);
      const { imCode, vcsCode } = await response.json() as { imCode: string; vcsCode: string };
      const vcs = comment(imProvider === "feishu" ? 500 : 501);
      vcs.comment.body = "@review-bot " + vcsCode;
      expect((await post("github", vcs)).status).toBe(202);
      if (imProvider === "feishu") {
        const callback = structuredClone(events.feishu);
        callback.header.event_id = "bind-event";
        callback.event.message.message_id = "bind-fs";
        callback.event.message.content = JSON.stringify({ text: imCode });
        expect((await post(imProvider, callback)).status).toBe(200);
      } else {
        expect((await post(imProvider, { ...events.wecom, msgid: "bind-wx", text: { content: imCode } })).status).toBe(200);
      }
    }
    const permissions = await (await fetch(access, { headers: auth(platform) })).json() as {
      bindings: unknown[]; applications: { verifiedDelivery: boolean }[]; legacy: unknown[];
    };
    expect(permissions.bindings).toHaveLength(2);
    expect(permissions.applications.filter((app) => app.verifiedDelivery)).toHaveLength(5);
    expect(permissions.legacy).toHaveLength(0);
    for (const provider of platforms) {
      expect((await post(provider, events[provider], true)).status, provider).toBe(401);
      const received = await post(provider, events[provider]);
      expect(received.status, provider + " " + await received.text()).toBe(provider === "wecom" || provider === "feishu" ? 200 : 202);
    }
    expect((await post("github", events.github)).status).toBe(200);
    const unauthorized = await post("github", comment(88, 999));
    expect(unauthorized.status, await unauthorized.text()).toBe(202);
    const feedback = url + "/api/admin/feedback";
    expect((await fetch(feedback + "?workspace=outside", { headers: auth(admin) })).status).toBe(403);
    const list = async () => {
      const response = await fetch(feedback, { headers: auth(admin) });
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json() as AdminFeedbackView;
    };
    await expect.poll(async () => (await list()).items.map((i) => i.status).sort(), { timeout: 5_000 })
      .toEqual(["classified", "classified", "classified", "classified", "needs_review", "unauthorized"]);
    const result = await list();
    expect(result.summary).toMatchObject({ sampleSize: 1, confirmed: 1, withFeedback: 1, needsReview: 1 });
    expect(classifierRequests).toHaveLength(5);
    expect(classifierRequests.join("")).not.toContain(secret);
    const pending = result.items.find((i) => i.status === "needs_review")!;
    const approve = (value: string) => fetch(feedback + "/" + pending.id + "/review", {
      method: "POST", headers: auth(value), body: JSON.stringify({ expectedVersion: pending.version, action: "correct", category: "false_positive" }),
    });
    expect((await approve(viewer)).status).toBe(403);
    expect((await approve(admin)).status).toBe(200);
    expect((await approve(admin)).status).toBe(409);
    expect((await list()).summary).toMatchObject({ disputed: 1, confirmed: 0, sampleSize: 0, needsReview: 0 });
    const recall = await post("feishu", {
      header: { ...events.feishu.header, event_id: "recall", event_type: "im.message.recalled_v1" },
      event: { message_id: "fs-reply", chat_id: "fs-chat", recall_time: String(Date.now()) },
    });
    expect(recall.status).toBe(200);
    expect((await list()).summary).toMatchObject({ disputed: 0, confirmed: 1, sampleSize: 1 });
    expect((await list()).summary.classificationCalls).toBe(5);
    expect(classifierRequests).toHaveLength(5);

    // Use real signed replies and the original main receipt of this run.
    const diagram = feedback + "/diagram";
    const marker = comment(91);
    marker.comment.body = "@review-bot 图示有误 #1 赋值位置有误 " + secret;
    expect((await post("github", marker)).status).toBe(202);
    const fs = structuredClone(events.feishu);
    fs.header.event_id = "diagram";
    fs.event.message.message_id = "diagram-fs";
    fs.event.message.content = JSON.stringify({ text: "关系不完整 整图" });
    expect((await post("feishu", fs)).status).toBe(200);
    const page = async () => {
      const response = await fetch(diagram + "?runId=" + runId, { headers: auth(admin) });
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json() as DiagramFeedbackView;
    };
    const diagrams = await page();
    expect(diagrams.summary).toMatchObject({ active: 2, pending: 2, diagrams: 1 });
    expect(JSON.stringify(diagrams)).not.toContain(secret);
    const github = diagrams.items.find((item) => item.provider === "github")!;
    expect(github).toMatchObject({ runId, reportId: "rpt-" + runId, format: "mermaid" });
    const submit = (actor: string) => fetch(diagram, { method: "POST", headers: auth(actor), body: JSON.stringify({
      runId, reportId: github.reportId, digest: github.digest, findingId: github.findingId, elementId: "assignment",
      requestId: randomUUID(), category: "incomplete", text: "check transition",
    }) });
    expect((await submit(viewer)).status).toBe(403);
    const created = await submit(admin);
    expect(created.status, await created.clone().text()).toBe(200);
    const local = await created.json() as DiagramFeedbackItem;
    const resolveDiagram = (actor: string) => fetch(diagram + "/" + local.id + "/review", { method: "POST", headers: auth(actor),
      body: JSON.stringify({ id: local.id, expectedVersion: local.version, action: "confirm", scope: "relation", reason: "checked" }) });
    expect((await resolveDiagram(viewer)).status).toBe(403);
    expect((await resolveDiagram(admin)).status).toBe(200);
    expect((await resolveDiagram(admin)).status).toBe(409);
    expect((await page()).summary).toMatchObject({ active: 3, confirmed: 1 });
    expect((await list()).summary).toMatchObject({ confirmed: 1, sampleSize: 1, classificationCalls: 5 });
    expect(classifierRequests).toHaveLength(5);
  } finally {
    await server?.stop();
    await new Promise<void>((done) => receiver.close(() => done()));
    for (const [name, value] of oldEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
