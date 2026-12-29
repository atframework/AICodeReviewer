import { randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FEISHU_CARD_BYTES, feishuDiagramCard, feishuIncomingWebhook } from "@aicr/plugin-integration-feishu";
import { ErrorCode, type BindingId, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { Intent } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createRestrictedEgress } from "@aicr/runtime";

import { createFeishuDiagramUpload } from "../src/bootstrap/feishu-diagram-upload.js";

// Small synthetic PNG. The host receives renderer bytes, never a file path or an upload URL.
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const input = { resultRef: "report-fixture", resultVersion: "1", target: "group", action: "upload", policy: { png: image } };
const call = (workspace = "demo") => createTestCall({ scope: createTestScope({ workspaceUid: workspace as WorkspaceUid }) });
const stored = (intent: Intent) => ({ ...intent, storedAt: Date.now(), lastState: "unknown" as const, attempts: 1 });
const paths = [
  "/open-apis/auth/v3/tenant_access_token/internal",
  "/open-apis/tenant/v2/tenant/query",
  "/open-apis/bot/v3/info",
  "/open-apis/im/v1/images",
];
const success = [
  { code: 0, tenant_access_token: "mock-token", expire: 7200 },
  { code: 0, data: { tenant: { tenant_key: "team-1" } } },
  { code: 0, bot: { activate_status: 2 } },
  { code: 0, data: { image_key: "img_v3_fixture" } },
];
const dnsLookup = async () => ({ address: "203.0.113.100" });

