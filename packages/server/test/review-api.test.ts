import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appConfigSchema, createMemoryConfigStore, workspaceConfigFileSchema } from "@aicr/core";
import { closeStoreDb, createReviewApiRequestStore, createStoreDb, getReviewRunById } from "@aicr/store";
import { GitVcsAdapter, type FixedGitReviewTarget } from "@aicr/vcs";
import { closeServerApp, createServerApp } from "../src/index.js";
import { bootstrapServerApp } from "../src/bootstrap.js";
import { serveAsync, type TrustProxyConfig } from "../src/node-serve.js";
import { compileReviewApiTokenIndex } from "../src/review-api-auth.js";
import { createReviewApiRateLimiter } from "../src/review-api-rate-limit.js";
import { createDurableReviewApiHandlers, type DurableReviewApiOptions } from "../src/review-api-requests-http.js";
import { createReviewApiWorker } from "../src/review-api-worker.js";
import { reviewSourceIsWithinProfile } from "../src/review-api-source-boundary.js";
import type { ReviewApiOptions } from "../src/review-api.js";
import { runReviewOrchestration } from "../src/review-orchestrator.js";
import { RuntimeConfigManager } from "../src/runtime-config.js";
import { openAIReviewStream } from "./fixtures/openai-review-stream.js";

const secret = (name: string) => createHash("sha256").update(name).digest("base64url");
const token = (id: string) => `Bearer aicr_v1.${id}.${secret(id)}`;
const root = "/api/v1/workspaces";
const endpoint = `${root}/payments/reviews`;
const body = { target: { kind: "branch", name: "release/2.1" } };
const fixtures = {
  triggers: [{ kind: "gitea", name: "git-host", base_url: "https://git.invalid" }],
  workspaces: { instances: {
    payments: { source_repo: { trigger: "git-host", repo: "acme/payments" }, review_api: { tokens: [
      { id: "payments-first", principal: "ci", scopes: ["review:create", "review:read"], secret: { value: secret("payments-first") } },
      { id: "payments-rotated", principal: "ci", scopes: ["review:read"], secret: { value: secret("payments-rotated") } },
    ] } },
    disabled: { enabled: false },
  } },
  review_api: { enabled: true, tokens: [
    { id: "ops-first", principal: "ci", scopes: ["review:create"], workspaces: ["*"], secret: { value: secret("ops-first") } },
    { id: "ops-other", principal: "other", scopes: ["review:read"], workspaces: ["disabled"], secret: { value: secret("ops-other") } },
    { id: "expired", principal: "old", scopes: ["review:read"], workspaces: ["*"], expires_at: "2026-01-01T00:00:00Z", secret: { value: secret("expired") } },
  ] },
};

function generation(raw: unknown = fixtures) {
  return new RuntimeConfigManager({ fileConfig: appConfigSchema.parse(raw), baseDir: process.cwd(), namespace: "fixture" }).current();
}

