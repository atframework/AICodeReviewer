import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type * as DNS from "node:dns/promises";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { reportDiagram } from "@aicr/plugin-output-review-diagram";
import { digestStructured } from "@aicr/plugin-sdk";
import type { DiagramFeedbackItem } from "@aicr/plugin-sdk/contracts/diagram-feedback";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { DELIVERY_MEDIA, DIAGRAM_COLLECTION, type DeliveryRecord, type ReviewDiagram, type ReviewRunRecord } from "@aicr/review";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { listenHttp } from "../src/bootstrap/listen-http.js";
import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";
import { HOOK_ATTEMPTS, type ReviewHookAttempt } from "../src/bootstrap/result-delivery-hooks.js";
import { deployPolicy, policyId } from "./fixtures/deploy-delivery-policy.js";

vi.mock("node:dns/promises", async (original) => {
  const dns = await original<typeof DNS>();
  return { ...dns, lookup: (name: string) => name === "open.feishu.cn" ? { address: "203.0.113.100" } : dns.lookup(name) };
});

const workspace = "team";
const repositoryId = "org/project";
const root = resolve("build/tmp/review-diagram");
const evidence = { file: "charge.ts", side: "head", line: 1 };
const issue = { file: evidence.file, line: 1, severity: "high", title: "Charge is written twice", description: "Both paths write.",
  impact: { nodes: [{ id: "a", kind: "function", label: "Billing::Account.pay" }, { id: "b", kind: "data", label: "charges.order_id" }],
    edges: [{ id: "w", from: "a", to: "b", kind: "write", evidence }], risk: "w" } };
