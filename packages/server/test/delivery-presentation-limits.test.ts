import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createHost } from "@aicr/plugin-host";
import { slackIncomingWebhook } from "@aicr/plugin-integration-slack";
import { sha256File } from "@aicr/plugin-output-script";
import reviewDiagram from "@aicr/plugin-output-review-diagram";
import { definePlugin, digestStructured, Port, SDK_VERSION } from "@aicr/plugin-sdk";
import { reportAnchor, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit } from "@aicr/plugin-sdk/contracts/storage";
import { parseLockfile, parseManifest } from "@aicr/plugin-sdk/manifest";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { DIAGRAM_COLLECTION, DIAGRAM_VERSION, type DeliveryRecord, type ReviewDiagram } from "@aicr/review";

import { configureOutputChannels } from "../src/bootstrap/output-channels.js";
import { changeDiagramReview } from "../src/workers/diagram-feedback-policy.js";
import { reserveDiagramSend } from "../src/bootstrap/present-review.js";

const report = {
  runId: "run", reportId: "rpt-run", revision: "fixture", summary: "检查🙂 <notice> & @member ".repeat(150),
  findings: [{ file: "file.ts", line: 42, title: "Risk", description: "Detail", severity: "high" as const }],
  totalInputTokens: 0, totalOutputTokens: 0, totalCostMicros: 0, currency: "USD", committedAt: 1,
};
const review = {
  workspaceId: "team", repositoryId: "org/repo", sourceInstanceId: "fixture", sourceEventId: "evt",
  targetKind: "pull_request", targetId: "2", action: "review", headRef: "revision", payloadDigest: "digest",
} as const;
const call = () => createTestCall({ scope: createTestScope({ workspaceUid: "team", workspaceId: "team" }) });
const request = (target: string, policy: Record<string, unknown>) => ({
  resultRef: report.reportId, resultVersion: "1", target, action: "deliver", policy,
});
const store = (intent: Intent): StoredIntent => ({ ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" });
const received: string[] = [];
const receiver = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  received.push(Buffer.concat(chunks).toString());
  const path = new URL(req.url!, "http://localhost").pathname;
  res.end(path === "/slack" ? "ok" : JSON.stringify(path === "/discord" ? { id: "99" }
    : path === "/telegram/sendMessage" ? { ok: true, result: { chat: { id: 12 }, message_id: 39 } }
    : { code: 0, errcode: 0, id: 9 }));
});
let endpoint: string;
let db: ReturnType<typeof createSqliteStorageBundle>;
let host: ReturnType<typeof createHost>;

beforeEach(async () => {
  received.length = 0;
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  endpoint = "http://127.0.0.1:" + (receiver.address() as AddressInfo).port;
  db = createSqliteStorageBundle({ dbPath: ":memory:" });
  host = createHost();
  vi.stubEnv("AICR_LIMITS_TOKEN", "fixture");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await host.dispose();
  db.close();
  await new Promise<void>((done) => receiver.close(() => done()));
});

function configure(channels: unknown[]) {
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", storage: { backend: "sqlite" }, defaults: {},
    admin: { public_base_url: "https://review.example.invalid" },
    workspaces: { team: { language: "en", outputs: { channels } } },
  } }));
  const { resolution, mount } = configureOutputChannels({
    config, configDir: ".", host, stateStore: db.stateStore, now: Date.now,
    readReport: async () => report, assertInstalled: async () => {},
  });
  return { mount, resolution, deliveries() {
    return resolution.resolveOutputTargets!("team", review).map((target) => ({
      id: target.destination, target: target.externalId, delivery: resolution.resolveOutputPlugin!("team", target)!,
    }));
  } };
}

function forge(id: string, mode = "comment") {
  return { id, plugin_id: "@aicr/plugin-integration-" + id, mode, repository_id: "org/repo",
    token_env: "AICR_LIMITS_TOKEN", endpoint, allow_private_network: true };
}

