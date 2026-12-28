import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalAuthBundle, hashApiToken } from "@aicr/plugin-auth-local";
import {
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { FakeClock } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createObservabilityBundle } from "@aicr/plugin-telemetry-observability";

import { createLiveDetailsHandler } from "../src/live/live-details-server.js";
import { TimelineStore } from "../src/timeline/timeline-store.js";

const TMP_ROOT = resolve("build/tmp/p11-live-observability");

function makeCall(ws: WorkspaceUid = "payments" as WorkspaceUid): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: "call-p11",
    logicalCallId: "log-p11",
    operationId: "op-p11",
    attemptId: "att-1" as AttemptId,
    permissionHandle: `perm-${ws}` as PermissionHandle,
    scope: {
      workspaceId: ws as unknown as WorkspaceId,
      workspaceUid: ws,
      instanceId: "inst-p11" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P11 — Live Execution Details SSE/Reconnect/Replay, Audit, Expiry 410 & Prometheus/OTLP Observability", () => {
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

  it("resumes bounded Hook pages across replicas, rechecking scope and expiry on every page after analysis", async () => {
    const clock = new FakeClock(Date.now());
    const now = () => clock.now();
    const dbPath = join(testDir, "hooks.sqlite");
    const a = createSqliteStorageBundle({ dbPath, now });
    const b = createSqliteStorageBundle({ dbPath, now });
    const { blobStore } = createFilesystemBlobStore({ rootDir: join(testDir, "blobs"), now });
    const auth = createLocalAuthBundle({
      now, users: [], apiTokens: ["reader", "admin", "revoked"].map((id) => ({
        tokenId: id, tokenSha256: hashApiToken(id), audience: "admin-api", workspaces: ["payments", "game"],
        scopes: id === "reader" ? ["review:read"] : ["review:read", "config:read"],
      })),
    });
    const runId = "run-hooks";
    const collection = "review_hook_attempt";
    const call = makeCall();
    const timeline = new TimelineStore({ stateStore: a.stateStore, blobStore, now });
    await timeline.initRun({ runId, workspaceUid: "payments", retentionDays: 1 }, call);
    await timeline.markAnalysisFinished(runId, call);
    const id = (n: number) => "a0000000-0000-4000-8000-" + String(n).padStart(12, "0");
    const write = (n: number, state: "started" | "settled" = "settled") => a.stateStore.commit({
      preconditions: [], mutations: [{ collection, key: runId + ":" + id(n), op: "put", value: {
        workspaceUid: "payments", runId, operation: "delivery.prepare", operationId: "a".repeat(64), attemptId: id(n),
        destination: "team-chat", revision: "b".repeat(64), startedAt: now(), state, droppedSteps: 3,
        initialLimits: { maxBodyBytes: 2048, endpoint: "private-source" },
        steps: [{ seq: 1, phase: "before", instanceId: "policy", version: "1.0.0", elapsedMs: 2, timeoutMs: 50,
          decision: "patch", required: true, reasonCode: "private-source", changes: { maxBodyBytes: 512, token: "private-source" } }],
          ...(state === "settled" ? { outcome: { state: "ok", value: { format: "text", bodyBytes: 510, body: "private-source",
            part: "body", reason: n === 1 ? "budget_exceeded" : "private-source" } },
          hostMs: 10, commitMs: 3, afterFinishedAt: now(), afterErrors: [{ hookId: "private-source", code: "timeout" }] } : {}),
      } }],
    }, call);
    await write(1);
    await write(2, "started");
    let pages = 0;
    const urls = await Promise.all([a, b].map(async ({ stateStore }) => {
      const server = createServer(createLiveDetailsHandler({
        timelineStore: new TimelineStore({ stateStore, blobStore, now }), requestVerifier: auth.requestVerifier,
        authorizer: { async decide(input, scoped) {
          if (input.action === "review:read" && input.subject.externalId === "revoked" && ++pages === 2) {
            return { effect: "deny", scopes: [], reasonCode: "revoked" };
          }
          return auth.authorizer.decide(input, scoped);
        } },
        hookAttempts: { store: stateStore, collection },
      }));
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      return "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/admin/runs/" + runId + "/hooks";
    }));
    const read = (replica: number, token: string, query = "", ws = "payments", cursor?: string) =>
      fetch(urls[replica] + query, { headers: { authorization: "Bearer " + token, "x-aicr-workspace": ws,
        ...(cursor && { "last-event-id": cursor }) } });
    try {
      const first = await read(0, "admin", "?limit=1");
      expect(first.headers.get("cache-control")).toBe("no-store");
      const data = await first.json();
      expect(JSON.stringify(data)).not.toContain("private-source");
      expect(data).toMatchObject({ next: id(1), details: true, items: [{
        attemptId: id(1), observerFailures: 1, droppedSteps: 3,
          outcome: { value: { format: "text", part: "body", reason: "budget_exceeded" } },
        policy: { initialLimits: { maxBodyBytes: 2048 }, steps: [{ instanceId: "policy", changes: { maxBodyBytes: 512 } }] },
      }] });
      const resumed = await (await read(1, "reader", "/stream", "payments", data.next)).text();
      expect(resumed).toContain(id(2));
      expect(resumed).not.toContain(id(1));
      expect(resumed).not.toMatch(/policy|maxBodyBytes|revision|private-source/u);
      await write(2);
      const update = await (await read(1, "admin", "?cursor=" + id(1))).json();
      expect(update.items).toMatchObject([{ attemptId: id(2), recordVersion: 2, state: "settled" }]);
        expect(JSON.stringify(update)).not.toContain("private-source");
      const revoked = await (await read(1, "revoked", "/stream?limit=1")).text();
      expect(revoked).toContain(id(1));
      expect(revoked).toContain("event: subscription.closed");
      expect(revoked).not.toContain(id(2));
      expect((await read(0, "reader", "", "game")).status).toBe(404);
      expect((await read(1, "admin", "?cursor=another-run:1")).status).toBe(400);
      clock.advance(86_400_000);
      expect((await read(1, "admin", "/stream", "payments", data.next)).status).toBe(410);
      expect((await read(0, "reader")).status).toBe(410);
    } finally {
      a.close();
      b.close();
    }
  });

  it("serves cross-replica SSE with Last-Event-ID resume, secret-redacted content with no-store, instant revocation, 7-day 410 expiry, low-cardinality Prometheus & OTLP export (T04, T08, T94)", async () => {
    const clock = new FakeClock(Date.parse("2026-04-10T10:00:00Z"));
    const dbPath = join(testDir, "p11.sqlite");
    const blobRoot = join(testDir, "p11-blobs");

    // Two separate replica handlers sharing the same SQLite + encrypted BlobStore!
    const sqliteA = createSqliteStorageBundle({ dbPath, now: () => clock.now() });
    const sqliteB = createSqliteStorageBundle({ dbPath, now: () => clock.now() });
    const fsA = createFilesystemBlobStore({ rootDir: blobRoot, now: () => clock.now() });
    const fsB = createFilesystemBlobStore({ rootDir: blobRoot, now: () => clock.now() });

    const tlA = new TimelineStore({
      stateStore: sqliteA.stateStore,
      blobStore: fsA.blobStore,
      now: () => clock.now(),
      onSetRunScopeExpiry: (s, e) => fsA.keyService.shortenScopeExpiry(s, e),
      onDestroyRunScope: (s) => fsA.keyService.revokeAndDestroyScopeKey(s),
    });
    const tlB = new TimelineStore({
      stateStore: sqliteB.stateStore,
      blobStore: fsB.blobStore,
      now: () => clock.now(),
    });

    // OTLP loopback receiver
    const otlpReceived: unknown[] = [];
    const otlpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Buffer));
      otlpReceived.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
    servers.push(otlpServer);
    await new Promise<void>((r) => otlpServer.listen(0, "127.0.0.1", r));
    const otlpPort = (otlpServer.address() as AddressInfo).port;

    const obs = createObservabilityBundle({ otlpEndpointUrl: `http://127.0.0.1:${otlpPort}` });
    const ws = "payments" as WorkspaceUid;
    const call = makeCall(ws);

    const viewerToken = "tok_viewer_payments";
    const streamingToken = "tok_streaming_payments";
    const otherWsToken = "tok_viewer_game";
    const auth = createLocalAuthBundle({
      now: () => clock.now(),
      users: [],
      apiTokens: [
        { tokenId: "v-pay", tokenSha256: hashApiToken(viewerToken), audience: "admin-api", workspaces: ["payments"], scopes: ["workspace_viewer"] },
        { tokenId: "v-game", tokenSha256: hashApiToken(otherWsToken), audience: "admin-api", workspaces: ["game"], scopes: ["workspace_viewer"] },
        { tokenId: "v-stream", tokenSha256: hashApiToken(streamingToken), audience: "admin-api", workspaces: ["payments"], scopes: ["workspace_viewer"] },
      ],
    });

    // Record metrics (attempting to pass high-cardinality runId MUST be stripped!) & OTLP spans (prompt stripped!)
    await obs.telemetry.metrics([{ name: "aicr_reviews_total", value: 1, labels: { workspace: "payments", status: "completed", runId: "run-secret-123" } }], call);
    await obs.telemetry.trace([{ name: "review.model_call", model: "gpt-4o-mini", prompt: "CONFIDENTIAL_PROMPT_MUST_STRIP" }], call);
    await obs.telemetry.flush(Date.now() + 5_000, call);

    const promText = await obs.renderPrometheusText();
    expect(promText).toContain('aicr_reviews_total{status="completed"} 1');
    expect(promText).not.toContain("run-secret-123"); // Low-cardinality guard verified!
    expect(otlpReceived).toHaveLength(1);
    expect(otlpReceived[0]).toMatchObject({ resourceSpans: [{ scopeSpans: [{ spans: [{
      traceId: expect.stringMatching(/^[a-f0-9]{32}$/u),
      spanId: expect.stringMatching(/^[a-f0-9]{16}$/u),
      name: "review.model_call",
      startTimeUnixNano: expect.stringMatching(/^\d+$/u),
    }] }] }] });
    expect(JSON.stringify(otlpReceived[0])).not.toContain("CONFIDENTIAL_PROMPT_MUST_STRIP");

    // Emit 3 timeline events on Replica A (including a leaked secret that MUST be redacted!)
    await tlA.initRun({ runId: "run-live-1", workspaceUid: ws, retentionDays: 7 }, call);
    const e1 = await tlA.appendEvent({ runId: "run-live-1", workspaceUid: ws, producerId: "w1", localSeq: 1, executionId: "ex1", attemptId: "a1", nodeId: "primary", type: "model.request", content: "Prompt with AKIAIOSFODNN7EXAMPLE" }, call);
    const callEvent = await tlA.appendEvent({ runId: "run-live-1", workspaceUid: ws, producerId: "w1", localSeq: 2, executionId: "ex1", attemptId: "a1", nodeId: "spec:migration", parentId: "primary", type: "tool.call",
      content: JSON.stringify({ name: "aicr.fetch_more_context", toolCallId: "private-id", args: {
        path: "src/entry.ts", startLine: 20, endLine: 30, extra: "PRIVATE_CONTENT",
      } }) }, call);
    await tlA.appendEvent({ runId: "run-live-1", workspaceUid: ws, producerId: "w1", localSeq: 3, executionId: "ex1", attemptId: "a1", nodeId: "primary", type: "run.completed", content: "Finished" }, call);
    await tlA.markAnalysisFinished("run-live-1", call);

    // Start Replica A and Replica B HTTP servers
    const serverA = createServer(createLiveDetailsHandler({ timelineStore: tlA, requestVerifier: auth.requestVerifier, authorizer: auth.authorizer, renderPrometheusMetrics: () => obs.renderPrometheusText() }));
    const serverB = createServer(createLiveDetailsHandler({ timelineStore: tlB, requestVerifier: auth.requestVerifier, authorizer: auth.authorizer }));
    servers.push(serverA, serverB);
    await new Promise<void>((r) => serverA.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => serverB.listen(0, "127.0.0.1", r));
    const portA = (serverA.address() as AddressInfo).port;
    const portB = (serverB.address() as AddressInfo).port;

    try {
      // 1. Prometheus /metrics endpoint works
      const metricsResp = await fetch(`http://127.0.0.1:${portA}/metrics`);
      expect(metricsResp.status).toBe(200);
      expect(await metricsResp.text()).toContain("aicr_reviews_total");

      // 2. Authorized viewer fetches timeline & redacted content (Cache-Control: no-store!)
      const contentResp = await fetch(`http://127.0.0.1:${portA}/api/admin/runs/run-live-1/content/${e1.bodyRef}`, {
        headers: { authorization: `Bearer ${viewerToken}`, "x-aicr-workspace": "payments" },
      });
      expect(contentResp.status).toBe(200);
      expect(contentResp.headers.get("cache-control")).toBe("no-store");
      const contentBody = await contentResp.text();
      expect(contentBody).toContain("[REDACTED:aws_access_key]");
      expect(contentBody).not.toContain("AKIAIOSFODNN7EXAMPLE");

      // 3. Cross-workspace user cannot read payments content even with direct bodyRef URL!
      const crossResp = await fetch(`http://127.0.0.1:${portA}/api/admin/runs/run-live-1/content/${e1.bodyRef}`, {
        headers: { authorization: `Bearer ${otherWsToken}`, "x-aicr-workspace": "payments" },
      });
      expect(crossResp.status).toBe(403);

      // 4. Cross-replica SSE reconnect on Replica B with `Last-Event-ID: 1` delivers ONLY seq 2 & 3 (zero dup/loss!)
      const sseResp = await fetch(`http://127.0.0.1:${portB}/api/admin/runs/run-live-1/stream`, {
        headers: { authorization: `Bearer ${viewerToken}`, "x-aicr-workspace": "payments", "last-event-id": "1" },
      });
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseResp.text();
      expect(sseText).not.toContain("id: 1\n");
      expect(sseText).toContain("id: 2\n");
      expect(sseText).toContain("id: 3\n");
      expect(sseText).toContain("src/entry.ts:20–30");
      expect(sseText).not.toMatch(/PRIVATE_CONTENT|private-id/u);
      const page = await fetch(`http://127.0.0.1:${portA}/api/admin/runs/run-live-1/timeline?afterSeq=1&limit=1`, {
        headers: { authorization: `Bearer ${viewerToken}`, "x-aicr-workspace": "payments" },
      });
      expect(await page.json()).toMatchObject({ events: [{ seq: 2, summary: callEvent.summary }] });

      // Subscribe on B before A publishes. Revocation closes the already open stream before the next batch.
      await tlA.initRun({ runId: "run-live-2", workspaceUid: ws, retentionDays: 7 }, call);
      const live = await fetch(`http://127.0.0.1:${portB}/api/admin/runs/run-live-2/stream`, {
        headers: { authorization: `Bearer ${streamingToken}`, "x-aicr-workspace": "payments" },
      });
      expect(live.status).toBe(200);
      const reader = live.body!.getReader();
      const decoder = new TextDecoder();
      try {
        await tlA.appendEvent({ runId: "run-live-2", workspaceUid: ws, producerId: "w1", localSeq: 1,
          executionId: "ex2", attemptId: "a1", nodeId: "primary", type: "model.request" }, call);
        let streamed = "";
        while (!streamed.includes("id: 1\n")) {
          const received = await reader.read();
          if (received.done) break;
          streamed += decoder.decode(received.value, { stream: true });
        }
        expect(streamed).toContain("event: model.request");
        auth.revokeToken("v-stream");
        await tlA.appendEvent({ runId: "run-live-2", workspaceUid: ws, producerId: "w1", localSeq: 2,
          executionId: "ex2", attemptId: "a1", nodeId: "primary", type: "private.event" }, call);
        for (;;) {
          const received = await reader.read();
          if (received.done) break;
          streamed += decoder.decode(received.value, { stream: true });
        }
        expect(streamed).toContain("event: subscription.closed");
        expect(streamed).toContain('"status":403');
        expect(streamed).not.toContain("id: 2\n");
      } finally {
        await reader.cancel();
      }

      // 5. Advance 7 days -> immediate 410 Gone on Replica B!
      clock.advance(7 * 86_400_000 + 1_000);
      const expiredResp = await fetch(`http://127.0.0.1:${portB}/api/admin/runs/run-live-1/timeline`, {
        headers: { authorization: `Bearer ${viewerToken}`, "x-aicr-workspace": "payments" },
      });
      expect(expiredResp.status).toBe(410);

      // 6. Token revocation immediately returns 403!
      auth.revokeToken("v-pay");
      const revokedResp = await fetch(`http://127.0.0.1:${portA}/api/admin/runs/run-live-1/timeline`, {
        headers: { authorization: `Bearer ${viewerToken}`, "x-aicr-workspace": "payments" },
      });
      expect(revokedResp.status).toBe(403);
    } finally {
      await obs.shutdown();
      sqliteA.close();
      sqliteB.close();
    }
  });
});
