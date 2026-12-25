import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ErrorCode, type WorkspaceId } from "@aicr/plugin-sdk";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { hashApiToken } from "@aicr/plugin-auth-local";
import { parsePluginPlatformConfig } from "@aicr/runtime";
import { createP4RevisionSource } from "@aicr/plugin-vcs-p4";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";

/**
 * Opt-in strictly READ-ONLY verification against a live Perforce server (Work Block 4: T45, T77–T79, T111).
 * NEVER runs p4 sync, edit, submit, or shelve mutations!
 */
const p4Port = process.env["AICR_P4_LIVE_PORT"];
const p4User = process.env["AICR_P4_LIVE_USER"];
const p4Client = process.env["AICR_P4_LIVE_CLIENT"];
const p4Charset = process.env["AICR_P4_LIVE_CHARSET"] ?? "utf8-bom";
const p4Stream = process.env["AICR_P4_LIVE_STREAM"] ?? "//Prx/Prx_Main";
const p4DepotPrefix = process.env["AICR_P4_LIVE_DEPOT_PREFIX"] ?? "//Prx/Prx_Main/Client/Projects/Prx/Source/LyraGame";
const submittedCl = process.env["AICR_P4_LIVE_SUBMITTED_CL"] ?? "11583";
const shelvedCl = process.env["AICR_P4_LIVE_SHELVED_CL"] ?? "9974";
const pgUrl = process.env["AICR_PG_TEST_URL"];

const hasLiveP4 = Boolean(p4Port && p4User && p4Client);
const openServers: Server[] = [];
const tempDirs: string[] = [];

