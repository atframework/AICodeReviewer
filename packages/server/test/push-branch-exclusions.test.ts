import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import type { AdminIngressEventView, AdminQueueJobView } from "@aicr/plugin-sdk/browser";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { createPluginPlatformServer } from "../src/bootstrap/platform-bootstrap.js";
import * as revisionSources from "../src/bootstrap/revision-sources.js";

const providers = ["github", "gitea", "gitlab"] as const;
const key = randomBytes(32);
const secret = "whsec_" + key.toString("base64");
const excluded = "refs/heads/gh-pages";
const allowed = [
  ["refs/tags/gh-pages", "push"], ["refs/notes/gh-pages", "push"],
  ["refs/heads/GH-pages", "push"], ["refs/heads/team/gh-pages", "push"],
  ["refs/heads/main", "push"], ["gh-pages", "pr"],
] as const;

function config(exclusions?: string[]) {
  return parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", host: { excluded_push_branches: exclusions },
    defaults: { knowledge: { periodic_audit: { enabled: false } } },
    workspaces: Object.fromEntries(providers.map((provider) => [provider + "-team", {
      webhooks: [{ provider, secret_env: "AICR_PUSH_SECRET", repositories: ["org/" + provider] }],
    }])),
  } }));
}

function send(url: string, provider: typeof providers[number], ref: string, kind: "push" | "pr" | "forged" | "unbound" = "push") {
  const repo = "org/" + (kind === "unbound" ? "other" : provider);
  const after = randomBytes(20).toString("hex");
  const push = { ref, after, before: "a".repeat(40) };
  const id = randomUUID();
  const pr = kind === "pr";
  const headers: Record<string, string> = { "content-type": "application/json" };
  let body: string;
  if (provider === "gitlab") {
    const project = { path_with_namespace: repo };
    body = JSON.stringify(pr ? { project, object_kind: "merge_request",
      object_attributes: { iid: 7, action: "open", source_branch: ref, last_commit: { id: after } } }
      : { project, object_kind: "push", ...push });
    const timestamp = String(Math.floor(Date.now() / 1000));
    headers["webhook-id"] = id;
    headers["webhook-timestamp"] = timestamp;
    headers["webhook-signature"] = "v1," + createHmac("sha256", key).update([id, timestamp, body].join(".")).digest("base64");
  } else {
    const repository = { full_name: repo };
    body = JSON.stringify(pr ? { repository, action: "opened",
      pull_request: { number: 7, base: { sha: push.before }, head: { sha: after, ref, repo: repository } } }
      : { repository, ...push });
    headers["x-" + provider + "-event"] = pr ? "pull_request" : "push";
    headers["x-" + provider + "-delivery"] = id;
    const mac = createHmac("sha256", secret).update(body).digest("hex");
    if (provider === "github") headers["x-hub-signature-256"] = "sha256=" + mac;
    else headers["x-gitea-signature"] = mac;
  }
  return fetch(url, { method: "POST", headers, body: kind === "forged" ? body + " " : body });
}

it("accepts an empty exclusion list and only accepts short names without whitespace", () => {
  expect(config([]).plugin_platform.host.excluded_push_branches).toEqual([]);
  for (const name of [excluded, "refs/tags/gh-pages", "", "gh pages", "gh-pages "]) expect(() => config([name])).toThrow();
});

it.each([true, false])("filters only authorized push reviews across shared and dedicated routes (configured %s)", async (enabled) => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dataDir = mkdtempSync(join(root, "push-exclusions-"));
  const token = randomUUID();
  const original = revisionSources.configureRevisionSources;
  // Keep real HTTP verification, admission and queue writes. Stop before any Git or model work.
  vi.spyOn(revisionSources, "configureRevisionSources").mockImplementation((input) => {
    const sources = original(input);
    sources.source.resolve = async ({ repo, target }) => ({
      kind: "git", repositoryId: repo, viewDigest: "fixture", headRevision: String(target.head),
    });
    return sources;
  });
  vi.stubEnv("AICR_PUSH_SECRET", secret);
  let server: Awaited<ReturnType<typeof createPluginPlatformServer>> | undefined;
  try {
    server = await createPluginPlatformServer({
      dataDir, platformConfig: config(enabled ? ["gh-pages"] : undefined),
      modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "unused" },
      repositories: Object.fromEntries(providers.map((provider) => ["org/" + provider, dataDir])),
      auth: { users: [], apiTokens: [{ tokenId: "admin", tokenSha256: hashApiToken(token), audience: "admin-api",
        workspaces: ["default", ...providers.map((provider) => provider + "-team")], scopes: ["platform_admin"] }] },
    });
    vi.spyOn(server.pipeline, "processNextJob").mockResolvedValue({ processed: false });
    const submit = vi.spyOn(server.pipeline, "submitReview");
    const { url } = server;
    const items = async <T>(resource: string, workspace: string) => {
      const response = await fetch(url + "/api/admin/" + resource + "?workspace=" + workspace, {
        headers: { authorization: "Bearer " + token },
      });
      expect(response.status).toBe(200);
      return (await response.json() as { items: T[] }).items;
    };
    for (const provider of providers) {
      const workspace = provider + "-team";
      const paths = ["/webhooks/" + provider, "/webhooks/" + workspace + "/" + provider];
      if (enabled) {
        submit.mockClear();
        for (const path of paths) {
          for (const kind of ["forged", "unbound"] as const) expect((await send(url + path, provider, excluded, kind)).status).toBe(401);
          for (const ref of [excluded, "gh-pages"]) {
            const response = await send(url + path, provider, ref);
            expect(response.ok).toBe(true);
            const receipt = await response.json();
            expect(receipt).not.toHaveProperty("runId");
            expect(receipt).toMatchObject({ receiptId: expect.stringMatching(/^ignored-/u) });
          }
        }
        expect(submit).not.toHaveBeenCalled();
        expect(await items<AdminQueueJobView>("queue", workspace)).toEqual([]);
        const events = await items<AdminIngressEventView>("events", workspace);
        for (const path of paths) {
          const ignored = events.filter((event) => event.path === path && event.status === "ignored");
          expect(ignored).toHaveLength(2);
          for (const event of ignored) {
            expect(event).toMatchObject({ workspaceUid: workspace, repositoryId: "org/" + provider,
              eventType: "push:review", reasonCode: "excluded_push_branch" });
            expect(event.runId).toBeUndefined();
          }
        }
      }
      const admitted: string[] = [];
      for (const path of paths) {
        for (const [ref, kind] of enabled ? allowed : [[excluded, "push"]] as const) {
          const response = await send(url + path, provider, ref, kind);
          expect(response.status, path + " " + ref).toBe(202);
          admitted.push((await response.json() as { receiptId: string }).receiptId);
        }
      }
      const queue = await items<AdminQueueJobView>("queue", workspace);
      expect(queue.filter(({ topic }) => topic === "review.execute").map(({ runId }) => runId).sort()).toEqual(admitted.sort());
    }
  } finally {
    await server?.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