describe("v1 review machine admission", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0)) await close();
  });
  async function start(reviewApi: ReviewApiOptions, proxy?: TrustProxyConfig, prefix = "") {
    const server = await serveAsync(createServerApp({ reviewApi, ...(prefix ? { pathPrefix: prefix } : {}) }), {
      port: 0, hostname: "127.0.0.1", ...(proxy ? { proxy } : {}),
    });
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected test listener address.");
    return `http://127.0.0.1:${address.port}${prefix}`;
  }
  function post(base: string, authorization?: string, input: unknown = body, path = endpoint, extra: Record<string, string> = {}) {
    return fetch(`${base}${path}`, { method: "POST", headers: {
      "content-type": "application/json", "idempotency-key": "job-1", ...(authorization ? { authorization } : {}), ...extra,
    }, body: JSON.stringify(input) });
  }

  it("gates source binding before dispatch, isolates principals, and adopts credential rotation", async () => {
    let current = generation();
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async (_access, _input, source) => Response.json({ repo: source.repoRef }));
    const read = vi.fn<NonNullable<ReviewApiOptions["read"]>>(async access => Response.json({ id: access.principal.id }));
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, submit, read,
      now: () => Date.parse("2026-12-01T00:00:00Z") }, undefined, "/aicr");
    const unknown = await post(base, token("unknown"));
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get("www-authenticate")).toContain("Bearer");
    expect((await post(base)).status).toBe(401);
    expect((await post(base, token("payments-rotated"))).status).toBe(403);
    expect((await post(base, token("payments-first"), body, `${root}/unlisted/reviews`)).status).toBe(404);
    expect((await post(base, token("payments-first"), { ...body, source: { trigger: "git-host", repo_ref: "acme/other" } })).status).toBe(404);
    expect((await post(base, token("payments-first"), { target: { kind: "revision", number: "42" } })).status).toBe(422);
    expect((await post(base, token("payments-first"), { ...body, api_key: "extra" })).status).toBe(400);
    expect((await post(base, token("payments-first"), body, `${endpoint}?token=do-not-accept`)).status).toBe(400);
    expect((await post(base, token("payments-first"), body, endpoint, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(base, token("payments-first"), body, endpoint, { "x-api-key": "legacy" })).status).toBe(401);
    expect(submit).not.toHaveBeenCalled();
    const created = await post(base, token("payments-first"));
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(await created.json()).toEqual({ repo: "acme/payments" });
    expect((await post(base, token("ops-first"))).status).toBe(200);
    expect(submit.mock.calls[0]?.[0].principal.id).not.toBe(submit.mock.calls[1]?.[0].principal.id);
    const get = (id: string) => fetch(`${base}${endpoint}/req_one`, { headers: { authorization: token(id) } });
    expect((await get("expired")).status).toBe(401);
    expect((await get("ops-other")).status).toBe(404);
    expect((await get("payments-rotated")).status).toBe(200);
    expect(read.mock.calls[0]?.[0].principal.id).toBe(submit.mock.calls[0]?.[0].principal.id);
    const updated = structuredClone(fixtures);
    updated.workspaces.instances.payments.review_api.tokens.shift();
    current = generation(updated);
    expect((await get("payments-first")).status).toBe(401);
    expect((await get("payments-rotated")).status).toBe(200);
  });

  it("uses the real peer and raw headers and limits a chunked request before dispatch", async () => {
    const current = generation();
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async () => Response.json({ ok: true }));
    const api = { namespace: "fixture", admission: async () => current, submit };
    const untrusted = await start(api);
    const forwarded = { "x-forwarded-proto": "https" };
    expect((await post(untrusted, token("payments-first"), body, endpoint, forwarded)).status).toBe(403);
    const configuredOrigin = await start(api, { trustProxy: "loopback", baseUrl: "https://public.invalid" });
    expect((await post(configuredOrigin, token("payments-first"))).status).toBe(403);
    expect((await post(configuredOrigin, token("payments-first"), body, endpoint, forwarded)).status).toBe(200);
    const loopback = await start({ ...api, allowLoopbackHttp: true });
    const raw = (headers: string[], bytes: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${loopback}${endpoint}`, { method: "POST", headers: [
        "Host", new URL(loopback).host, "Content-Type", "application/json", "Idempotency-Key", "fixture-job", "Transfer-Encoding", "chunked", ...headers,
      ] }, response => { response.resume(); resolve(response.statusCode); });
      req.on("error", reject);
      req.end(bytes);
    });
    expect(await raw(["Authorization", token("payments-first")], JSON.stringify(body))).toBe(200);
    expect(await raw(["Authorization", token("payments-first"), "Authorization", token("ops-first")], JSON.stringify(body))).toBe(401);
    expect(await raw(["Authorization", token("payments-first")], " ".repeat(16_385))).toBe(413);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("binds an explicit source in a multi-project workspace before dispatch", async () => {
    const current = generation({ ...fixtures, triggers: [...fixtures.triggers,
      { kind: "gitea", name: "multi-host", base_url: "https://multi.invalid" }], workspaces: { instances: {
      ...fixtures.workspaces.instances,
      multi: { match: [{ triggers: ["multi-host"], source: { repo_ref: { glob: "acme/*" } } }], review_api: { tokens: [
        { id: "multi-readwrite", principal: "ci", scopes: ["review:create"], repo_refs: ["acme/second"],
          secret: { value: secret("multi-readwrite") } },
      ] } },
    } } });
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async (_access, _input, source) => Response.json(source.repoRef));
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, submit });
    const multi = `${root}/multi/reviews`;
    const target = (repo_ref: string, trigger = "multi-host") => ({ ...body, source: { trigger, repo_ref } });
    expect((await post(base, token("ops-first"), body, multi)).status).toBe(404);
    expect((await post(base, token("multi-readwrite"), target("acme/first"), multi)).status).toBe(404);
    expect((await post(base, token("ops-first"), target("unauthorized/one"), multi)).status).toBe(404);
    expect((await post(base, token("ops-first"), target("acme/../other/project"), multi)).status).toBe(404);
    expect((await post(base, token("ops-first"), target("acme/payments", "git-host"), multi)).status).toBe(404);
    expect(submit).not.toHaveBeenCalled();
    expect(await (await post(base, token("ops-first"), target("acme/first"), multi)).json()).toBe("acme/first");
    expect(await (await post(base, token("multi-readwrite"), target("acme/second"), multi)).json()).toBe("acme/second");
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("accepts explicit SVN repository URLs only within the configured source boundary", async () => {
    const repository = "https://svn.invalid/repository";
    const raw = {
      triggers: [{ kind: "svn", name: "svn-host", repository_url: repository }],
      workspaces: { instances: { multi: { match: [{ triggers: ["svn-host"], source: { repo_ref: { glob: `${repository}*` } } }] } } },
      review_api: { enabled: true, tokens: [{ id: "api-svn-multi", principal: "ci", scopes: ["review:create"], workspaces: ["multi"],
        secret: { value: secret("api-svn-multi") } }] },
    };
    const current = generation(raw);
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async (_access, _input, source) => Response.json(source.repoRef));
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, submit });
    const path = `${root}/multi/reviews`;
    const target = (repo_ref: string) => ({ target: { kind: "revision", number: "42" }, source: { trigger: "svn-host", repo_ref } });
    expect(await (await post(base, token("api-svn-multi"), target(repository), path)).json()).toBe(repository);
    const branch = `${repository}/branches/stable`;
    expect(await (await post(base, token("api-svn-multi"), target(branch), path)).json()).toBe(branch);
    for (const repoRef of ["https://other.invalid/repository", "https://user@svn.invalid/repository", `${repository}/../private`]) {
      expect((await post(base, token("api-svn-multi"), target(repoRef), path)).status).toBe(404);
    }
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("keeps disabled and unlinked production paths closed", async () => {
    const inactive = generation({ ...fixtures, review_api: { enabled: false } });
    const disabled = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => inactive });
    expect((await post(disabled, token("payments-first"))).status).toBe(404);
    const active = generation();
    const unlinked = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => active });
    const response = await post(unlinked, token("payments-first"));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("3");
  });

  it("resolves only trusted SVN branch aliases before the submit handler", async () => {
    const raw = {
      triggers: [{ kind: "svn", name: "svn-source", repository_url: "https://svn.invalid/repository" }],
      workspaces: { instances: { payments: { source_repo: { trigger: "svn-source", repo: "https://svn.invalid/repository" },
        review_api: { branches: { stable: { svn_path: "branches/stable" }, p4: { p4_stream: "//streams/test" } } } } } },
      review_api: { enabled: true, tokens: [{ id: "api-svn", principal: "ci", scopes: ["review:create"], workspaces: ["payments"],
        secret: { value: secret("api-svn") } }] },
    };
    const current = generation(raw);
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async (_access, _input, source) => Response.json(source.branchAlias));
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, submit });
    const alias = (name: string) => ({ target: { kind: "branch", name } });
    expect((await post(base, token("api-svn"), alias("branches/stable"))).status).toBe(422);
    expect((await post(base, token("api-svn"), alias("p4"))).status).toBe(422);
    expect(submit).not.toHaveBeenCalled();
    expect(await (await post(base, token("api-svn"), alias("stable"))).json()).toEqual({ svn_path: "branches/stable" });
    const invalid = structuredClone(raw);
    invalid.workspaces.instances.payments.review_api.branches.stable.svn_path = "../outside";
    expect(appConfigSchema.safeParse(invalid).success).toBe(false);
    expect(workspaceConfigFileSchema.safeParse({ review_api: { branches: { stable: { svn_path: "branches/stable" } } } }).success).toBe(false);
  });

  it("shares admission quotas across listeners, scopes principal limits across key rotation, and ignores untrusted forwarded addresses", async () => {
    const current = generation();
    const store = createMemoryConfigStore();
    let now = 60_000;
    store.currentTime = async () => now;
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async () => new Response());
    const read = vi.fn<NonNullable<ReviewApiOptions["read"]>>(async () => new Response());
    const limit = () => createReviewApiRateLimiter(store, "replicas", { address: 2, principal: 1, workspace: 3 });
    const api = { namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, submit, read };
    const proxy = { trustProxy: "loopback" } as const;
    const first = await start({ ...api, rateLimit: limit() }, proxy);
    const second = await start({ ...api, rateLimit: limit() }, proxy);
    const addr = (chain: string) => ({ "x-forwarded-for": chain, "x-forwarded-proto": "https" });
    expect((await post(first, token("unknown"), body, endpoint, addr("203.0.113.1, 203.0.113.42"))).status).toBe(401);
    expect((await post(second, token("unknown"), body, endpoint, addr("203.0.113.2, 203.0.113.42"))).status).toBe(401);
    const excluded = await post(first, token("payments-first"), body, endpoint, addr("203.0.113.3, 203.0.113.42"));
    expect(excluded.status).toBe(429);
    expect(excluded.headers.get("retry-after")).toBe("60");
    expect((await store.listRuntimeStates("replicas")).map(row => row.key)).toEqual([expect.stringMatching(/^review-api-rate:ip:/u)]);
    expect((await post(second, token("payments-first"), body, endpoint, addr("203.0.113.43"))).status).toBe(200);
    const getRotated = () => fetch(`${first}${endpoint}/request_1`, { headers: { ...addr("203.0.113.44"), authorization: token("payments-rotated") } });
    expect((await getRotated()).status).toBe(429);
    expect(read).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect((await getRotated()).status).toBe(200);

    const withoutProxy = await start({ ...api, rateLimit: limit() });
    expect((await post(withoutProxy, token("unknown"), body, endpoint, addr("203.0.113.100"))).status).toBe(401);
    expect((await post(withoutProxy, token("unknown"), body, endpoint, addr("203.0.113.101"))).status).toBe(401);
    expect((await post(withoutProxy, token("unknown"), body, endpoint, addr("203.0.113.102"))).status).toBe(429);
  });

  it("uses atomic workspace limits and fails closed when the shared store is inaccessible", async () => {
    const current = generation();
    const store = createMemoryConfigStore();
    store.currentTime = async () => 60_000.25;
    const a = createReviewApiRateLimiter(store, "limited", { address: 2, principal: 3, workspace: 2 });
    const b = createReviewApiRateLimiter(store, "limited", { address: 2, principal: 3, workspace: 2 });
    const results = await Promise.all([a.workspace("payments", "principal-one"),
      b.workspace("payments", "principal-two"), a.workspace("payments", "principal-three")]);
    expect(results.filter(result => result === null)).toHaveLength(2);
    expect(results.filter(result => result === 60)).toHaveLength(1);
    const submit = vi.fn<NonNullable<ReviewApiOptions["submit"]>>(async () => new Response());
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, rateLimit: b, submit });
    await store.close();
    const closed = await post(base, token("payments-first"));
    expect(closed.status).toBe(503);
    expect(await closed.json()).toEqual({ error: { code: "rate_limit_unavailable" } });
    expect(submit).not.toHaveBeenCalled();
  });

  it("accepts once durably, pins a real Git branch and limits request visibility to the current authorized principal", async () => {
    const scratch = resolve("build/tmp/review-api-durable");
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(join(scratch, "request-"));
    const repository = join(directory, "repo");
    await mkdir(repository);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test fixture");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.autocrlf", "false");
    const commit = async (source: string) => {
      await writeFile(join(repository, "code.ts"), source);
      git("add", "code.ts");
      git("commit", "-qm", "synthetic change");
      return git("rev-parse", "HEAD");
    };
    await commit("const four = 4;\n");
    const fixedHead = await commit("const four = 4 as const;\n");
    const adapter = new GitVcsAdapter({ repositoryDir: repository });
    const database = createStoreDb(join(directory, "requests.sqlite"));
    cleanup.push(() => closeStoreDb(database));
    const store = createReviewApiRequestStore(database);
    const raw = structuredClone(fixtures);
    raw.review_api.tokens[0]!.scopes.push("review:read");
    const current = generation(raw);
    let authorized = true;
    const resolver = vi.fn<DurableReviewApiOptions["resolve"]>(async (_access, _source, target) => {
      if (target.kind === "revision" || target.kind === "changelist") throw new Error("Expected a Git target.");
      const fixed = await adapter.resolveFixedReviewTarget(target, ref => ref === "refs/heads/main");
      return { publicTarget: { vcs: fixed.vcs, head: fixed.head, base: fixed.base }, executionTarget: fixed };
    });
    const handlers = createDurableReviewApiHandlers({ namespace: "fixture", store, resolve: resolver,
      retainSnapshot: async (_id, accept) => accept(), stillAuthorized: async () => authorized });
    const base = await start({ namespace: "fixture", allowLoopbackHttp: true, admission: async () => current, ...handlers });
    const input = { target: { kind: "branch", name: "main" } };
    const response = await post(base, token("payments-first"), input);
    expect(response.status).toBe(202);
    const accepted = await response.json() as { request_id: string };
    expect(accepted).toMatchObject({ state: "queued", resolved_target: { head: fixedHead } });
    expect(response.headers.get("location")).toBe(`${endpoint}/${accepted.request_id}`);
    expect(response.headers.get("retry-after")).toBe("3");
    expect((await store.read("fixture", accepted.request_id))?.state).toBe("queued");
    await commit("const four = 40 as const;\n");
    expect(await (await post(base, token("payments-first"), input)).json()).toEqual(accepted);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect((await post(base, token("payments-first"), { ...input, dry_run: true })).status).toBe(409);
    const get = (id: string) => fetch(`${base}${endpoint}/${accepted.request_id}`, { headers: { authorization: token(id) } });
    expect((await get("ops-first")).status).toBe(404);
    expect(await (await get("payments-rotated")).json()).toEqual(accepted);
    const cancellation = await fetch(`${base}${endpoint}/${accepted.request_id}/cancel`, { method: "POST",
      headers: { authorization: token("payments-first") } });
    expect(cancellation.status).toBe(200);
    expect(await cancellation.json()).toMatchObject({ state: "cancelled" });
    expect((await post(base, token("payments-first"), input)).status).toBe(200);

    const dryResponse = await post(base, token("payments-first"), { ...input, dry_run: true }, endpoint,
      { "idempotency-key": "dry-run" });
    expect(dryResponse.status).toBe(202);
    const { request_id: dryId } = await dryResponse.json() as { request_id: string };
    await commit("const four = 400 as const;\n");
    const publishSummary = vi.fn(async () => []);
    const publishProblem = vi.fn(async () => []);
    const model = { providerKind: "openai_compatible" as const, providerId: "fixture", modelId: "fixture" };
    const complete = vi.fn<Parameters<typeof runReviewOrchestration>[1]["llm"]["complete"]>(async request => {
      const prompt = request.messages.map(message => message.content).join("\n");
      expect(prompt).toContain("const four = 40 as const;");
      expect(prompt).not.toContain("const four = 400 as const;");
      return { providerId: model.providerId, modelId: model.modelId, raw: null, content: JSON.stringify({ summary: "Dry run finished." }),
        usage: { totalTokens: 20 } };
    });
    let executionFailure: unknown;
    const runner = createReviewApiWorker({ namespace: "fixture", store, authorized: async () => authorized,
      onError: error => { executionFailure = error; },
      execute: (request, execution) => {
        const fixed = execution.resolution.executionTarget as FixedGitReviewTarget;
        const reviewEvent = { triggerName: "git-host", provider: "gitea" as const, workspaceId: "payments", targetKind: "commit" as const,
          repoRef: "acme/payments", baseSha: fixed.base, headSha: fixed.head, author: {}, reason: "api_fixture" };
        return runReviewOrchestration({ reviewEvent, provider: reviewEvent.provider, eventName: "api_fixture", payload: null,
          runId: request.runId!, signal: execution.signal, publicationRecovery: execution.publicationRecovery }, {
          baseSystemPrompt: "Review the pinned change.\n{{TASK_CONTEXT}}", sourceRootResolver: () => repository, model, llm: { complete },
          vcs: adapter.forFixedReviewTarget(fixed), dryRun: execution.input.dryRun, onAnalysisComplete: execution.onAnalysisComplete,
          runsDir: join(directory, "runs"), outputPublisher: { publishProblem, publishSummary },
        });
      } });
    try { await runner.tick(); } finally { await runner.close(); }
    if (executionFailure) throw executionFailure;
    const dryResource = await fetch(`${base}${endpoint}/${dryId}`, { headers: { authorization: token("payments-rotated") } });
    expect(await dryResource.json()).toMatchObject({ state: "succeeded", result: { request_count: 1, total_tokens: 20 } });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(publishProblem).not.toHaveBeenCalled();
    expect(publishSummary).not.toHaveBeenCalled();
    authorized = false;
    expect((await get("payments-rotated")).status).toBe(404);
    expect((await post(base, token("payments-first"), input)).status).toBe(404);
    expect(resolver).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("validates key encoding and keeps machine grants out of repository-owned configuration", () => {
    expect(workspaceConfigFileSchema.safeParse(fixtures.workspaces.instances.payments).success).toBe(false);
    const broken = structuredClone(fixtures);
    broken.review_api.tokens[0]!.secret.value = "invalid";
    expect(() => compileReviewApiTokenIndex(appConfigSchema.parse(broken), "fixture")).toThrow(/base64url/u);
    broken.review_api.tokens[0]!.id = "payments-first";
    expect(appConfigSchema.safeParse(broken).success).toBe(false);
  });

  it("checks queued work against current stable-principal grants across key rotation", () => {
    const raw = structuredClone(fixtures);
    const now = Date.parse("2026-12-02T00:00:00Z");
    const initial = compileReviewApiTokenIndex(appConfigSchema.parse(raw), "fixture")!;
    const oldPrincipal = initial.authenticate(token("payments-first"), now)!;
    expect(initial.authorizes(oldPrincipal.id, "review:create", "payments", "acme/payments", now)).toBe(true);
    const grants = raw.workspaces.instances.payments.review_api.tokens;
    grants.shift();
    const removed = compileReviewApiTokenIndex(appConfigSchema.parse(raw), "fixture")!;
    expect(removed.authorizes(oldPrincipal.id, "review:create", "payments", "acme/payments", now)).toBe(false);
    expect(removed.authorizes(oldPrincipal.id, "review:read", "payments", "acme/payments", now)).toBe(true);
    grants[0]!.scopes.push("review:create");
    const rotated = compileReviewApiTokenIndex(appConfigSchema.parse(raw), "fixture")!;
    expect(rotated.authenticate(token("payments-first"), now)).toBeUndefined();
    expect(rotated.authorizes(oldPrincipal.id, "review:create", "payments", "acme/payments", now)).toBe(true);
    expect(rotated.authorizes(oldPrincipal.id, "review:create", "another-workspace", "acme/payments", now)).toBe(false);
  });

  it("executes a machine request through standard bootstrap, remote Git, and a loopback model", async () => {
    const scratch = resolve("build/tmp/review-api-bootstrap");
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(join(scratch, "fixture-"));
    const repository = join(directory, "repository");
    const remote = join(repository, ".git");
    await mkdir(repository);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "core.autocrlf=false", ...args], { cwd: repository, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", "main");
    // Serve the fixture repository over dumb HTTP. A second local push for
    // every commit would exercise unrelated git-receive-pack processes.
    const commit = async (line: string) => {
      await writeFile(join(repository, "code.ts"), `${line}\n`);
      git("add", "code.ts");
      git("commit", "-qm", "fixture update");
      git("update-server-info");
      return git("rev-parse", "HEAD");
    };
    await commit("const evaluatedVersion = 4;");
    const fixedHead = await commit("const evaluatedVersion = 40;");
    git("update-ref", "refs/pull/4242/head", fixedHead);
    git("update-server-info");
    const modelRequests: string[] = [];
    const reports: string[] = [];
    const fixtureServer = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "POST" && path === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
        modelRequests.push(Buffer.concat(chunks).toString());
        const report = { summary: "Machine request completed.",
          ...(modelRequests.length === 1 ? {} : { problems: [{ file: "code.ts", line: 1, severity: "medium",
            category: "correctness", message: "A controlled example finding." }] }) };
        res.writeHead(200, { "Content-Type": "text/event-stream" })
          .end(openAIReviewStream("fixture", JSON.stringify(report), 18, 4));
        return;
      }
      if (req.method === "POST" && path === "/api/v1/repos/acme/payments/issues") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
        reports.push(Buffer.concat(chunks).toString());
        const issue = JSON.parse(reports.at(-1)!) as object;
        res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ ...issue,
          id: 1, number: 1, state: "open", html_url: "https://fixture.invalid/acme/payments/issues/1" }));
        return;
      }
      if (req.method === "GET" && path.startsWith("/api/v1/repos/acme/payments/")) {
        res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
        return;
      }
      if (req.method !== "GET" || !path.startsWith("/acme/payments.git/")) { res.writeHead(404).end(); return; }
      try {
        const file = resolve(remote, decodeURIComponent(path.slice("/acme/payments.git/".length)));
        if (relative(remote, file).startsWith("..")) { res.writeHead(404).end(); return; }
        const content = await readFile(file);
        res.writeHead(200, { "Content-Type": "text/plain" }).end(content);
      } catch {
        if (!res.headersSent) res.writeHead(404).end();
        else res.destroy();
      }
    });
    await new Promise<void>(ready => fixtureServer.listen(0, "127.0.0.1", ready));
    cleanup.push(async () => {
      fixtureServer.closeAllConnections();
      await new Promise<void>(done => fixtureServer.close(() => done()));
    });
    const address = fixtureServer.address();
    if (!address || typeof address === "string") throw new Error("Expected Git and model listener address.");
    const fixtureOrigin = `http://127.0.0.1:${address.port}`;
    const config = appConfigSchema.parse({ ...fixtures,
      triggers: [{ ...fixtures.triggers[0], base_url: fixtureOrigin }],
      storage: { database: { kind: "sqlite", sqlite: { path: join(directory, "app.sqlite") } } },
      llm: { providers: [{ id: "loopback", kind: "openai_compatible", base_url: `${fixtureOrigin}/v1` }],
        default_model_chain: "default", model_chain: { default: [{ provider: "loopback", model: "fixture", role: "heavy" }] },
        model_catalog: { enabled: true, offline: true, cache: { backend: "memory" },
          overrides: { "loopback/fixture": { context_window: 16000, max_output_tokens: 1024,
            supports_tool_call: true } } } },
      review: { routing: { orchestration: { enabled: true, mode: "execute",
        stages: { planner: { model_chain: "default" } },
        execution_tiers: [{ min_score: 0, model_chain: "default" }],
      } } },
      agent: { default: "builtin", sandbox: { kind: "native" } }, queue: { kind: "memory" },
      outputs: { channels: [{ kind: "gitea_problem_issue", name: "fixture-report", base_url: fixtureOrigin,
        owner: "acme", repo: "payments", issue_mode: "per_commit", resolved_action: "none", assign_committer: false }],
        routes: { default: { summary: ["fixture-report"] } } },
    });
    const app = await bootstrapServerApp({ config, baseDir: directory, baseSystemPrompt: "Review the fixed change.\n{{TASK_CONTEXT}}" });
    cleanup.push(() => closeServerApp(app));
    const listener = await serveAsync(createServerApp(app), { port: 0, hostname: "127.0.0.1", proxy: { trustProxy: "loopback" } });
    cleanup.push(async () => {
      listener.closeAllConnections();
      await new Promise<void>(done => listener.close(() => done()));
    });
    const listenerAddress = listener.address();
    if (!listenerAddress || typeof listenerAddress === "string") throw new Error("Expected machine API listener address.");
    const api = `http://127.0.0.1:${listenerAddress.port}`;
    const headers = { "x-forwarded-proto": "https" };
    const target = { kind: "branch", name: "main" };
    const submitted = await post(api, token("payments-first"), { target, dry_run: true }, endpoint, headers);
    const accepted = await submitted.json() as { request_id: string };
    const { sourceRoot } = app.runtimeConfig!.current().workspaceRuntime.layoutForEvent({
      triggerName: "git-host", workspaceId: "payments", repoRef: "acme/payments",
    });
    expect(git("-C", sourceRoot, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/pr/")).toBe("");
    expect({ status: submitted.status, resource: accepted }).toMatchObject({ status: 202,
      resource: { request_id: expect.any(String), resolved_target: { head: fixedHead } } });
    await commit("const evaluatedVersion = 400;");
    const location = submitted.headers.get("location")!;
    await vi.waitFor(async () => {
      const state = await fetch(`${api}${location}`, { headers: { ...headers, authorization: token("payments-rotated") } });
      expect(await state.json()).toMatchObject({ state: "succeeded", result: { total_tokens: 22, request_count: 1 } });
    }, { timeout: 12_000, interval: 300 });
    expect(modelRequests).toHaveLength(1);
    expect(modelRequests[0]).toContain("const evaluatedVersion = 40;");
    expect(modelRequests[0]).not.toContain("const evaluatedVersion = 400;");
    expect(reports).toEqual([]);
    const formalHeaders = { ...headers, "idempotency-key": "formal-report" };
    const formal = await post(api, token("payments-first"), { target }, endpoint, formalHeaders);
    expect(formal.status).toBe(202);
    const formalId = (await formal.json() as { request_id: string }).request_id;
    const formalLocation = formal.headers.get("location")!;
    const final = await vi.waitFor(async () => {
      const state = await fetch(`${api}${formalLocation}`, { headers: { ...headers, authorization: token("payments-rotated") } });
      const resource = await state.json() as { state: string; run_id: string };
      expect(resource).toMatchObject({ state: "succeeded", run_id: expect.any(String) });
      return resource;
    }, { timeout: 12_000, interval: 300 });
    expect(modelRequests).toHaveLength(2);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("A controlled example finding.");
    const run = await getReviewRunById(app.store!, final.run_id);
    expect(JSON.parse(run?.reviewEventJson ?? "null")).toMatchObject({ requestOrigin: { kind: "api_request",
      requestId: formalId, keyId: "payments-first", dryRun: false } });
    expect((await post(api, token("payments-first"), { target }, endpoint, formalHeaders)).status).toBe(200);
    expect(modelRequests).toHaveLength(2);
    expect(reports).toHaveLength(1);
  }, 45_000);
});

