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
    await tlA.appendEvent({ runId: "run-live-1", workspaceUid: ws, producerId: "w1", localSeq: 2, executionId: "ex1", attemptId: "a1", nodeId: "spec:migration", parentId: "primary", type: "tool.call", content: "Inspect migration" }, call);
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
