import { createHash, createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildKnowledgeScopeKey } from "@aicr/knowledge";
import { createLocalAuthBundle, hashApiToken, hashPassword } from "@aicr/plugin-auth-local";
import { createNativeSandbox } from "@aicr/plugin-sandbox-native";
import {
  ErrorCode,
  type BindingId,
  type Call,
  type InstanceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import { FakeClock } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { checkSourceEventConflict, computeAdmissionKeys } from "@aicr/review";

import { createRestrictedEgress, isPrivateIpAddress } from "../src/egress/restricted-egress.js";

const TMP_ROOT = resolve("build/tmp/p03-storage-auth-sandbox");

function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    operationId: `op-${Math.random().toString(36).slice(2, 10)}`,
    traceId: "trace-p03",
    scope: {
      workspaceUid: "ws-payments" as WorkspaceUid,
      instanceId: "inst-1" as InstanceId,
      generation: "gen-1",
    },
    fence: 1,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("P03 — SQLite storage, encrypted filesystem blobs, local auth, native sandbox, restricted egress", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("an already running filesystem replica sees subsequently created keys and revocations", async () => {
    const rootDir = join(testDir, "shared-content");
    const a = createFilesystemBlobStore({ rootDir }).keyService;
    const b = createFilesystemBlobStore({ rootDir }).keyService;
    const first = await a.getOrCreateScopeKey("scope-a");
    const second = await b.getOrCreateScopeKey("scope-b");
    expect(b.resolveDecryptKey("scope-a")).toEqual(first);
    expect(a.resolveDecryptKey("scope-b")).toEqual(second);
    expect(await b.getOrCreateScopeKey("scope-a")).toEqual(first);

    await b.revokeAndDestroyScopeKey("scope-a");
    expect(() => a.resolveDecryptKey("scope-a")).toThrow(ErrorCode.Denied);
    await expect(a.getOrCreateScopeKey("scope-a")).rejects.toThrow(ErrorCode.Denied);
    expect(a.resolveDecryptKey("scope-b")).toEqual(second);
  });

  it("SQLite StateStore/ConfigStore/Queue/SessionStore: CAS rollback, lease takeover fencing, and restart recovery", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const dbPath = join(testDir, "platform.sqlite");
    const call = makeCall();

    const bundle1 = createSqliteStorageBundle({ dbPath, now: () => clock.now() });

    // 1. Atomic CAS commit + precondition failure rollback across two workspaces
    await bundle1.stateStore.commit(
      {
        preconditions: [{ collection: "reviews", key: "payments:r1", expectedVersion: null }],
        mutations: [
          { collection: "reviews", op: "put", key: "payments:r1", value: { status: "queued" } },
          { collection: "reviews", op: "put", key: "game:r1", value: { status: "queued" } },
        ],
        outbox: [{ key: "out-r1", topic: "review.execute", payload: { runId: "r1" }, dueAt: clock.now() }],
      },
      call,
    );

    // Precondition mismatch must roll back ALL mutations in the same commit
    await expect(
      bundle1.stateStore.commit(
        {
          preconditions: [{ collection: "reviews", key: "payments:r1", expectedVersion: 99 }],
          mutations: [
            { collection: "reviews", op: "put", key: "payments:r2", value: { status: "should_not_exist" } },
          ],
        },
        call,
      ),
    ).rejects.toThrow(ErrorCode.Conflict);
    expect(await bundle1.stateStore.read({ collection: "reviews", key: "payments:r2" }, call)).toBeNull();

    // 2. Queue dedup, lease claim, TTL expiry takeover incrementing fence, and stale-fence rejection
    const enq1 = await bundle1.queue.enqueue(
      { topic: "review.run", key: "dedup-1", payload: { runId: "r1" }, dueAt: clock.now(), priority: 10 },
      call,
    );
    const enq2 = await bundle1.queue.enqueue(
      { topic: "review.run", key: "dedup-1", payload: { runId: "r1" }, dueAt: clock.now(), priority: 10 },
      call,
    );
    expect(enq2.id).toBe(enq1.id);
    expect(enq2.reasonCode).toBe("deduplicated");

    const lease1 = await bundle1.queue.claim({ holderId: "worker-A", ttlMs: 5_000, topics: ["review.run"] }, call);
    expect(lease1).not.toBeNull();
    expect(lease1!.fence).toBe(1);

    // Worker-B cannot steal active lease
    expect(await bundle1.queue.claim({ holderId: "worker-B", ttlMs: 5_000, topics: ["review.run"] }, call)).toBeNull();

    // Lease expires -> Worker-B takes over with fence=2
    clock.advance(6_000);
    const lease2 = await bundle1.queue.claim({ holderId: "worker-B", ttlMs: 5_000, topics: ["review.run"] }, call);
    expect(lease2).not.toBeNull();
    expect(lease2!.holderId).toBe("worker-B");
    expect(lease2!.fence).toBe(2);

    // Worker-B writes state with fence=2; stale Worker-A (fence=1) is rejected on both queue ack and state commit
    await bundle1.stateStore.commit(
      {
        preconditions: [{ collection: "reviews", key: "payments:r1", expectedVersion: 1, expectedFence: 1 }],
        lease: { jobId: lease2!.job.jobId, leaseId: lease2!.leaseId, holderId: lease2!.holderId, fence: lease2!.fence },
        mutations: [{ collection: "reviews", op: "put", key: "payments:r1", value: { status: "running", owner: "worker-B" } }],
      },
      makeCall({ fence: 2 }),
    );
    await expect(
      bundle1.queue.ack({ leaseId: lease1!.leaseId, fence: lease1!.fence }, call),
    ).rejects.toThrow(ErrorCode.LostLease);
    await expect(
      bundle1.stateStore.commit(
        {
          preconditions: [{ collection: "reviews", key: "payments:r1", expectedVersion: 2 }],
          mutations: [{ collection: "reviews", op: "put", key: "payments:r1", value: { status: "corrupted_by_A" } }],
        },
        makeCall({ fence: 1 }),
      ),
    ).rejects.toThrow(ErrorCode.LostLease);

    // 3. ConfigStore staging + CAS publish + SessionStore rotation
    const staged = await bundle1.configStore.stage(
      { operationId: "cfg-op-1", inputDigest: "sha256:v1", payload: { maxTurns: 512 } },
      call,
    );
    const pub1 = await bundle1.configStore.publish({ candidateId: staged.candidateId, expectedGeneration: null }, call);
    expect(pub1.id).toBe("gen-1");
    await expect(
      bundle1.configStore.publish({ candidateId: staged.candidateId, expectedGeneration: null }, call),
    ).rejects.toThrow(ErrorCode.Conflict);

    const sess = await bundle1.sessionStore.issue(
      {
        principal: { domain: "local", externalId: "alice", authStrength: "password", scopes: ["workspace_admin"] },
        expiresAt: clock.now() + 60_000,
      },
      call,
    );
    const rotated = await bundle1.sessionStore.rotate(
      { sessionId: sess.sessionId, expectedVersion: 1, expiresAt: clock.now() + 120_000 },
      call,
    );
    expect(rotated.version).toBe(2);

    // 4. Simulate process crash/restart: close DB and reopen from disk
    bundle1.close();
    const bundle2 = createSqliteStorageBundle({ dbPath, now: () => clock.now() });
    try {
      const recoveredRow = await bundle2.stateStore.read<{ readonly owner: string }>(
        { collection: "reviews", key: "payments:r1" },
        call,
      );
      expect(recoveredRow?.value.owner).toBe("worker-B");
      expect(recoveredRow?.fence).toBe(2);
      const queuedOutbox = await bundle2.queue.claim({ holderId: "worker-B", ttlMs: 5_000, topics: ["review.execute"] }, call);
      expect(queuedOutbox?.job.key).toBe("out-r1");
      await bundle2.queue.ack(queuedOutbox!, call);
      const snap = await bundle2.configStore.get("gen-1", call);
      expect(snap?.payload).toEqual({ maxTurns: 512 });

      // Worker-B finishes after restart with matching fence
      await bundle2.queue.ack({ leaseId: lease2!.leaseId, fence: lease2!.fence }, call);
      expect(await bundle2.queue.claim({ holderId: "worker-C", ttlMs: 5_000 }, call)).toBeNull();
    } finally {
      bundle2.close();
    }
  });

  it("Local Auth (T17): password login, scoped API token, raw HMAC webhook, workspace isolation & instant revocation", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const call = makeCall();
    const rawWebhookPayload = Buffer.from('{"action":"opened","pull_request":{"number":42}}', "utf8");
    const rawBodies = new Map<string, Uint8Array>([["body-1", rawWebhookPayload]]);
    const webhookSecret = "whsec_test_secret_123456";
    const apiTokenPlain = "aicr_tok_payments_submit_999";

    const auth = createLocalAuthBundle({
      now: () => clock.now(),
      users: [
        {
          username: "alice",
          passwordHash: hashPassword("StrongPass#2026"),
          role: "workspace_admin",
          workspaces: ["payments"],
        },
        {
          username: "bob",
          passwordHash: hashPassword("ViewerPass#2026"),
          role: "workspace_viewer",
          workspaces: ["payments"],
        },
      ],
      apiTokens: [
        {
          tokenId: "tok-1",
          tokenSha256: hashApiToken(apiTokenPlain),
          audience: "machine-api",
          workspaces: ["payments"],
          scopes: ["review:create", "review:read"],
          expiresAt: clock.now() + 3_600_000,
        },
      ],
      webhookSecrets: { "github-main": webhookSecret },
      readRawBody: (id) => rawBodies.get(id),
    });

    // Empty password rejected at hash and login
    expect(() => hashPassword("")).toThrow(ErrorCode.InvalidContract);
    const begin1 = await auth.authenticator.begin({ methodId: "local-password", transactionId: "tx-1" }, call);
    expect(begin1.kind).toBe("challenge");
    const wrongPass = await auth.authenticator.respond(
      { challengeId: "tx-1", responseHandle: JSON.stringify({ username: "alice", password: "wrong" }) },
      call,
    );
    expect(wrongPass.kind).toBe("denied");

    // Valid viewer login -> can read payments, denied write in payments, denied cross-workspace game, denied platform admin
    await auth.authenticator.begin({ methodId: "local-password", transactionId: "tx-2" }, call);
    const bobLogin = await auth.authenticator.respond(
      { challengeId: "tx-2", responseHandle: JSON.stringify({ username: "bob", password: "ViewerPass#2026" }) },
      call,
    );
    expect(bobLogin.kind).toBe("verified");
    if (bobLogin.kind !== "verified") throw new Error("expected verified");

    expect((await auth.authorizer.decide({ subject: bobLogin.principal, action: "review:read", resource: "workspace:payments/runs/1" }, call)).effect).toBe("allow");
    expect((await auth.authorizer.decide({ subject: bobLogin.principal, action: "review:cancel", resource: "workspace:payments/runs/1" }, call)).effect).toBe("deny");
    expect((await auth.authorizer.decide({ subject: bobLogin.principal, action: "review:read", resource: "workspace:game/runs/1" }, call)).effect).toBe("deny");
    expect((await auth.authorizer.decide({ subject: bobLogin.principal, action: "platform:plugins:write", resource: "platform/plugins" }, call)).effect).toBe("deny");

    // Instant principal revocation takes effect immediately
    auth.revokePrincipal("local:bob");
    expect((await auth.authorizer.decide({ subject: bobLogin.principal, action: "review:read", resource: "workspace:payments/runs/1" }, call)).effect).toBe("deny");

    // Scoped API token + audience enforcement + instant token revocation
    const tokPrincipal = await auth.requestVerifier.verifyToken({ tokenHandle: apiTokenPlain, audience: "machine-api" }, call);
    expect((await auth.authorizer.decide({ subject: tokPrincipal, action: "review:create", resource: "workspace:payments/reviews" }, call)).effect).toBe("allow");
    expect((await auth.authorizer.decide({ subject: tokPrincipal, action: "review:create", resource: "workspace:game/reviews" }, call)).effect).toBe("deny");
    await expect(auth.requestVerifier.verifyToken({ tokenHandle: apiTokenPlain, audience: "admin-api" }, call)).rejects.toThrow(ErrorCode.Denied);

    auth.revokeToken("tok-1");
    await expect(auth.requestVerifier.verifyToken({ tokenHandle: apiTokenPlain, audience: "machine-api" }, call)).rejects.toThrow(ErrorCode.Denied);

    // Raw-byte HMAC-SHA256 webhook verification (tampered signature fails, valid passes)
    const validSig = "sha256=" + createHmac("sha256", webhookSecret).update(rawWebhookPayload).digest("hex");
    const bodyRef = {
      id: "body-1",
      kind: "inline" as const,
      digest: createHash("sha256").update(rawWebhookPayload).digest("hex"),
      byteLength: rawWebhookPayload.byteLength,
      mediaType: "application/json",
    };
    const whPrincipal = await auth.requestVerifier.verifyRaw(
      { headers: { "x-hub-signature-256": validSig, "x-aicr-source-id": "github-main" }, bodyRef },
      call,
    );
    expect(whPrincipal.domain).toBe("webhook");
    await expect(
      auth.requestVerifier.verifyRaw(
        { headers: { "x-hub-signature-256": "sha256=deadbeef", "x-aicr-source-id": "github-main" }, bodyRef },
        call,
      ),
    ).rejects.toThrow(ErrorCode.Denied);
  });

  it("keeps replay bytes and ranges across restarts for compressed checkpoints and legacy objects", async () => {
    const rootDir = join(testDir, "snapshots");
    const { blobStore } = createFilesystemBlobStore({ rootDir });
    const call = makeCall();
    const body = Buffer.from("检查点\n" + "a".repeat(8192) + "\n结束");
    const digest = createHash("sha256").update(body).digest("hex");
    for (const mediaType of ["application/json", "text/plain; charset=utf-8", "application/octet-stream"]) {
      const { uploadId } = await blobStore.begin({ scope: "timeline:ws:run", mediaType }, call);
      const { partRef } = await blobStore.part({ uploadId, index: 1, digest, body }, call);
      const { version } = await blobStore.complete({ uploadId, parts: [partRef] }, call);
      const dir = join(rootDir, "objects", version);
      const file = join(dir, "record.json");
      const meta = JSON.parse(readFileSync(file, "utf8"));
      const stored = readFileSync(join(dir, "body.enc")).length;
      const reader = createFilesystemBlobStore({ rootDir }).blobStore;
      const read = async (range?: { start: number; end: number; unit: "bytes" | "lines" }) => {
        const chunks = [];
        for await (const part of reader.read({ version, ...(range ? { range } : {}) }, call)) chunks.push(part);
        return Buffer.concat(chunks);
      };
      expect(await reader.head(version, call)).toMatchObject({ digest, byteLength: body.length, mediaType });
      expect(await read()).toEqual(body);
      expect(await read({ start: 2, end: 12, unit: "bytes" })).toEqual(body.subarray(2, 12));
      expect((await read({ start: 3, end: 3, unit: "lines" })).toString()).toBe("结束");
      if (mediaType === "application/octet-stream") {
        expect(meta.compression).toBeUndefined();
        expect(stored).toBe(body.length);
      } else {
        expect(stored).toBeLessThan(body.length / 4);
        for (const invalid of [{ byteLength: 2 }, { byteLength: body.length + 1 }, { compression: "unknown" }]) {
          writeFileSync(file, JSON.stringify({ ...meta, ...invalid }));
          await expect(read()).rejects.toMatchObject({ messageKey: "errors.blob_corrupted" });
        }
      }
    }
  });

  it("Encrypted Filesystem BlobStore & LocalKeyAndDeletionService (T19, T95): AES-256-GCM, range reads, expiry denial & backup-restore deletion replay", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const call = makeCall();
    const blobRoot = join(testDir, "blobs");
    const keyDir = join(testDir, "keys");
    const ledgerDir = join(testDir, "deletion-ledger");

    const { blobStore, keyService } = createFilesystemBlobStore({
      rootDir: blobRoot,
      keyStoreDir: keyDir,
      deletionLedgerDir: ledgerDir,
      now: () => clock.now(),
    });

    const caps = await blobStore.capabilities(call);
    expect(caps.eligibleForPrivateContent).toBe(true);

    // Chunked upload with conditional if_not_exists
    const upload = await blobStore.begin(
      { scope: "ws:payments:plugin:wiki", mediaType: "text/plain", expiresAt: clock.now() + 7 * 86_400_000 },
      call,
    );
    const p1 = Buffer.from("line1: confidential payment token\nline2: alpha\n", "utf8");
    const p2 = Buffer.from("line3: beta\nline4: gamma\n", "utf8");
    const ref1 = await blobStore.part(
      { uploadId: upload.uploadId, index: 1, digest: createHash("sha256").update(p1).digest("hex"), body: p1 },
      call,
    );
    const ref2 = await blobStore.part(
      { uploadId: upload.uploadId, index: 2, digest: createHash("sha256").update(p2).digest("hex"), body: p2 },
      call,
    );
    expect(readdirSync(join(blobRoot, "uploads"))).toHaveLength(0);
    const completed = await blobStore.complete(
      { uploadId: upload.uploadId, parts: [ref1.partRef, ref2.partRef], condition: "if_not_exists" },
      call,
    );

    // Raw ciphertext on disk MUST NOT contain plaintext!
    const rawOnDisk = readFileSync(join(blobRoot, "objects", completed.version, "body.enc")).toString("utf8");
    expect(rawOnDisk).not.toContain("confidential payment token");

    // Line-range read returns exact lines 2..3
    const chunks: Buffer[] = [];
    for await (const c of blobStore.read({ version: completed.version, range: { start: 2, end: 3, unit: "lines" } }, call)) {
      chunks.push(Buffer.from(c));
    }
    expect(Buffer.concat(chunks).toString("utf8")).toBe("line2: alpha\nline3: beta");

    // Snapshot backup of blobs + keys BEFORE revocation (simulating pre-delete DB/volume backup)
    const backupBlobs = join(testDir, "backup-blobs");
    const backupKeys = join(testDir, "backup-keys");
    cpSync(blobRoot, backupBlobs, { recursive: true });
    cpSync(keyDir, backupKeys, { recursive: true });

    // Shorten expiry to 1 day from now -> after 2 days decryption MUST fail even before physical sweep
    await keyService.shortenScopeExpiry("ws:payments:plugin:wiki", clock.now() + 86_400_000);
    clock.advance(2 * 86_400_000);
    await expect(async () => {
      for await (const _c of blobStore.read({ version: completed.version }, call)) {
        // should throw
      }
    }).rejects.toThrow(ErrorCode.Expired);

    // Restore OLD backup blobs + OLD backup keys alongside the INDEPENDENT deletion ledger -> MUST NOT resurrect!
    const restored = createFilesystemBlobStore({
      rootDir: backupBlobs,
      keyStoreDir: backupKeys,
      deletionLedgerDir: ledgerDir,
      now: () => clock.now(),
    });
    await expect(async () => {
      for await (const _c of restored.blobStore.read({ version: completed.version }, call)) {
        // should throw Expired because independent deletion ledger was replayed!
      }
    }).rejects.toThrow(ErrorCode.Expired);
  });

  it("Native Sandbox (T18): refuses downgrade from container/restricted_process, runs allowlisted program, and leaves zero residuals", async () => {
    const call = makeCall();
    const sandbox = createNativeSandbox({
      baseTempDir: join(testDir, "sandboxes"),
      approvedPrograms: { node: process.execPath },
    });

    const caps = await sandbox.probe(call);
    expect(caps.isolationLevel).toBe("native");

    // Strict negotiation: NEVER downgrade container or restricted_process to native!
    await expect(
      sandbox.negotiate(
        {
          required: { requiredIsolation: "container", allowNetwork: false, timeoutMs: 5_000, memoryMb: 256 },
          available: caps,
        },
        call,
      ),
    ).rejects.toThrow(ErrorCode.SandboxUnavailable);
    await expect(
      sandbox.negotiate(
        {
          required: { requiredIsolation: "restricted_process", allowNetwork: false, timeoutMs: 5_000, memoryMb: 256 },
          available: caps,
        },
        call,
      ),
    ).rejects.toThrow(ErrorCode.SandboxUnavailable);

    const profile = await sandbox.negotiate(
      { required: { requiredIsolation: "native", allowNetwork: true, timeoutMs: 5_000, memoryMb: 256 }, available: caps },
      call,
    );
    const ref = await sandbox.prepare({ profile }, call);
    expect(existsSync(ref.workDirRef)).toBe(true);

    // Unapproved program refused
    await expect(async () => {
      for await (const _ev of sandbox.spawn({ ref, programId: "bash", args: ["-c", "echo hi"] }, call)) {
        // should throw
      }
    }).rejects.toThrow(ErrorCode.Denied);

    // Approved program executes cleanly
    let stdout = "";
    let exitCode = -1;
    for await (const ev of sandbox.spawn({ ref, programId: "node", args: ["-e", "console.log('sandbox-ok')"] }, call)) {
      if (ev.kind === "stdout") stdout += ev.data;
      if (ev.kind === "exit") exitCode = ev.exitCode;
    }
    expect(stdout.trim()).toBe("sandbox-ok");
    expect(exitCode).toBe(0);

    await sandbox.dispose(ref, call);
    expect(existsSync(ref.workDirRef)).toBe(false);
  });

  it("RestrictedEgress (T19, T90): SSRF private-IP block, host credential injection, optional status negotiation & loopback delivery", async () => {
    expect(isPrivateIpAddress("127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("169.254.169.254")).toBe(true);
    expect(isPrivateIpAddress("10.1.2.3")).toBe(true);
    expect(isPrivateIpAddress("192.168.1.1")).toBe(true);
    expect(isPrivateIpAddress("::1")).toBe(true);
    expect(isPrivateIpAddress("93.184.216.34")).toBe(false);

    const received: { readonly url: string; readonly auth: string | undefined; readonly idem: string | undefined }[] = [];
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      received.push({
        url,
        auth: req.headers.authorization,
        idem: req.headers["idempotency-key"] as string | undefined,
      });
      if (url.startsWith("/status/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "confirmed", remoteRef: "ext-99" }));
        return;
      }
      if (url === "/async") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ext-1" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    try {
      const call = makeCall();
      let revoked = false;
      const checkAuthorized = () => {
        if (revoked) throw new Error(`${ErrorCode.Denied}: revoked`);
      };

      // 1. SSRF destination resolving to private IP without allowPrivateNetwork MUST be rejected
      const ssrfEgress = createRestrictedEgress(
        {
          destinations: new Map([
            [
              "evil-metadata",
              { id: "evil-metadata" as BindingId, url: `http://127.0.0.1:${port}/deliver`, allowedMethods: ["POST"] },
            ],
          ]),
          resolveCredential: async () => ({ authorization: "Bearer host-secret-never-exposed" }),
          renderPayload: async ({ resultRef }) => JSON.stringify({ resultRef }),
          checkAuthorized,
        },
        "evil-metadata" as BindingId,
      );
      expect(ssrfEgress.status).toBeUndefined(); // T90: no statusUrlTemplate -> status port omitted!
      const ssrfIntent = await ssrfEgress.prepare(
        { destination: "evil-metadata" as BindingId, method: "POST", credential: "cred-1" as BindingId, resultRef: "res-1", template: "tpl-1" as BindingId },
        call,
      );
      await expect(ssrfEgress.dispatch({ intentId: ssrfIntent.id, digest: ssrfIntent.digest }, call)).rejects.toThrow(
        ErrorCode.Denied,
      );

      // 2. Explicitly allowlisted loopback destination with status URL supports 202 + status reconciliation (T90)
      const okEgress = createRestrictedEgress(
        {
          destinations: new Map([
            [
              "local-async",
              {
                id: "local-async" as BindingId,
                url: `http://127.0.0.1:${port}/async`,
                statusUrlTemplate: `http://127.0.0.1:${port}/status/{{intentId}}`,
                allowedMethods: ["POST"],
                allowPrivateNetwork: true,
              },
            ],
          ]),
          resolveCredential: async () => ({ authorization: "Bearer host-secret-never-exposed" }),
          renderPayload: async ({ resultRef }) => JSON.stringify({ resultRef }),
          checkAuthorized,
        },
        "local-async" as BindingId,
      );
      expect(typeof okEgress.status).toBe("function");
      const intent = await okEgress.prepare(
        { destination: "local-async" as BindingId, method: "POST", credential: "cred-1" as BindingId, resultRef: "res-2", template: "tpl-1" as BindingId },
        call,
      );
      const rcpt = await okEgress.dispatch({ intentId: intent.id, digest: intent.digest }, call);
      expect(rcpt.state).toBe("unknown");
      expect(rcpt.reasonCode).toBe("accepted_async_202");
      expect(received[0]?.auth).toBe("Bearer host-secret-never-exposed");
      expect(received[0]?.idem).toBe(intent.idempotencyKey);

      const reconciled = await okEgress.status!({ intentId: intent.id, digest: intent.digest }, call);
      expect(reconciled.state).toBe("confirmed");
      expect(reconciled.remoteRef).toBe("ext-99");

      // Revocation blocks dispatch before hitting the network
      revoked = true;
      await expect(okEgress.dispatch({ intentId: intent.id, digest: intent.digest }, call)).rejects.toThrow(
        ErrorCode.Denied,
      );
    } finally {
      server.close();
    }
  });

  it("Admission dedup keys (T88, T89) and Knowledge scope isolation keys", () => {
    const baseIntent: ReviewIntent = {
      sourceInstanceId: "github-1",
      sourceEventId: "evt-100",
      repositoryId: "org/repo",
      sourceRepositoryId: "fork/repo",
      targetKind: "pull_request",
      targetId: "42",
      changeOpenSeq: 1,
      action: "review",
      outputPolicy: "pr_comment",
    };
    const rev = { baseRevision: "aaa", headRevision: "bbb", viewDigest: "view-1" };

    const k1 = computeAdmissionKeys({ workspaceUid: "ws-1" as WorkspaceUid, authScopeDigest: "scope-A", intent: baseIntent, revisions: rev });
    const k1Redelivery = computeAdmissionKeys({ workspaceUid: "ws-1" as WorkspaceUid, authScopeDigest: "scope-A", intent: baseIntent, revisions: rev });
    expect(k1).toEqual(k1Redelivery);

    // Different authScope, reopen seq, or rereview operationId MUST produce distinct businessDedupKeys!
    const kDiffAuth = computeAdmissionKeys({ workspaceUid: "ws-1" as WorkspaceUid, authScopeDigest: "scope-B", intent: baseIntent, revisions: rev });
    const kReopened = computeAdmissionKeys({ workspaceUid: "ws-1" as WorkspaceUid, authScopeDigest: "scope-A", intent: { ...baseIntent, changeOpenSeq: 2 }, revisions: rev });
    const kRereview = computeAdmissionKeys({ workspaceUid: "ws-1" as WorkspaceUid, authScopeDigest: "scope-A", intent: { ...baseIntent, action: "rereview", operationId: "re-1" }, revisions: rev });
    expect(kDiffAuth.businessDedupKey).not.toBe(k1.businessDedupKey);
    expect(kReopened.businessDedupKey).not.toBe(k1.businessDedupKey);
    expect(kRereview.businessDedupKey).not.toBe(k1.businessDedupKey);

    // Same sourceEventId with different payload triggers 409 Conflict (T88)
    expect(() =>
      checkSourceEventConflict(
        { sourceEventKey: k1.sourceEventKey, payloadDigest: "sha256:aaa", runId: "run-1", acceptedAt: 1 },
        "sha256:bbb",
      ),
    ).toThrow(ErrorCode.Conflict);

    // Knowledge scope isolation: formal vs temporary vs untrusted fork run-only
    const sFormal = buildKnowledgeScopeKey({ workspaceUid: "ws-1" as WorkspaceUid, purpose: "formal", permissionDomain: "default", repositoryId: "org/repo" });
    const sTemp = buildKnowledgeScopeKey({ workspaceUid: "ws-1" as WorkspaceUid, purpose: "temporary", permissionDomain: "default", repositoryId: "org/repo", changeIdentity: "pr#42", changeOpenSeq: 1 });
    const sFork = buildKnowledgeScopeKey({ workspaceUid: "ws-1" as WorkspaceUid, purpose: "temporary", permissionDomain: "default", repositoryId: "org/repo", changeIdentity: "pr#42", changeOpenSeq: 1, runId: "run-9", forkRunOnly: true });
    expect(new Set([sFormal, sTemp, sFork]).size).toBe(3);
  });
});