function fixture(store: StateStore, reply?: (index: number) => Response | undefined) {
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    const index = paths.indexOf(new URL(request.url).pathname);
    return reply?.(index) ?? Response.json(success[index]);
  };
  const options = {
    workspace: "demo", appId: "cli_fixture", tenantId: "team-1", binding: "approved-1", scope: "im:resource:upload" as const,
    getSecret: vi.fn(() => "mock-secret"), now: Date.now, store, fetchImpl, dnsLookup,
  };
  return { options, requests, delivery: createFeishuDiagramUpload(options) };
}

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env["AICR_PG_TEST_URL"])("Feishu media on " + backend, () => {
    let db: ReturnType<typeof createSqliteStorageBundle | typeof createPostgresStorageBundle>;
    let store: StateStore;
    beforeEach(async () => {
      db = backend === "postgres" ? createPostgresStorageBundle({
        connectionString: process.env["AICR_PG_TEST_URL"]!, namespace: "media-" + randomUUID(),
      }) : createSqliteStorageBundle({ dbPath: ":memory:" });
      if ("ensureSchema" in db) await db.ensureSchema();
      store = db.stateStore;
    });
    afterEach(async () => { await db.close(); });

    it("checks the app's internal chat and membership before uploading without enterprise lookup", async () => {
      const chatId = "oc_group";
      const chat = "/open-apis/im/v1/chats/" + chatId;
      const { options, requests } = fixture(store, (index) => {
        if (index !== -1) return;
        const path = new URL(requests.at(-1)!.url).pathname;
        return Response.json({ code: 0, data: path === chat ? { tenant_key: "team-1", external: false } : { is_in_chat: true } });
      });
      const delivery = createFeishuDiagramUpload({ ...options, chatId });
      const stages: StateCommit[] = [];
      const intent = await delivery.prepare(input, call(), (tx) => stages.push(tx));
      await store.commit(stages[0]!, call());
      expect(await delivery.send(stored(intent), call())).toMatchObject({ state: "confirmed", remoteRef: "img_v3_fixture" });
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([paths[0], chat, chat + "/members/is_in_chat", paths[2], paths[3]]);
    });

    it("stages a frozen upload and authorizes its exact multipart body after restart", async () => {
      const { options, delivery, requests } = fixture(store);
      const png = Buffer.from(image);
      const stages: StateCommit[] = [];
      const intent = await delivery.prepare({ ...input, policy: { png, maxImageBytes: image.byteLength } }, call(), (tx) => stages.push(tx));
      expect(stages).toHaveLength(1);
      expect(intent).toMatchObject({ bodyBytes: image.byteLength, credentialPurpose: "delivery.upload" });
      expect(delivery.reconcile).toBeUndefined();
      expect(options.getSecret).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(JSON.stringify(stages)).not.toMatch(/mock-secret|mock-token|img_v3_fixture|open\.feishu\.cn/u);
      const key = { collection: "prepared_egress", key: intent.id };
      expect(await store.read(key, call())).toBeNull();
      await store.commit(stages[0]!, call());
      png.fill(0);
      const restarted = createFeishuDiagramUpload(options);
      const result = await restarted.send(stored(intent), call());
      expect(result).toMatchObject({ state: "confirmed", remoteRef: "img_v3_fixture" });
      expect(result.proofRef).toBeUndefined();
      expect(requests.map((r) => r.url)).toEqual(paths.map((path) => "https://open.feishu.cn" + path));
      expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "GET", "POST"]);
      expect(requests.every((r) => r.redirect === "error")).toBe(true);
      expect(requests[0]!.headers.has("authorization")).toBe(false);
      expect(await requests[0]!.json()).toEqual({ app_id: "cli_fixture", app_secret: "mock-secret" });
      for (const r of requests.slice(1)) expect(r.headers.get("authorization")).toBe("Bearer mock-token");
      const upload = requests[3]!;
      expect(upload.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=AICR-/u);
      expect(upload.headers.has("idempotency-key")).toBe(false);
      const frozen = (await store.read<{ serializedBody: string }>(key, call()))!.value;
      expect(Buffer.from(await upload.clone().arrayBuffer()).toString("base64")).toBe(frozen.serializedBody);
      expect(JSON.stringify(frozen)).not.toMatch(/mock-secret|mock-token|img_v3_fixture/u);
      const form = await upload.formData();
      expect([...form.keys()]).toEqual(["image_type", "image"]);
      expect(form.get("image_type")).toBe("message");
      const file = form.get("image") as File;
      expect(file.name).toBe("review.png");
      expect(file.type).toBe("image/png");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(image);
      expect(await delivery.send(stored(intent), call())).toMatchObject({ state: "unknown" });
      expect(requests).toHaveLength(4);
    });

    it("binds the upload to its workspace, credentials, destination and untampered payload", async () => {
      const { delivery, requests, options } = fixture(store);
      const intent = stored(await delivery.prepare(input, call()));
      for (const changed of [
        { appId: "cli_other" }, { tenantId: "team-2" }, { binding: "changed" }, { scope: "im:resource" as const },
      ]) {
        await expect(createFeishuDiagramUpload({ ...options, ...changed }).send(intent, call()))
          .rejects.toMatchObject({ code: ErrorCode.Denied });
      }
      await expect(delivery.send(intent, call("other"))).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      const blocked = createFeishuDiagramUpload({ ...options, dnsLookup: async () => ({ address: "127.0.0.1" }) });
      await expect(blocked.send(intent, call())).rejects.toMatchObject({ code: ErrorCode.Denied });
      const key = { collection: "prepared_egress", key: intent.id };
      const row = (await store.read<Record<string, unknown>>(key, call()))!;
      await store.commit({ preconditions: [], mutations: [{ ...key, op: "put", value: { ...row.value, serializedBody: "AA==" } }] }, call());
      await expect(delivery.send(intent, call())).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      expect(requests).toHaveLength(0);
      expect(options.getSecret).not.toHaveBeenCalled();
    });

    it("rejects invalid PNGs, excessive dimensions and narrowed image budgets before any network activity", async () => {
      const { delivery, requests } = fixture(store);
      const wide = Buffer.from(image);
      wide.writeUInt32BE(12001, 16);
      wide.writeUInt32BE(crc32(wide.subarray(12, 29)), 29);
      for (const policy of [{ png: wide }, { png: Buffer.alloc(0) }, { png: Buffer.alloc(1_800_001) }, { png: image.subarray(0, -1) },
        { png: image, maxImageBytes: image.length - 1 }, { png: image.toString("base64") }]) {
        await expect(delivery.prepare({ ...input, policy }, call())).rejects.toMatchObject({ code: ErrorCode.Denied });
      }
      expect(requests).toHaveLength(0);
    });

    it("sends no image if a credential is missing or revoked during token validation", async () => {
      for (const moment of [0, 3]) {
        const { requests, options } = fixture(store);
        const delivery = createFeishuDiagramUpload({ ...options, getSecret: () => requests.length < moment ? "initial" : undefined });
        const intent = stored(await delivery.prepare(input, call()));
        expect(await delivery.send(intent, call())).toMatchObject({ state: "rejected", reasonCode: "upload_denied" });
        expect(requests).toHaveLength(moment);
      }
    });

    it.each([
      [0, 200, { code: 0, expire: 7200, tenant_access_token: "bad\r\ntoken" }],
      [0, 307, {}], [0, 200, { value: "x".repeat(65536) }],
      [1, 200, { code: 0, data: { tenant: { tenant_key: "another" } } }],
      [1, 403, {}], [2, 200, { code: 0, bot: { activate_status: 1 } }],
    ] as const)("refuses unverified application access at preflight %i, status %i", async (index, status, data) => {
      const { requests, delivery } = fixture(store, (i) => i === index ? Response.json(data, { status }) : undefined);
      const intent = stored(await delivery.prepare(input, call()));
      expect(await delivery.send(intent, call())).toMatchObject({ state: "rejected", reasonCode: "upload_denied" });
      expect(requests).toHaveLength(index + 1);
    });

    it.each([
      [200, { code: 234007 }, "rejected"], [400, {}, "rejected"], [429, {}, "rejected"],
      [200, { code: 0, data: { image_key: "https://invalid.example" } }, "unknown"],
      [200, { code: 0, data: { image_key: "img_v3_test", tenant_key: "wrong" } }, "unknown"],
      [200, { code: 0, data: { image_key: "img_v3_test" }, detail: "x".repeat(65536) }, "unknown"],
      [200, {}, "unknown"], [202, {}, "unknown"], [307, {}, "unknown"], [500, {}, "unknown"], [0, {}, "unknown"],
    ] as const)("does not replay an unconfirmed upload, case %# status %i", async (status, body, state) => {
      const { delivery, requests, options } = fixture(store, (i) => {
        if (i !== 3) return;
        if (!status) throw new Error("disconnected after write");
        return Response.json(body, { status });
      });
      const intent = stored(await delivery.prepare(input, call()));
      const result = await delivery.send(intent, call());
      expect(result.state).toBe(state);
      expect(result.remoteRef).toBeUndefined();
      if (state === "unknown") {
        expect(await createFeishuDiagramUpload(options).send(intent, call())).toMatchObject({ state: "unknown" });
      }
      expect(requests).toHaveLength(4);
    });
  });
}