function listenServer(server: Server): Promise<number> {
  openServers.push(server);
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error("expected port"));
      else resolvePort(addr.port);
    });
  });
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (srv) => new Promise<void>((res) => { srv.closeAllConnections(); srv.close(() => res()); }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe.skipIf(!hasLiveP4)("P19 Work Block 4 — Real P4D 2026.1 Read-Only Verification & Dual-DB Formal Review (T45, T77–T79, T111)", () => {
  it("verifies real P4 stream/view pinning, minimal submitted @CL & shelved @=CL reads, cross-workspace isolation, and SQLite + PostgreSQL formal P4 review", async () => {
    const p4Source = createP4RevisionSource({
      workspaceRepositories: {
        "ws-p4-live": {
          "prx/main": {
            depotPrefix: p4DepotPrefix,
            streamName: p4Stream,
            viewMappings: [
              `${p4DepotPrefix}/Character/... //aicr-fixed-prx/Character/...`,
              `${p4DepotPrefix}/Tests/Characters/... //aicr-fixed-prx/Tests/Characters/...`,
              `${p4DepotPrefix}/VoxelVisibility/... //aicr-fixed-prx/VoxelVisibility/...`,
            ],
            fixedView: {
              name: p4Stream,
              client: "aicr-fixed-prx",
              insensitive: false,
              mappings: [
                `${p4DepotPrefix}/Character/... //aicr-fixed-prx/Character/...`,
                `${p4DepotPrefix}/Tests/Characters/... //aicr-fixed-prx/Tests/Characters/...`,
                `${p4DepotPrefix}/VoxelVisibility/... //aicr-fixed-prx/VoxelVisibility/...`,
              ],
              limits: [],
            },
            p4Port: p4Port!,
            p4User: p4User!,
            p4Client: p4Client!,
            p4Charset,
          },
        },
      },
    });

    const authCall = createTestCall({ scope: createTestScope({ workspaceId: "ws-p4-live" as WorkspaceId }) });
    const otherCall = createTestCall({ scope: createTestScope({ workspaceId: "ws-other-denied" as WorkspaceId }) });

    // 1. Cross-workspace isolation denies unauthorized access before touching P4 server
    await expect(
      p4Source.source.resolve({ repo: "prx/main", target: { head: `@${submittedCl}` } }, otherCall),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // 2. Resolve committed CL @11583 and auto-discover its real committed baseline CL (strictly read-only)
    const committedRev = await p4Source.source.resolve(
      { repo: "prx/main", target: { head: `@${submittedCl}` } },
      authCall,
    );
    expect(committedRev.kind).toBe("p4");
    expect(committedRev.headRevision).toBe(`@${submittedCl}`);
    expect(committedRev.baseRevision).toMatch(/^@\d+$/u);
    expect(committedRev.viewDigest.length).toBeGreaterThan(8);
    const resolvedBase = committedRev.baseRevision!;

    const committedChangedPage = await p4Source.source.listChanges(
      { repo: "prx/main", base: resolvedBase, head: `@${submittedCl}` },
      authCall,
    );
    const committedChanged = committedChangedPage.items;
    expect(committedChanged.length).toBeGreaterThan(0);

    const committedDiffRef = await p4Source.source.diff(
      { repo: "prx/main", base: resolvedBase, head: `@${submittedCl}`, limit: { currency: "USD", maxBytes: 512 * 1024 } },
      authCall,
    );
    const committedDiffBuf = p4Source.readCachedBody(committedDiffRef.id);
    expect((committedDiffBuf?.byteLength ?? 0) > 0).toBe(true);

    // 3. Minimal single-file pinned read at committed @11583 + path traversal rejection
    const targetPath = committedChanged[0]!.path;
    const pin = {
      binding: "primary-vcs",
      repository: "prx/main",
      version: `@${submittedCl}`,
      viewDigest: committedRev.viewDigest,
      kind: "p4" as const,
      proof: { id: "p4-live-pin", kind: "vcs_pin", digest: committedRev.viewDigest, byteLength: 0, mediaType: "application/json", scope: "p4" },
    };
    const fileItems = await p4Source.source.readMany(
      { pin, items: [{ path: targetPath }], limit: { currency: "USD", maxBytes: 512 * 1024 } },
      authCall,
    );
    expect(fileItems[0]?.state).toBe("ok");
    await expect(
      p4Source.source.readMany({ pin, items: [{ path: "../../outside.txt" }], limit: { currency: "USD", maxBytes: 1024 } }, authCall),
    ).rejects.toMatchObject({ code: ErrorCode.Denied });

    // 4. Read-only shelved CL (@=9974) strict separation from committed baseline (T45, T77)
    const shelfStatus = await p4Source.source.changeStatus(
      { repo: "prx/main", changeRef: { kind: "p4", id: shelvedCl, revision: `@=${shelvedCl}` } },
      authCall,
    );
    expect(["open", "integrated", "closed", "unknown"]).toContain(shelfStatus.state);

    const shelvedRev = await p4Source.source.resolve(
      { repo: "prx/main", target: { base: resolvedBase, head: `@=${shelvedCl}`, shelved: true } },
      authCall,
    );
    expect(shelvedRev.headRevision.startsWith(`@=${shelvedCl}`)).toBe(true);
    expect(shelvedRev.headRevision).not.toBe(committedRev.headRevision);
    const shelvedChangedPage = await p4Source.source.listChanges(
      { repo: "prx/main", base: resolvedBase, head: shelvedRev.headRevision },
      authCall,
    );
    const shelvedChanged = shelvedChangedPage.items;
    expect(shelvedChanged.length).toBeGreaterThan(0);
    // Strict stream view boundary: Docs/System/... outside Source/LyraGame fixed_view must NOT leak in!
    expect(shelvedChanged.some((c) => c.path.includes("Docs/System"))).toBe(false);
    expect(shelvedChanged.some((c) => c.path.includes("VoxelVisibility/"))).toBe(true);

    // 5. Formal end-to-end review through createPluginPlatformServer on BOTH SQLite and PostgreSQL
    const modelServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Buffer));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `p4-live-${randomUUID().slice(0, 8)}`,
          choices: [{ finish_reason: "stop", message: { content: `Verified P4 CL @${submittedCl} (${targetPath}).` } }],
          usage: { prompt_tokens: 240, completion_tokens: 32, total_tokens: 272 },
        }),
      );
    });
    const modelPort = await listenServer(modelServer);

    const backends: readonly ("sqlite" | "postgres")[] = pgUrl ? ["sqlite", "postgres"] : ["sqlite"];
    const backendResults: Record<string, unknown>[] = [];
    for (const backend of backends) {
      const dir = mkdtempSync(join(tmpdir(), `aicr-p4-live-${backend}-`));
      tempDirs.push(dir);
      const ws = `p4live-${backend}-${randomUUID().slice(0, 6)}`;
      const token = `tok-p4-${backend}`;
      const platformConfig = parsePluginPlatformConfig(`
plugin_platform:
  schema_version: "1.0.0"
  storage:
    backend: ${backend}${backend === "postgres" ? "\n    connection_env: AICR_PG_TEST_URL" : ""}
  defaults:
    language: "zh-CN"
  workspaces:
    ${ws}:
      p4_repositories:
        "prx/main":
          port: ${JSON.stringify(p4Port)}
          user: ${JSON.stringify(p4User)}
          depot_prefix: ${JSON.stringify(p4DepotPrefix)}
          stream_name: ${JSON.stringify(p4Stream)}
          fixed_view:
            client: aicr-fixed-prx
            mappings:
              - ${JSON.stringify(`${p4DepotPrefix}/Character/... //aicr-fixed-prx/Character/...`)}
              - ${JSON.stringify(`${p4DepotPrefix}/Tests/Characters/... //aicr-fixed-prx/Tests/Characters/...`)}
              - ${JSON.stringify(`${p4DepotPrefix}/VoxelVisibility/... //aicr-fixed-prx/VoxelVisibility/...`)}
`);
      const server = await createPluginPlatformServer({
        dataDir: join(dir, "data"),
        platformConfig,
        postgresNamespace: ws,
        modelEndpoint: { baseUrl: `http://127.0.0.1:${modelPort}`, apiKey: "loopback" },
        auth: {
          users: [],
          apiTokens: [
            { tokenId: "p4-api", tokenSha256: hashApiToken(token), audience: "machine-api", workspaces: [ws], scopes: ["review:create", "review:read"] },
          ],
        },
      });
      try {
        const headers = { authorization: `Bearer ${token}`, "x-aicr-workspace": ws, "content-type": "application/json" };
        const accepted = await fetch(`${server.url}/api/reviews`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            intent: {
              sourceInstanceId: "p4-live-test",
              sourceEventId: `p4-cl-${submittedCl}-${ws}`,
              repositoryId: "prx/main",
              targetKind: "changelist",
              targetId: submittedCl,
              action: "review",
            },
            targetRef: { base: resolvedBase, head: `@${submittedCl}` },
          }),
        });
        expect(accepted.status).toBe(202);
        const { runId } = (await accepted.json()) as { runId: string };

        let completedStatus = "";
        let summaryText = "";
        await expect
          .poll(
            async () => {
              const r = await fetch(`${server.url}/api/reviews/${runId}`, { headers });
              const body = (await r.json()) as { readonly run?: { readonly status: string; readonly errorCode?: string; readonly report?: { readonly summary: string } } };
              if (body.run?.status === "failed") throw new Error(`P4 live review failed: ${body.run.errorCode}`);
              completedStatus = body.run?.status ?? "";
              summaryText = body.run?.report?.summary ?? "";
              return completedStatus;
            },
            { timeout: 25_000 },
          )
          .toBe("completed");
        backendResults.push({ backend, runId, status: completedStatus, summaryText });
      } finally {
        await server.stop();
      }
    }

    mkdirSync(resolve("build/logs"), { recursive: true });
    writeFileSync(
      resolve("build/logs/p19-real-p4-live.log"),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          server: p4Port,
          stream: p4Stream,
          depotPrefix: p4DepotPrefix,
          submittedCl,
          baseCl: resolvedBase,
          committedChangedFiles: committedChanged.map((c) => c.path),
          committedDiffBytes: committedDiffBuf?.byteLength ?? 0,
          shelvedCl,
          shelvedState: shelfStatus.state,
          shelvedHeadPin: shelvedRev.headRevision,
          shelvedChangedFiles: shelvedChanged.map((c) => c.path),
          dualDbFormalReviews: backendResults,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }, 90_000);
});