describe("machine API source profile boundaries", () => {
  it("intersects P4 bindings with the configured trigger scopes", () => {
    const trigger = { kind: "p4", port: "127.0.0.1:1666", depot_path: "//main/depot/...", streams: ["//streams/release"] };
    expect(reviewSourceIsWithinProfile(trigger, "//main/depot/feature")).toBe(true);
    expect(reviewSourceIsWithinProfile(trigger, "//streams/release/src")).toBe(true);
    for (const repo of ["//main/depot-alt", "//main/depot/../other", "//streams/private", "//main/depot@1"]) {
      expect(reviewSourceIsWithinProfile(trigger, repo)).toBe(false);
    }
  });

  it("rejects authority changes and unsafe paths in SVN scopes", () => {
    const trigger = { kind: "svn", repository_url: "https://svn.invalid/repo" };
    expect(reviewSourceIsWithinProfile(trigger, "https://svn.invalid/repo/branches/stable")).toBe(true);
    for (const repo of ["https://svn.invalid/repo-other", "https://other.invalid/repo/branches/stable",
      "https://svn.invalid/repo/../private", "https://svn.invalid/repo/%252e%252e/private",
      "https://svn.invalid/repo/a%2fb", "https://svn.invalid/repo?unsafe=yes"]) {
      expect(reviewSourceIsWithinProfile(trigger, repo)).toBe(false);
    }
    expect(reviewSourceIsWithinProfile({ kind: "gitlab" }, "acme/group/project")).toBe(true);
    expect(reviewSourceIsWithinProfile({ kind: "gitea" }, "acme/%2e%2e/not-authorized")).toBe(false);
  });
});