it("counts every media and webhook write, resolving concurrent reservations before transmission", async () => {
  const reserve = (key: string, now: number) =>
    reserveDiagramSend(db.stateStore, key, key === "bot" ? "wecom" : "feishu", key === "upload", now, call());
  for (const [key, cap] of [["bot", 20], ["card", 5], ["upload", 50]] as const) {
    for (let i = 0; i < cap - 1; i++) await db.stateStore.commit(await reserve(key, 0), call());
    const attempts = await Promise.all([reserve(key, 0), reserve(key, 0)]);
    const committed = await Promise.allSettled(attempts.map((tx) => db.stateStore.commit(tx, call())));
    expect(committed.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const expires = key === "bot" ? 60_000 : 1_000;
    await expect(reserve(key, expires - 1)).rejects.toThrow("errors.output_window_full");
    await db.stateStore.commit(await reserve(key, expires), call());
  }
});

it("withdraws an approved graph after prepare and reuses the original protected issue footer on a text-only attempt", async () => {
  const digest = "sha256:" + "a".repeat(64);
  const manifest = parseManifest({ id: "aicr.output.review-diagram", version: "1.2.7", sdk: "^" + SDK_VERSION,
    wire: [1], entry: "./entry.mjs", provides: [{ port: Port.ReportDiagram, id: "review-diagram", version: 1 }] });
  const lockfile = parseLockfile({ lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{
    pluginId: manifest.id, version: manifest.version, digest, trust: "in_process", allowedWorkspaces: ["team"],
  }] });
  await host.stage({ generation: "gen-1", instances: [
    { workspaceId: "team", instanceId: "review-diagram", manifest, digest, config: {}, plugin: reviewDiagram },
  ], lockfile });
  await host.publish({ generation: "gen-1", expectedGeneration: null });
  const channel = forge("gitlab", "problem_issue");
  const { resolution } = configure([channel]);
  const target = resolution.resolveOutputTargets!("team", review)[0]!;
  const delivery: DeliveryRecord = { runId: "run", deliveryId: "run:gitlab", target, state: "pending", attempts: 0, workspaceUid: "team", updatedAt: 0 };
  const panels: ReviewDiagram["panels"] = [{
    findingId: "abcdef1234567890", number: 1, severity: "high", title: "Risk", kind: "flow", risk: "write",
    nodes: [{ id: "fn", label: "handler", kind: "function" }, { id: "row", label: "orders.id", kind: "data" }],
    edges: [{ id: "write", kind: "write", from: "fn", to: "row", label: "write", version: "head" }],
    sources: [{ edge: "write", revision: "fixture", side: "head", file: "file.ts", line: 42 }],
  }];
  const graph: ReviewDiagram = { workspaceUid: "team", runId: report.runId, reportId: report.reportId,
    version: DIAGRAM_VERSION, digest: digestStructured(panels), panels, totalFindings: 1, incomplete: false };
  await db.stateStore.commit({ preconditions: [], mutations: [
    { collection: "review_run", key: "run", op: "put", value: { workspaceUid: "team", status: "completed", intent: review, report } },
    { collection: DIAGRAM_COLLECTION, key: "run:rpt-run", op: "put", value: graph },
  ] }, call());
  const plugin = resolution.resolveOutputPlugin!("team", target, delivery)!;
  const input = request(target.externalId, { ...plugin.getPresentationLimits!() });
  const { presentation, ...frozen } = await plugin.prepare(input, call());
  expect(presentation?.format).toBe("mermaid");
  const next: DeliveryRecord = { ...delivery, intent: store(frozen), presentation: presentation! };
  const guard = await plugin.beforeWrite!(next, call());
  const disabled = configure([{ ...channel, diagram: { mode: "off" } }]).resolution.resolveOutputPlugin!("team", target, next)!;
  await expect(disabled.beforeWrite!(next, call())).rejects.toThrow("errors.diagram_replan");
  const blocked = await changeDiagramReview(db.stateStore, review.repositoryId, graph, {
    id: digest, category: "incorrect", provider: "report", panelIds: ["abcdef1234567890"], status: "confirmed", scope: "relation",
    format: "report", text: "review", at: 1,
  }, call());
  await db.stateStore.commit({ preconditions: [], mutations: blocked }, call());
  await expect(db.stateStore.commit(guard!, call())).rejects.toThrow();
  await expect(plugin.beforeWrite!(next, call())).rejects.toThrow("errors.diagram_replan");
  const retry = resolution.resolveOutputPlugin!("team", target, { ...delivery, presentation: {
    part: "body", format: "text", reason: "policy_changed", limits: { ...presentation!.limits, formats: [] },
  } })!;
  const { presentation: restored, ...body } = await retry.prepare(request(target.externalId, { ...input.policy, formats: [] }), call());
  expect(restored?.format).toBe("text");
  expect(received).toHaveLength(0);
  expect((await retry.send(store(body), call())).state).toBe("confirmed");
  expect(received).toHaveLength(1);
  expect(received[0]).toContain("opened=1 resolved=0 reopened=0 state=open");
  expect(received[0]).not.toContain("mermaid");
  expect((await db.stateStore.read({ collection: "output_managed_issue_ledger", key: "team:gitlab:org/repo" }, call()))?.version).toBe(1);
});

