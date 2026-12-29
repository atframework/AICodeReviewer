import { expect, it, vi } from "vitest";
import { createHost } from "@aicr/plugin-host";
import { confirmFeishuApp } from "@aicr/plugin-integration-feishu";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { configureOutputChannels } from "../src/bootstrap/output-channels.js";

const app = { app_id: "cli_fixture", chat_id: "oc_group", tenant_id: "tenant1", app_secret_env: "AICR_MOCK_APP" };
const channel = { id: "app", plugin_id: "@aicr/plugin-integration-feishu", feishu_app: app };
const config = (patch = {}) => parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
  schema_version: "1.0.0", storage: { backend: "sqlite" }, defaults: {},
  workspaces: { team: { outputs: { channels: [{ ...channel, ...patch }] } } },
} }));
const receipt = { code: 0, data: { message_id: "om_1", chat_id: app.chat_id, sender: { sender_type: "app", id: app.app_id } } };

it("keeps app chat bindings distinct from webhook, hosted plugin and image credentials", () => {
  for (const patch of [{ webhook_url_env: "HOOK" }, { plugin_id: "@aicr/plugin-integration-wecom" },
    { endpoint: "https://example.org" }, { feishu_app: { ...app, chat_id: "ou_user" } },
    { binding: { instance_id: "one", contribution_id: "two" } },
    { diagram: { feishu_upload: { app_id: "cli_wrong", tenant_id: app.tenant_id, app_secret_env: app.app_secret_env, scope: "im:resource" } } }]) {
    expect(() => config(patch)).toThrow();
  }
  const confirm = (data: unknown) => confirmFeishuApp(200, JSON.stringify({ code: 0, data }), app.app_id, app.chat_id);
  expect(confirm({})).toBeUndefined();
  expect(confirm({ ...receipt.data, chat_id: "oc_other" })).toMatchObject({ unverified: true });
  expect(confirm({ ...receipt.data, sender: { sender_type: "app", id: "cli_other" } })).toMatchObject({ unverified: true });
  expect(confirmFeishuApp(200, '{"code":230002}', app.app_id, app.chat_id)).toMatchObject({ rejected: true });
});

it("sends the prepared report to its pinned app chat after restart and stops before POST on a tenant mismatch", async () => {
  vi.stubEnv(app.app_secret_env, "mock-secret");
  const db = createSqliteStorageBundle({ dbPath: ":memory:" });
  const requests: { url: string; body: string; headers: Headers }[] = [];
  let tenant = app.tenant_id;
  let external = false;
  let member = true;
  const create = () => configureOutputChannels({
    config: config(), configDir: ".", host: createHost(), stateStore: db.stateStore, now: Date.now,
    assertInstalled: async () => {}, readReport: async () => ({
      runId: "run", reportId: "rpt-run", revision: "rev", summary: "details", findings: [], committedAt: 1,
      totalInputTokens: 0, totalOutputTokens: 0, totalCostMicros: 0, currency: "USD",
    }),
    transport: {
      dnsLookup: async () => ({ address: "8.8.8.8" }),
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body) });
        const path = new URL(String(url)).pathname;
        return Response.json(path.endsWith("/internal") ? { code: 0, tenant_access_token: "mock-access", expire: 300 }
          : path.endsWith("/chats/oc_group") ? { code: 0, data: { tenant_key: tenant, external } }
          : path.endsWith("/chats/oc_group/members/is_in_chat") ? { code: 0, data: { is_in_chat: member } }
          : path.endsWith("/info") ? { code: 0, bot: { activate_status: 2 } } : receipt);
      },
    },
  }).resolution;
  try {
    const target = create().resolveOutputTargets!("team", {
      workspaceId: "team", repositoryId: "org/repo", sourceInstanceId: "fixture", sourceEventId: "evt",
      targetKind: "pull_request", targetId: "2", action: "review", headRef: "revision", payloadDigest: "digest",
    })[0]!;
    const call = createTestCall({ scope: createTestScope({ workspaceUid: "team", workspaceId: "team" }) });
    const deliver = async (ref: string) => {
      const intent = await create().resolveOutputPlugin!("team", target)!.prepare({
        resultRef: ref, resultVersion: "1", target: target.destination, action: "send", policy: {},
      }, call);
      expect(JSON.stringify(intent)).not.toMatch(/mock-secret|mock-access/u);
      return create().resolveOutputPlugin!("team", target)!.send({
        ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending",
      }, call);
    };
    expect(await deliver("rpt-run")).toMatchObject({ state: "confirmed", remoteRef: "om_1", proofRef: expect.any(String) });
    const sent = requests.at(-1)!;
    expect(sent.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(sent.headers.get("authorization")).toBe("Bearer mock-access");
    const body = JSON.parse(sent.body);
    expect(body).toMatchObject({ receive_id: "oc_group", msg_type: "text", uuid: expect.any(String) });
    expect(JSON.parse(body.content).text).toContain("details");
    external = true;
    await expect(deliver("external")).rejects.toThrow(/egress_invalid_credential/u);
    external = false;
    member = false;
    await expect(deliver("removed")).rejects.toThrow(/egress_invalid_credential/u);
    member = true;
    tenant = "new-tenant";
    await expect(deliver("second")).rejects.toThrow(/egress_invalid_credential/u);
    expect(requests.filter(({ url }) => url.includes("/messages"))).toHaveLength(1);
  } finally {
    db.close();
    vi.unstubAllEnvs();
  }
});
