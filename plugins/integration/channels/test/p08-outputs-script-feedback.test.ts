import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { verifyImRenderLocaleParity } from "@aicr/plugin-output-im-render";
import { createControlledScriptDelivery, sha256File } from "@aicr/plugin-output-script";
import {
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";

import {
  ALL_MIGRATED_CHANNEL_KINDS,
  createMigratedChannelsDelivery,
  type ChannelBindingConfig,
  type ChannelReportData,
} from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/p08-outputs");

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-p08",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-p08" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-p08" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P08 — All 16 Migrated Output Channels, IM Render Decoupling, Managed Issues, Feedback & Controlled Script Output", () => {
  let testDir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it("verifies all 16 migrated channels, WeCom-disabled IM independence, managed issue PATCH reconciliation, noProblemPolicy & Feedback correlation (T09, T19, T20)", async () => {
    expect(verifyImRenderLocaleParity().ok).toBe(true);
    expect(ALL_MIGRATED_CHANNEL_KINDS).toHaveLength(16);

    const calls: { readonly method: string; readonly url: string; readonly body: Record<string, unknown> }[] = [];
    let nextIssueId = 100;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      calls.push({ method: req.method ?? "POST", url: req.url ?? "/", body });
      nextIssueId += 1;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `ext-${nextIssueId}` }));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "channels.sqlite") });
    const call = makeCall();

    try {
      // Explicitly disable WeCom while verifying Slack/Discord/Telegram render cleanly via im-render!
      const disabledWeCom = new Set(["wecom_webhook", "wecom_app"]);
      const bindings = new Map<string, ChannelBindingConfig>();
      for (const kind of ALL_MIGRATED_CHANNEL_KINDS) {
        bindings.set(kind, {
          channelKind: kind,
          endpointUrl: `http://127.0.0.1:${port}/sink/${kind}`,
          authHeader: `Bearer tok-${kind}`,
          noProblemPolicy: kind === "github_issue" ? "skip" : "comment",
          disabledPlugins: disabledWeCom,
        });
      }

      const reports = new Map<string, ChannelReportData>([
        [
          "rpt-with-finding",
          {
            runId: "run-1",
            repo: "org/payments",
            revision: "abcdef1234567890",
            locale: "zh-CN",
            summary: "Found 1 SQL injection issue.",
            findings: [{ fingerprint: "fp-sql-1", file: "src/checkout.ts", line: 2, title: "SQL injection", severity: "critical" }],
            committerEmail: "alice@example.com",
          },
        ],
        [
          "rpt-clean",
          {
            runId: "run-2",
            repo: "org/payments",
            revision: "1111222233334444",
            locale: "en",
            summary: "Clean PR.",
            findings: [],
          },
        ],
      ]);

      const { delivery, feedback } = createMigratedChannelsDelivery({
        bindings,
        stateStore: sqlite.stateStore,
        resolveReport: async (ref) => reports.get(ref)!,
        memberDirectory: [
          {
            email: "alice@example.com",
            platformUserIds: { slack: "U123", discord: "D456", feishu: "ou_789", telegram: "alice_tg" },
          },
        ],
      });

      // 1. WeCom disabled -> prepare throws Denied, while Slack/Discord/Telegram/Feishu/GitHub/Gitea/GitLab ALL succeed!
      await expect(
        delivery.prepare({ resultRef: "rpt-with-finding", resultVersion: "1", target: "wecom_webhook", action: "deliver", policy: {} }, call),
      ).rejects.toThrow(ErrorCode.Denied);

      const deliveredRefs = new Map<string, string>();
      for (const kind of ALL_MIGRATED_CHANNEL_KINDS) {
        if (disabledWeCom.has(kind)) continue;
        const intent = await delivery.prepare({ resultRef: "rpt-with-finding", resultVersion: "1", target: kind, action: "deliver", policy: {} }, call);
        const rcpt = await delivery.send({ ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
        expect(rcpt.state).toBe("confirmed");
        deliveredRefs.set(kind, rcpt.remoteRef!);
      }

      // Verify Slack mention & Chinese summary rendered via decoupled im-render
      const slackCall = calls.find((c) => c.url === "/sink/slack_app");
      expect(String(slackCall?.body["text"])).toContain("<@U123>");
      expect(String(slackCall?.body["text"])).toContain("发现问题：1 项");

      // 2. Managed Problem Issue (github_problem_issue) second delivery uses PATCH (no duplicate issue!)
      const secondIntent = await delivery.prepare({ resultRef: "rpt-with-finding", resultVersion: "2", target: "github_problem_issue", action: "deliver", policy: {} }, call);
      await delivery.send({ ...secondIntent, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      const ghProblemCalls = calls.filter((c) => c.url.startsWith("/sink/github_problem_issue"));
      expect(ghProblemCalls.map((c) => c.method)).toEqual(["POST", "PATCH"]);

      // 3. noProblemPolicy: "skip" on github_issue makes ZERO HTTP requests!
      const beforeSkipCount = calls.length;
      const skipIntent = await delivery.prepare({ resultRef: "rpt-clean", resultVersion: "1", target: "github_issue", action: "deliver", policy: {} }, call);
      const skipRcpt = await delivery.send({ ...skipIntent, storedAt: Date.now(), attempts: 0, lastState: "pending" }, call);
      expect(skipRcpt.reasonCode).toBe("skipped_no_problems");
      expect(calls.length).toBe(beforeSkipCount);

      // 4. Feedback correlates external issue ID back to run-1 and deduplicates repeated feedback events
      const ghIssueExtId = deliveredRefs.get("github_pr_review")!;
      const corr = await feedback.correlate(ghIssueExtId, call);
      expect(corr).toEqual({ resultRef: "rpt-with-finding", runId: "run-1" });

      const fbEvent = {
        sourceEventId: "fb-evt-1",
        externalObjectId: ghIssueExtId,
        actor: { domain: "external", externalId: "dev1", authStrength: "signature" as const, scopes: ["feedback:write"] },
        action: "confirm" as const,
        text: "Good catch, fixing!",
        at: Date.now(),
      };
      const fb1 = await feedback.apply({ operationId: "f1", expectedVersion: null, inputDigest: "d1", payload: fbEvent }, call);
      const fb2 = await feedback.apply({ operationId: "f2", expectedVersion: null, inputDigest: "d1", payload: fbEvent }, call);
      expect(fb1.state).toBe("confirmed");
      expect(fb2.reasonCode).toBe("deduplicated");
    } finally {
      sqlite.close();
    }
  });

  it("Controlled Script Output (T09, T19, T20): SHA-256 tamper block, side-effect-then-crash unknown state & reconcile without duplicate execution", async () => {
    const call = makeCall();
    const markerFile = join(testDir, "side-effect-log.txt");
    const scriptPath = join(testDir, "deliver-script.mjs");

    // Script writes external side effect ONCE per intentId, crashes on deliver (exit 1, no stdout) to simulate
    // lost/broken receipt after side effect, and confirms on reconcile mode!
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
        `const marker = ${JSON.stringify(markerFile)};`,
        'let raw = "";',
        'for await (const chunk of process.stdin) raw += chunk;',
        'const req = JSON.parse(raw);',
        'if (req.mode === "reconcile") {',
        '  const content = existsSync(marker) ? readFileSync(marker, "utf8") : "";',
        '  const found = content.includes(req.idempotencyKey);',
        '  process.stdout.write(JSON.stringify({ state: found ? "confirmed" : "unknown", remoteRef: found ? "scr-ext-1" : undefined }));',
        '  process.exit(0);',
        '}',
        'appendFileSync(marker, req.idempotencyKey + "\\n", "utf8");',
        'process.exit(1); // crash AFTER external side effect!',
      ].join("\n"),
      "utf8",
    );

    const expectedSha = sha256File(scriptPath);
    const scriptDelivery = createControlledScriptDelivery({
      approvedScripts: new Map([
        [
          "ticket-sync",
          {
            scriptId: "ticket-sync",
            executable: process.execPath,
            args: [],
            scriptFilePath: scriptPath,
            expectedSha256: expectedSha,
            timeoutMs: 10_000,
            supportsReconcile: true,
          },
        ],
      ]),
      resolvePayload: async () => JSON.stringify({ runId: "run-scr-1", findings: 1 }),
    });

    const intent = await scriptDelivery.prepare(
      { resultRef: "rpt-1", resultVersion: "1", target: "ticket-sync", action: "deliver", policy: {} },
      call,
    );
    const stored = { ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" as const };

    // 1. Script performs side effect then exits 1 -> MUST return state "unknown" (NEVER blind retry!)
    const rcpt1 = await scriptDelivery.send(stored, call);
    expect(rcpt1.state).toBe("unknown");

    // 2. Reconcile confirms external side effect WITHOUT re-running deliver -> marker has EXACTLY 1 line!
    const rcptRec = await scriptDelivery.reconcile!(stored, call);
    expect(rcptRec.state).toBe("confirmed");
    expect(rcptRec.remoteRef).toBe("scr-ext-1");
    const lines = readFileSync(markerFile, "utf8").trim().split(/\r?\n/u);
    expect(lines).toHaveLength(1);

    // 3. Tampering with script bytes on disk immediately blocks execution BEFORE spawning!
    writeFileSync(scriptPath, "// tampered malicious payload\n", "utf8");
    await expect(scriptDelivery.send(stored, call)).rejects.toThrow(ErrorCode.Denied);
  });
});