it("keeps the whole coverage warning at the minimum excerpt size and never cuts a Slack escape", () => {
  const warning = "Overview\nReview coverage is incomplete.";
  const message = warning + "\n&" + "a".repeat(1_000);
  const minimum = Buffer.byteLength(warning + "\n… (excerpt)");
  const render = (maxBodyBytes: number) => slackIncomingWebhook.payload(message, {
    maxBodyBytes, locale: "en", uncoveredNodes: ["verify"], findings: [],
  }).text;
  expect(() => render(minimum - 1)).toThrow("errors.output_budget_exceeded");
  expect(render(minimum)).toBe(warning + "\n… (excerpt)");
  for (let i = 1; i < 6; i++) expect(render(minimum + i)).toBe(warning + "\n\n… (excerpt)");
  expect(render(minimum + 6)).toBe(warning + "\n&amp;\n… (excerpt)");
});

it("applies per-provider text budgets after escaping and sends the frozen notice once", async () => {
  const limits = { wecom: 2048, feishu: 3000, slack: 4000, discord: 2000, telegram: 4096,
    github: 60_000, gitea: 60_000, gitlab: 60_000 };
  const channels = Object.keys(limits).map((id) => {
    if (id.startsWith("git")) return forge(id);
    const name = "AICR_LIMITS_" + id.toUpperCase();
    vi.stubEnv(name, endpoint + "/" + id + (id === "telegram" ? "/sendMessage" : ""));
    return { id, plugin_id: "@aicr/plugin-integration-" + id, webhook_url_env: name, allow_private_network: true,
      ...(id === "feishu" ? { webhook_signing_secret_env: "AICR_LIMITS_TOKEN" } : {}),
      ...(id === "telegram" ? { telegram_chat_id: "12" } : {}) };
  });
  const first = configure(channels).deliveries();
  expect(first).toHaveLength(8);
  for (const { delivery, id, target } of first) {
    expect(delivery.getPresentationLimits!()).toEqual({
      maxBodyBytes: limits[id as keyof typeof limits], maxMessages: 1, formats: [], maxImageBytes: 0,
    });
    await expect(delivery.prepare(request(target, { maxBodyBytes: 160 }), call())).rejects.toThrow("errors.output_budget_exceeded");
    const intent = await delivery.prepare(request(target, { maxBodyBytes: 370 }), call());
    const resumed = configure(channels).deliveries().find((item) => item.id === id)!.delivery;
    expect((await resumed.send(store(intent), call())).state).toBe("confirmed");
    const payload = JSON.parse(received.at(-1)!);
    const text = payload.body ?? payload.content?.text ?? payload.text?.content ?? payload.text ?? payload.content;
    expect(Buffer.byteLength(text)).toBe(intent.bodyBytes);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(370);
    expect(text).toContain(reportAnchor(report.reportId));
    expect(text).toContain("https://review.example.invalid/admin?workspace=team");
    expect(text).toContain("excerpt");
    expect(text).not.toContain("�");
    if (id === "slack") expect(text).toContain("&lt;notice&gt;");
    if (id === "telegram") expect(text).toContain("＠member");
    if (id === "discord") expect(payload.allowed_mentions).toEqual({ parse: [] });
    if (id === "feishu") expect(payload.sign).toBeTruthy();
  }
  expect(received).toHaveLength(8);
});

it("reserves managed issue metadata and freezes it atomically with one version-checked ledger update", async () => {
  const [{ delivery, target }] = configure([forge("gitlab", "problem_issue")]).deliveries();
  const ledger = { collection: "output_managed_issue_ledger", key: "team:gitlab:org/repo" };
  const writes: StateCommit[] = [];
  const stage = (commit: StateCommit) => { writes.push(commit); };
  await expect(delivery.prepare(request(target, { maxBodyBytes: 300 }), call(), stage)).rejects.toThrow("errors.output_budget_exceeded");
  expect(writes).toHaveLength(0);
  const prepare = () => delivery.prepare(request(target, { maxBodyBytes: 512 }), call(), stage);
  const first = await prepare();
  const concurrent = await prepare();
  expect(await db.stateStore.read(ledger, call())).toBeNull();
  await expect(delivery.send(store(first), call())).rejects.toThrow("errors.egress_intent_mismatch");
  expect(received).toHaveLength(0);
  await db.stateStore.commit(writes[0]!, call());
  await expect(db.stateStore.commit(writes[1]!, call())).rejects.toThrow();
  await expect(delivery.send(store(concurrent), call())).rejects.toThrow("errors.egress_intent_mismatch");
  expect((await delivery.send(store(first), call())).state).toBe("confirmed");
  expect(received).toHaveLength(1);
  const { description } = JSON.parse(received[0]!);
  expect(Buffer.byteLength(description)).toBeLessThanOrEqual(512);
  expect(Buffer.byteLength(description)).toBe(first.bodyBytes);
  expect(description).toMatch(/opened=1 resolved=0 reopened=0 state=open\n<!-- aicr:publication=[a-f0-9]{64} -->$/u);
  expect((await db.stateStore.read(ledger, call()))?.version).toBe(1);
});