it("keeps mentions inert and checks the entire signed card at the actual egress", async () => {
  const body = feishuIncomingWebhook.payload('项目 "<at user_id=all>全体</at>" \nAICR-abcdef123456').content.text;
  const card = feishuDiagramCard(body, "img_v3_fixture", "<at>risk</at>");
  expect(card).toEqual({ msg_type: "interactive", card: { schema: "2.0", body: { elements: [
    { tag: "div", text: { tag: "plain_text", content: body } },
    { tag: "img", img_key: "img_v3_fixture", alt: { tag: "plain_text", content: "＜at＞risk＜/at＞" } },
  ] } } });
  expect(JSON.stringify(card)).not.toMatch(/<at|lark_md/u);
  expect(() => feishuDiagramCard(body, "https://invalid.example", "risk")).toThrow();
  expect(() => feishuDiagramCard("人".repeat(1001), "img_v3_fixture", "risk")).toThrow();
  expect(() => feishuDiagramCard(body, "img_v3_fixture", "x".repeat(FEISHU_CARD_BYTES))).toThrow();
  const serialized = JSON.stringify(card);
  const signPayload = (value: string) => feishuIncomingWebhook.sign(value, "fixture", 1765222000000);
  const bytes = Buffer.byteLength(signPayload(serialized));
  const id = "feishu" as BindingId;
  for (const delta of [-1, 0, 1]) {
    const sent: string[] = [];
    const egress = createRestrictedEgress({
      destinations: new Map([[id, { id, url: "https://example.invalid/test", allowedMethods: ["POST"] }]]),
      renderPayload: async () => ({ text: body, serializedBody: serialized }), checkAuthorized() {},
      resolveCredential: async () => ({}), signPayload, dnsLookup, confirmResponse: feishuIncomingWebhook.confirm,
      maxRequestBytes: bytes + delta, fetchImpl: async (_, init) => {
        sent.push(String(init?.body));
        return Response.json({ code: 0 });
      },
    });
    const intent = await egress.prepare({ destination: id, credential: id, method: "POST", template: id, resultRef: "test" }, call());
    const receipt = await egress.dispatch({ intentId: intent.id, digest: intent.digest }, call());
    expect(receipt.state).toBe(delta < 0 ? "rejected" : "confirmed");
    expect(sent).toEqual(delta < 0 ? [] : [signPayload(serialized)]);
  }
});
