import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, it, vi } from "vitest";

import { createHost } from "@aicr/plugin-host";
import { feishuIncomingWebhook } from "@aicr/plugin-integration-feishu";
import { wecomIncomingWebhook } from "@aicr/plugin-integration-wecom";
import { digestStructured } from "@aicr/plugin-sdk";
import { formatDeliveryNotice, reportAnchor } from "@aicr/plugin-sdk/contracts/output";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { configureOutputChannels } from "../src/bootstrap/output-channels.js";

it("keeps the full report behind login while delivering bounded notices and provider receipts after restart", async () => {
  const received: { url: string; payload: string; key: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = req.url!;
    const json = JSON.parse(Buffer.concat(chunks).toString());
    received.push({ url, payload: json.body ?? json.content?.text ?? json.text?.content, key: String(req.headers["idempotency-key"]) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(url === "/feishu" ? { code: 0, data: { message_id: "om_7" } } :
      url === "/wecom" ? { errcode: 0, msgid: "wm_8" } : { id: 9 }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  try {
    vi.stubEnv("AICR_NOTICE_FS", endpoint + "/feishu");
    vi.stubEnv("AICR_NOTICE_WC", endpoint + "/wecom");
    vi.stubEnv("AICR_NOTICE_VCS", "fixture");
    const config = parsePluginPlatformConfig(JSON.stringify({
      plugin_platform: {
        schema_version: "1.0.0", storage: { backend: "sqlite" }, defaults: {},
        admin: { public_base_url: "https://review.example.invalid" },
        workspaces: { team: { language: "en", outputs: { channels: [
          { id: "fs", plugin_id: "@aicr/plugin-integration-feishu", webhook_url_env: "AICR_NOTICE_FS", allow_private_network: true },
          { id: "wc", plugin_id: "@aicr/plugin-integration-wecom", webhook_url_env: "AICR_NOTICE_WC", allow_private_network: true },
          ...["github", "gitea", "gitlab"].map((id) => ({
            id, plugin_id: "@aicr/plugin-integration-" + id, repository_id: "org/repo",
            token_env: "AICR_NOTICE_VCS", endpoint, allow_private_network: true,
          })),
        ] } } },
      },
    }));
    const finding = { file: "file.ts", line: 42, title: "Verify" };
    const report = {
      runId: "run", reportId: "rpt-run", revision: "fixture", summary: "Review details 🙂. ".repeat(6500) + "END",
      findings: [{ ...finding, description: "Detail", severity: "high" as const }],
      totalInputTokens: 0, totalOutputTokens: 0, totalCostMicros: 0, currency: "USD", committedAt: 1,
    };
    const configured = () => configureOutputChannels({
      config, configDir: ".", host: createHost(), stateStore: db.stateStore,
      assertInstalled: async () => {}, readReport: async () => report, now: Date.now,
    }).resolution;
    const first = configured();
    const targets = first.resolveOutputTargets!("team", {
      workspaceId: "team", repositoryId: "org/repo", sourceInstanceId: "fixture", sourceEventId: "evt",
      targetKind: "pull_request", targetId: "2", action: "review", headRef: "revision", payloadDigest: "digest",
    });
    expect(targets).toHaveLength(5);
    const call = createTestCall({ scope: createTestScope({ workspaceUid: "team", workspaceId: "team" }) });
    for (const target of targets) {
      const plugin = first.resolveOutputPlugin!("team", target)!;
      const intent = await plugin.prepare({
        resultRef: report.reportId, resultVersion: "1", target: target.destination, action: "send", policy: {},
      }, call);
      const second = configured().resolveOutputPlugin!("team", target)!;
      const stored = { ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" as const };
      const receipt = await second.send(stored, call);
      expect(receipt).toMatchObject({
        state: "confirmed", remoteRef: target.destination === "fs" ? "om_7" : target.destination === "wc" ? "wm_8" : "9",
      });
      expect(received.at(-1)!.key).toBe(intent.idempotencyKey);
    }
    expect(received).toHaveLength(5);
    for (const { url, payload } of received) {
      expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(url === "/wecom" ? 2048 : url === "/feishu" ? 3000 : 60000);
      expect(payload).toContain(reportAnchor(report.reportId));
      expect(payload).toContain(digestStructured(finding).slice(0, 16));
      expect(payload).toContain("https://review.example.invalid/admin?workspace=team&run=run&report=rpt-run");
      expect(payload).toContain("excerpt");
      expect(payload).not.toContain("�");
    }
    expect(report.summary.endsWith("END")).toBe(true);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

it("keeps the managed issue open through incomplete and skipped reports until a complete review clears it", async () => {
  const received: { state: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 9 }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  try {
    vi.stubEnv("AICR_ISSUE_VCS", "fixture");
    const config = parsePluginPlatformConfig(JSON.stringify({
      plugin_platform: {
        schema_version: "1.0.0", storage: { backend: "sqlite" }, defaults: {},
        workspaces: { team: { outputs: { channels: [{
          id: "managed", plugin_id: "@aicr/plugin-integration-github", mode: "problem_issue", repository_id: "org/repo",
          token_env: "AICR_ISSUE_VCS", endpoint, allow_private_network: true,
        }] } } },
      },
    }));
    const findings = [{ file: "a.ts", line: 2, title: "Risk", description: "Detail", severity: "high" as const }];
    const reviews = [
      { findings },
      { findings: [], coverageGaps: [{ nodeId: "verify", reasonCode: "errors.review_verification_partial" as const }] },
      { findings: [], uncoveredNodes: ["specialist"] },
      { findings: [], skippedReason: "No applicable changes" },
      { findings: [], uncoveredNodes: [], coverageGaps: [] },
    ];
    const { resolution } = configureOutputChannels({
      config, configDir: ".", host: createHost(), stateStore: db.stateStore,
      assertInstalled: async () => {}, now: Date.now,
      readReport: async (id) => ({
        ...reviews[Number(id)]!, runId: "run-" + id, reportId: id, revision: "revision-" + id, summary: "Review",
        totalInputTokens: 0, totalOutputTokens: 0, totalCostMicros: 0, currency: "USD", committedAt: 1,
      }),
    });
    const [target] = resolution.resolveOutputTargets!("team", {
      workspaceId: "team", repositoryId: "org/repo", sourceInstanceId: "fixture", sourceEventId: "evt",
      targetKind: "pull_request", targetId: "2", action: "review", headRef: "revision", payloadDigest: "digest",
    });
    const plugin = resolution.resolveOutputPlugin!("team", target!)!;
    const call = createTestCall({ scope: createTestScope({ workspaceUid: "team", workspaceId: "team" }) });
    for (const index of reviews.keys()) {
      const intent = await plugin.prepare({
        resultRef: String(index), resultVersion: "1", target: target!.destination, action: "send", policy: {},
      }, call);
      const receipt = await plugin.send({ ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(receipt.state).toBe("confirmed");
    }
    expect(received.map(({ state }) => state)).toEqual(["open", "open", "open", "open", "closed"]);
    expect(received.at(-1)!.body).toContain("resolved=1");
  } finally {
    db.close();
    vi.unstubAllEnvs();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

it("uses a relative admin path without an approved public base and never fabricates receipt IDs", () => {
  const notice = { runId: "A&B", workspaceUid: "team", findings: [], publicBaseUrl: "https://user:pass@untrusted.invalid" };
  const text = formatDeliveryNotice("检查".repeat(1800), 2048, notice);
  expect(text).toContain("登录 AICR");
  expect(text).toContain("/admin?workspace=team&run=A%26B&report=rpt-A%26B");
  expect(text).not.toContain("untrusted");
  expect(feishuIncomingWebhook.confirm(200, '{"code":0}')).toEqual({});
  expect(wecomIncomingWebhook.confirm(200, '{"errcode":0}')).toEqual({});
  expect(feishuIncomingWebhook.confirm(200, '{"code":123,"data":{"message_id":"bogus"}}')).toBeUndefined();
  expect(wecomIncomingWebhook.confirm(200, '{"errcode":123,"msgid":"bogus"}')).toBeUndefined();
});