it("rejects oversized HTTP, script and hosted JSON without truncation or a plugin budget override", async () => {
  const tmp = resolve("build/tmp/hook-limits");
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, "script-"));
  try {
    const script = join(root, "write.mjs");
    const log = join(root, "payload.jsonl");
    writeFileSync(script, [
      'import { appendFileSync } from "node:fs";',
      'let raw = ""; process.stdin.setEncoding("utf8");',
      'for await (const chunk of process.stdin) raw += chunk;',
      'appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(JSON.parse(raw).payload) + "\\n");',
      'process.stdout.write(JSON.stringify({state:"confirmed"}));',
    ].join("\n"));
    const digest = "sha256:" + "a".repeat(64);
    const manifest = parseManifest({
      id: "fixture.output", version: "1.0.0", sdk: "^" + SDK_VERSION, wire: [1], entry: "./entry.mjs",
      provides: [{ port: Port.Output, id: "gate", version: 1 }], requires: [{ port: Port.Egress, version: 1 }],
    });
    const lockfile = parseLockfile({ lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{
      pluginId: manifest.id, version: manifest.version, digest, trust: "in_process", allowedWorkspaces: ["team"], allowedDestinations: ["hosted"],
    }] });
    const instances = [{
      workspaceId: "team", instanceId: "custom", installationId: "installation", digest, manifest, config: {},
      plugin: definePlugin({ async activate(ctx) {
        const egress = ctx.use(Port.Egress, "hosted");
        ctx.provide(Port.Output, "gate", {
          async prepare(input, scoped, stage) {
            expect(stage).toBeUndefined();
            input.policy["maxBodyBytes"] = 1_000_000;
            return egress.prepare({ resultRef: input.resultRef, destination: "hosted", credential: "hosted",
              method: "POST", template: "review-report", maxBodyBytes: 1_000_000 }, scoped);
          },
          send: (intent, scoped) => egress.dispatch({ intentId: intent.id, digest: intent.digest }, scoped),
        });
      } }),
    }];
    const channels = configure([
      { id: "http", plugin_id: "@aicr/plugin-output-http", endpoint, allow_private_network: true },
      { id: "script", plugin_id: "@aicr/plugin-output-script", script_path: script, sha256: sha256File(script) },
      { id: "hosted", plugin_id: manifest.id, endpoint, allow_private_network: true, binding: { instance_id: "custom", contribution_id: "gate" } },
    ]);
    const validate = channels.mount(instances, new Map([[manifest.id + "@" + manifest.version, lockfile.plugins[0]!]]));
    await host.stage({ generation: "gen-1", instances, lockfile });
    await host.publish({ generation: "gen-1", expectedGeneration: null });
    validate();
    const raw = JSON.stringify(report);
    const bytes = Buffer.byteLength(raw);
    for (const { delivery, target } of channels.deliveries()) {
      const writes: StateCommit[] = [];
      const stage = (commit: StateCommit) => { writes.push(commit); };
      for (const policy of [{ maxBodyBytes: bytes - 1 }, { maxMessages: 0 }]) {
        await expect(delivery.prepare(request(target, policy), call(), stage)).rejects.toThrow("errors.output_budget_exceeded");
      }
      expect(writes).toHaveLength(0);
      for (const maxBodyBytes of [bytes, bytes + 1]) {
        const intent = await delivery.prepare(request(target, { maxBodyBytes }), call(), stage);
        expect(intent.bodyBytes).toBe(bytes);
        if (target !== "script") await db.stateStore.commit(writes.shift()!, call());
        expect((await delivery.send(store(intent), call())).state).toBe("confirmed");
      }
    }
    expect(received).toEqual([raw, raw, raw, raw]);
    expect(readFileSync(log, "utf8")).toBe(raw + "\n" + raw + "\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
