import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { hashApiToken } from "@aicr/plugin-auth-local";
import { digestStructured } from "@aicr/plugin-sdk";
import type { DiagramSourceView, DiagramView } from "@aicr/plugin-sdk/browser";
import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { DIAGRAM_ASSETS, DIAGRAM_COLLECTION, reportFindingId, type ReviewDiagram } from "@aicr/review";
import { parsePluginPlatformConfig } from "@aicr/runtime";

import { configureRevisionSources } from "../src/bootstrap/revision-sources.js";
import { createPluginPlatformServer, type PluginPlatformServerHandle } from "../src/index.js";
import { DIAGRAM_FEEDBACK } from "../src/workers/diagram-feedback.js";

const workspaceUid = "evidence";
const repositoryId = "team/billing";
const runId = "run-" + randomUUID();
const reportId = "rpt-" + runId;
const deliveryId = runId + ":notice";
const call = createTestCall({ fence: 0, scope: createTestScope({ workspaceId: workspaceUid, workspaceUid }) });
const file = "next.ts";
const previous = "before.ts";
const secret = "ghp_" + "q".repeat(32);

function repository(dir: string) {
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main");
  function commit(path: string, label: string) {
    writeFileSync(join(cwd, path), ["privateOutsideRange", "before", secret, "", "within", label, "after", ""].join("\r\n"));
    git("add", path);
    git("commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  const base = commit(previous, "baseContents");
  git("mv", previous, file);
  const head = commit(file, "reviewedContents");
  commit(file, "latestMustNotLeak");
  return { base, head };
}

it("serves authorized diagram views and only the pinned evidence across a rename, revocation and retention", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "diagram-view-"));
  const dataDir = join(dir, "data");
  const { base, head } = repository(dir);
  const config = parsePluginPlatformConfig(JSON.stringify({ plugin_platform: {
    schema_version: "1.0.0", defaults: {}, storage: { backend: "sqlite" },
    workspaces: { [workspaceUid]: { git_repositories: { [repositoryId]: "./repo" } }, outside: {} },
  } }));
  let now = Date.now();
  const tokens = { writer: randomUUID(), reader: randomUUID(), admin: randomUUID(), outside: randomUUID() };
  let server: PluginPlatformServerHandle | undefined;
  try {
    server = await createPluginPlatformServer({
      dataDir, configPath: join(dir, "platform.json"), platformConfig: config, now: () => now,
      auth: { users: [], apiTokens: Object.entries(tokens).map(([name, value]) => ({
        tokenId: name, tokenSha256: hashApiToken(value), audience: "admin-api",
        scopes: name === "admin" ? ["workspace_admin"] : name === "reader" ? ["review:read"] :
          ["review:read", "source:read", "feedback:write"], workspaces: [name === "outside" ? "outside" : workspaceUid],
      })) },
    });
    const store = server.storage.stateStore;
    const vcs = configureRevisionSources({ config, configDir: dir, dataDir, now: () => now });
    const revisions = await vcs.source.resolve({ repo: repositoryId, target: { base, head } }, call);
    const finding = { title: "Assignment", line: 6, file, severity: "high" as const, description: "Changed." };
    const report = { runId, reportId, committedAt: now, revision: head, findings: [finding], summary: "still available" };
    const findingId = reportFindingId(report, 0);
    const run = { runId, workspaceUid, report, revisions, status: "completed", intent: { repositoryId, targetId: "8" },
      contextSourceBinding: vcs.bindingDigest(revisions, call), createdAt: now, updatedAt: now };
    const panels: ReviewDiagram["panels"] = [{
      findingId, number: 1, title: finding.title + " " + secret, kind: "flow", risk: "next", severity: "high",
      nodes: [{ id: "a", label: secret, kind: "function" }, { id: "b", label: "db", kind: "data" }],
      edges: [{ id: "prior", kind: "write", from: "a", to: "b", label: "write", version: "base" },
        { id: "next", kind: "write", from: "a", to: "b", label: "write", version: "head" }],
      sources: [
        { side: "base", edge: "prior", file: previous, line: 6, revision: base, digest: digestStructured("baseContents") },
        { side: "head", edge: "next", file, line: 6, revision: head, digest: digestStructured("reviewedContents") },
      ],
    }];
    const graph: ReviewDiagram = { workspaceUid, runId, reportId, incomplete: false, totalFindings: 1,
      version: "1", panels, digest: digestStructured(panels) };
    const graphKey = { collection: DIAGRAM_COLLECTION, key: runId + ":" + reportId };
    const runKey = { collection: "review_run", key: runId };
    const asset = { collection: DIAGRAM_ASSETS, key: deliveryId + ":notice" };
    const feedback = { collection: DIAGRAM_FEEDBACK, key: runId + ":statement" };
    await server.timelineStore.initRun({ runId, workspaceUid, retentionDays: 1, expiresBy: now + 60_000 }, call);
    await store.commit({ preconditions: [], mutations: [
      { ...graphKey, op: "put", value: graph },
      { ...runKey, op: "put", value: run },
      { ...asset, op: "put", value: { workspaceUid, text: "redacted " + secret, extra: "shown" } },
      { ...feedback, op: "put", value: { text: "historical" } },
      { collection: "review_delivery", key: deliveryId, op: "put", value: {
        workspaceUid, runId, deliveryId, state: "confirmed", attempts: 1,
        target: { channel: "@aicr/plugin-integration-github", destination: "github", diagram: { version: "1" } },
        presentation: { diagramDigest: graph.digest, part: "body", format: "mermaid", panelIds: [findingId] },
      } },
    ] }, call);

    const url = server.url + "/api/admin/runs/" + runId;
    const fetchView = (suffix: string, token: keyof typeof tokens = "writer", workspace = workspaceUid) => fetch(url + suffix, {
      headers: { "x-aicr-workspace": workspace, authorization: "Bearer " + tokens[token] },
    });
    const source = (edge: string) => "/diagram/source?" + new URLSearchParams({ findingId, edge });
    const diagram = await fetchView("/diagram", "reader");
    expect(diagram.status, await diagram.clone().text()).toBe(200);
    expect(diagram.headers.get("cache-control")).toContain("no-store");
    const view = await diagram.json() as DiagramView;
    expect(view).toMatchObject({ runId, reportId, digest: graph.digest, channels: [], canSubmitFeedback: false });
    expect(JSON.stringify(view)).not.toContain("sources");
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(view.panels[0]?.nodes[0]?.label).toContain("[REDACTED");
    const admin = await (await fetchView("/diagram", "admin")).json() as DiagramView;
    expect(admin.channels[0]).toMatchObject({ channel: "@aicr/plugin-integration-github", diagramText: "shown", panelIds: [findingId] });
    expect(admin.channels[0]?.body).toContain("redacted");
    expect(JSON.stringify(admin)).not.toContain(secret);
    const ordinary = await (await fetchView("/report")).text();
    for (const hidden of ["sources", "reviewedContents", "baseContents", secret]) expect(ordinary).not.toContain(hidden);
    expect(ordinary).toContain("still available");
    expect((await fetchView(source("next"), "reader")).status).toBe(403);
    expect((await fetchView(source("next"), "outside")).status).toBe(403);
    expect((await fetchView(source("next"), "outside", "outside")).status).toBe(404);
    for (const [edge, path, revision, expected] of [["prior", previous, base, "baseContents"], ["next", file, head, "reviewedContents"]] as const) {
      const response = await fetchView(source(edge));
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const data = await response.json() as DiagramSourceView;
      expect(data).toMatchObject({ file: path, revision, line: 6, firstLine: 2 });
      expect(data.text).toContain(expected);
      for (const hidden of ["latestMustNotLeak", "privateOutsideRange", secret]) expect(data.text).not.toContain(hidden);
    }
    for (const extra of ["&edge=prior", "&path=other.ts", "&revision=HEAD", "&url=https://example.invalid"]) {
      expect((await fetchView(source("next") + extra)).status).toBe(400);
    }
    expect((await fetchView(source("unknown"))).status).toBe(404);
    const update = async (key: typeof runKey, value: unknown) => store.commit({ preconditions: [], mutations: [{ ...key, op: "put", value }] }, call);
    const unsafeId = secret.slice(0, 24);
    const unsafe = panels.map((panel) => ({
      ...panel, nodes: panel.nodes.map((node) => node.id === "a" ? { ...node, id: unsafeId } : node),
      edges: panel.edges.map((edge) => ({ ...edge, from: unsafeId })),
    }));
    await update(graphKey, { ...graph, panels: unsafe, digest: digestStructured(unsafe) });
    expect((await fetchView("/diagram", "reader")).status).toBe(404);
    const removed = panels.map((panel) => ({
      ...panel, risk: "prior", edges: [{ ...panel.edges[0]!, version: "removed" as const }], sources: [panel.sources[0]!],
    }));
    await update(graphKey, { ...graph, panels: removed, digest: digestStructured(removed) });
    const old = await fetchView(source("prior"));
    expect(old.status).toBe(200);
    expect(await old.json()).toMatchObject({ file: previous, side: "base", revision: base, text: expect.stringContaining("baseContents") });
    const mismatched = removed.map((panel) => ({ ...panel, sources: [{ ...panel.sources[0]!, side: "head", revision: head }] }));
    await update(graphKey, { ...graph, panels: mismatched, digest: digestStructured(mismatched) });
    expect((await fetchView(source("prior"))).status).toBe(404);
    const audit = await store.scan<{ targetRef?: string }>({ collection: "timeline_access_audit", prefix: runId + ":" }, call);
    expect(audit.items.filter(({ value }) => value.targetRef === "diagram-source")).toHaveLength(3);
    expect(JSON.stringify(audit.items)).not.toContain(secret);
    for (const changes of [{ revision: base }, { digest: digestStructured("wrong") }, { file: "missing.ts" }]) {
      const stale = panels.map((panel) => ({ ...panel, sources: panel.sources.map((s) => s.edge === "next" ? { ...s, ...changes } : s) }));
      await update(graphKey, { ...graph, panels: stale, digest: digestStructured(stale) });
      const response = await fetchView(source("next"));
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("missing.ts");
    }
    await update(graphKey, graph);
    await update(runKey, { ...run, contextSourceBinding: "revoked" });
    expect((await fetchView(source("next"))).status).toBe(403);
    await update(runKey, run);
    server.auth.revokeToken("writer");
    expect((await fetchView(source("next"))).status).toBe(403);
    now += 60_000;
    expect((await fetchView("/diagram", "admin")).status).toBe(410);
    expect((await fetchView(source("next"), "admin")).status).toBe(410);
    expect(await (await fetchView("/report", "admin")).text()).toContain("still available");
    await server.timelineStore.purgeExpired(call);
    for (const key of [asset, graphKey, feedback]) expect(await store.read(key, call)).toBeNull();
  } finally {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