function source(dir: string) {
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  const commit = (code: string) => {
    writeFileSync(join(cwd, evidence.file), code + "\n");
    git("add", evidence.file);
    git("commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  return { commit, base: commit("function pay() {}"), head: commit("function pay() { charges.order_id = 1; }") };
}

for (const backend of ["sqlite", "postgres"]) it.skipIf(backend === "postgres" && !process.env["AICR_PG_TEST_URL"])(
  "publishes a real review, gates attachments on confirmation and tracks evidence across rounds on " + backend, async () => {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "case-"));
  const { commit, ...targetRef } = source(dir);
  const token = randomUUID();
  const admin = randomUUID();
  const uploads: Request[] = [];
  let rateLimited = false;
  let busy = true;
  const render = reportDiagram.render;
  const renderer = vi.spyOn(reportDiagram, "render").mockImplementation(async (input, call) => {
    if (input.format === "png" && busy) {
      busy = false;
      return { format: "none", reason: "busy" };
    }
    return render(input, call);
  });
  const writes: { url: string; json: Record<string, unknown> }[] = [];
  const prompts: string[] = [];
  const http = createServer(async (req, res) => {
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(chunk);
    const body = Buffer.concat(data).toString();
    const json = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (req.url!.startsWith("/im/") || req.url!.startsWith("/repos/")) {
      writes.push({ url: req.url!, json });
      res.end(JSON.stringify({ id: 47, errcode: 0, msgid: "wecom", code: 0 }));
      return;
    }
    prompts.push(body);
    const turn = json.messages.filter((m: { role: string }) => m.role === "tool").length;
    const invoke = (id: string, name: string, args: object) =>
      ({ id, type: "function", function: { name: "aicr." + name, arguments: JSON.stringify(args) } });
    const { impact: _impact, ...ordinary } = issue;
    const tools = turn === 0 ? [invoke("read", "get_review_context", {})] :
      turn === 1 ? [invoke("write", "report_problem", body.includes('"impact"') ? issue : ordinary),
        invoke("summary", "publish_summary", { summary: "One issue." })] : [];
    res.end(JSON.stringify({ id: randomUUID(), usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      choices: [{ finish_reason: tools.length ? "tool_calls" : "stop", message: tools.length ? { content: "", tool_calls: tools } : { content: "Done." } }] }));
  });
  const endpoint = "http://127.0.0.1:" + await listenHttp(http);
  let platform: PluginPlatformServerHandle | undefined;
  try {
    vi.stubEnv("AICR_TEST_REVIEW_TOKEN", "fixture");
    vi.stubEnv("AICR_FS_APP", "fixture-secret");
    const channels = ["pair", "single", "off", "fs", "card"];
    for (const name of channels) vi.stubEnv("AICR_TEST_" + name, endpoint + "/im/" + name);
    const local = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const request = new Request(url, init);
      const { hostname, pathname } = new URL(request.url);
      if (hostname === "127.0.0.1") return local(url, init);
      if (hostname !== "open.feishu.cn") throw new Error("unexpected network destination");
      if (pathname.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "mock-token", expire: 3600 });
      if (pathname.endsWith("/query")) return Response.json({ code: 0, data: { tenant: { tenant_key: "team-1" } } });
      if (pathname.endsWith("/info")) return Response.json({ code: 0, bot: { activate_status: 2 } });
      if (!pathname.endsWith("/images")) throw new Error("unexpected upload path");
      uploads.push(request);
      if (rateLimited) return Response.json({}, { status: 429, headers: { "retry-after": "2" } });
      return Response.json({ code: 0, data: { image_key: "img_v3_fixture" } });
    });
    deployPolicy(dir, [workspace]);
    const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
      schema_version: "1.0.0", defaults: {}, storage: backend === "postgres" ? { backend, connection_env: "AICR_PG_TEST_URL" } : { backend },
      workspaces: { [workspace]: { language: "en", git_repositories: { [repositoryId]: "./repo" },
        plugin_instances: { policy: { plugin_id: policyId, version: "1.0.0" } }, outputs: { channels: [
        { id: "github", plugin_id: "@aicr/plugin-integration-github", endpoint, repository_id: repositoryId,
          token_env: "AICR_TEST_REVIEW_TOKEN", allow_private_network: true },
        ...channels.map((name) => ({
          id: name, plugin_id: "@aicr/plugin-integration-" + (["fs", "card"].includes(name) ? "feishu" : "wecom"),
          webhook_url_env: "AICR_TEST_" + name, allow_private_network: true,
          ...(name === "card" && { diagram: { feishu_upload: {
            app_id: "cli_fixture", tenant_id: "team-1", app_secret_env: "AICR_FS_APP", scope: "im:resource:upload",
          } } }),
          ...(name === "single" && { diagram: { max_messages: 1, labels: "masked" } }), ...(name === "off" && { diagram: { mode: "off" } }),
        })),
      ] } } },
    } }));
    platform = await createPluginPlatformServer({
      dataDir: join(dir, "data"), configPath: join(dir, "platform.json"), platformConfig: config, postgresNamespace: "diagram-" + randomUUID(),
      modelEndpoint: { baseUrl: endpoint, apiKey: "fixture" },
      auth: { users: [], apiTokens: [{ tokenId: "diagrams", tokenSha256: hashApiToken(token), audience: "machine-api",
        workspaces: [workspace], scopes: ["review:create", "review:read"] }, {
        tokenId: "admin", tokenSha256: hashApiToken(admin), audience: "admin-api", workspaces: [workspace], scopes: ["workspace_admin"],
      }] },
    });
    const headers = { authorization: "Bearer " + token, "x-aicr-workspace": workspace, "content-type": "application/json" };
    const review = async (head: string, destination?: string) => {
      const response = await fetch(platform!.url + "/api/reviews", { method: "POST", headers, body: JSON.stringify({
        intent: { sourceInstanceId: "test", sourceEventId: randomUUID(), repositoryId, targetKind: "pull_request",
          targetId: "2", action: "review" }, targetRef: { ...targetRef, head },
        ...(destination && { outputTarget: { destination } }),
      }) });
      expect(response.status, await response.clone().text()).toBe(202);
      return (await response.json() as { runId: string }).runId;
    };
    const runId = await review(targetRef.head);
    const details = async () => (await fetch(platform!.url + "/api/reviews/" + runId, { headers })).json() as Promise<{ run: ReviewRunRecord }>;
    await expect.poll(async () => (await details()).run.status, { timeout: 10_000 }).toBe("completed");
    const call = createTestCall({ scope: createTestScope({ workspaceId: workspace, workspaceUid: workspace }) });
    const graph = await platform.storage.stateStore.read<ReviewDiagram>({ collection: DIAGRAM_COLLECTION, key: runId + ":rpt-" + runId }, call);
    expect(prompts[0]).toContain("impact");
    expect(prompts).toHaveLength(3);
    const { run } = await details();
    expect(run.report?.findings).toHaveLength(1);
    expect(JSON.stringify(run.report)).not.toContain("impact");
    expect(graph?.value.panels[0]?.sources[0]).toEqual({ ...evidence, revision: targetRef.head, edge: "w",
      digest: digestStructured("function pay() { charges.order_id = 1; }") });
    await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(7);
    expect(busy).toBe(false);
    expect(renderer.mock.calls.filter(([input]) => input.format === "png")).toHaveLength(3);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.headers.get("content-type")).toMatch(/^multipart\/form-data/u);
    expect((await uploads[0]!.formData()).get("image_type")).toBe("message");
    expect(JSON.stringify(writes.find(({ url }) => url === "/im/card")?.json)).toContain("img_v3_fixture");
    const attempts = async () => (await platform!.storage.stateStore.scan<ReviewHookAttempt>({
      collection: HOOK_ATTEMPTS, prefix: runId + ":",
    }, call)).items.map(({ value }) => value);
    await expect.poll(async () => (await attempts()).filter((entry) => entry.afterFinishedAt).length).toBe(18);
    const records = await attempts();
    expect(new Set(records.map((r) => r.operationId)).size).toBe(18);
    expect(records.filter((r) => r.operation === "delivery.send" && r.afterErrors?.length)).toHaveLength(8);
    for (const [id, part] of [["card", "upload"], ["pair", "image"]]) {
      const group = records.filter(({ destination }) => destination === id);
      expect(group.filter((r) => r.part === part)).toHaveLength(2);
      expect(group.filter((r) => r.operation === "delivery.prepare")).toHaveLength(2);
      const parent = group.find((r) => r.operation === "delivery.send" && (part === "image" ? !r.part : r.part === part));
      expect(group.find((r) => r.operation === "delivery.prepare" && r.parentId === parent!.operationId)).toBeDefined();
    }
    expect(JSON.stringify(records)).not.toMatch(/img_v3_fixture|charges\.order_id|fixture-secret/u);
    const comment = String(writes.find(({ url }) => url.startsWith("/repos/"))?.json["body"]);
    expect(comment).toContain("```mermaid");
    expect(comment).toContain("charges.order_id");
    expect(comment).toContain("Billing::Account.pay");
    const pair = writes.filter(({ url }) => url === "/im/pair");
    expect(pair.map(({ json }) => json["msgtype"])).toEqual(["text", "image"]);
    const admitted = await platform.storage.stateStore.read<{ target: { diagram: { labels: string } } }>({
      collection: "review_delivery", key: runId + ":pair",
    }, call);
    expect(admitted?.value.target.diagram.labels).toBe("symbols");
    const png = Buffer.from((pair[1]!.json["image"] as { base64: string }).base64, "base64");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png[25]).toBe(6);
    for (const id of ["fs", "single", "off"]) {
      const messages = writes.filter(({ url }) => url === "/im/" + id);
      expect(messages).toHaveLength(1);
      const body = JSON.stringify(messages[0]?.json);
      if (id === "fs") {
        expect(body).toContain("Billing::Account.pay");
        expect(body).toContain("charges.order_id");
        expect(body).not.toContain("Table A");
      } else {
        expect(body).not.toContain("Billing::Account");
        expect(body).not.toContain("charges.order_id");
        if (id === "off") expect(body).not.toContain("Table A");
        else {
          expect(body).toContain("pay");
          expect(body).toContain("Table A");
        }
      }
    }
    const post = async (path: string, payload: object) => {
      const response = await fetch(platform!.url + "/api/admin/feedback/diagram" + path, {
        method: "POST", headers: { ...headers, authorization: "Bearer " + admin }, body: JSON.stringify(payload),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json() as DiagramFeedbackItem;
    };
    const item = await post("", { runId, reportId: graph!.value.reportId, digest: graph!.value.digest, category: "incorrect",
      requestId: randomUUID(), findingId: graph!.value.panels[0]!.findingId });
    const next = async (round: number, value: number, count: number) => {
      writes.length = 0;
      const id = await review(commit("function pay() { charges.order_id = " + value + "; }\n// unrelated " + round));
      expect(id).not.toBe(runId);
      await expect.poll(() => writes.length, { timeout: 18_000 }).toBe(count);
      expect(prompts).toHaveLength(3 * round);
      return JSON.stringify(writes.filter(({ url }) => url === "/im/pair"));
    };
    expect(await next(2, 1, 6)).toContain("Diagram unchanged");
    expect(JSON.stringify(writes.find(({ url }) => url === "/im/single")?.json)).toContain("Table A");
    expect(uploads).toHaveLength(1);
    expect(await next(3, 1, 6)).toContain("Diagram unchanged");
    const path = "/" + item.id + "/review";
    const active = await post(path, { id: item.id, expectedVersion: item.version, action: "confirm", scope: "relation", reason: "verified" });
    expect(await next(4, 1, 6)).not.toContain("Diagram unchanged");
    expect(JSON.stringify(writes)).not.toContain("Table A");
    expect(uploads).toHaveLength(1);
    await post(path, { id: item.id, expectedVersion: active.version, action: "revoke", reason: "evidence verified again" });
    expect(await next(5, 1, 7)).toContain('"msgtype":"image"');
    expect(await next(6, 2, 7)).toContain('"msgtype":"image"');
    expect(uploads).toHaveLength(3);
    if (backend === "sqlite") {
      rateLimited = true;
      writes.length = 0;
      const limited = await review(commit("function pay() { charges.order_id = 3; }"), "card");
      const deliveryId = limited + ":card";
      const readCard = async () => (await platform!.storage.stateStore.read<DeliveryRecord>({
        collection: "review_delivery", key: deliveryId,
      }, call))?.value;
      await expect.poll(async () => (await platform!.storage.stateStore.read<DeliveryRecord>({
        collection: DELIVERY_MEDIA, key: deliveryId + ":upload",
      }, call))?.value, { timeout: 12_000 }).toMatchObject({
        state: "rejected", receipt: { reasonCode: "rate_limited_429", retryAfterMs: 2000 },
      });
      const card = await platform.pipeline.dispatchDelivery(deliveryId, workspace);
      expect(card).toMatchObject({ state: "pending", uploaded: true, retryAt: card.updatedAt + 2000 });
      expect(uploads).toHaveLength(4);
      expect(writes).toHaveLength(0);
      await expect.poll(readCard, { timeout: 10_000 }).toMatchObject({ state: "confirmed", attempts: 1 });
      expect((await readCard())!.updatedAt).toBeGreaterThanOrEqual(card.retryAt!);
      expect(uploads).toHaveLength(4);
      expect(writes.map(({ url }) => url)).toEqual(["/im/card"]);
      expect(JSON.stringify(writes)).not.toContain("img_v3_fixture");
      const primary = prompts.slice(0, 3);
      for (const destination of ["single", "off"]) {
        const start = prompts.length;
        const id = await review(targetRef.head, destination);
        await expect.poll(async () => (await platform!.storage.stateStore.read<ReviewRunRecord>({
          collection: "review_run", key: id,
        }, call))?.value.status, { timeout: 10_000 }).toBe("completed");
        const requests = prompts.slice(start);
        expect(requests).toHaveLength(primary.length);
        expect(requests[0]!.includes('"impact"')).toBe(destination === "single");
        if (destination === "single") expect(JSON.parse(requests[0]!).tools).toEqual(JSON.parse(primary[0]!).tools);
      }
    }
  } finally {
    renderer.mockRestore();
    await platform?.stop();
    await new Promise<void>((done) => http.close(() => done()));
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 90_000);
