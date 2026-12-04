import { Hono, type Context } from "hono";
import { z } from "zod";

import { isConfigError, reviewApiWorkspaceIdSchema, triggerKindToVcs, type WorkspaceResolution, type WorkspaceReviewApiBranch } from "@aicr/core";
import { getReviewApiTransport, REVIEW_API_BODY_LIMIT } from "./node-serve.js";
import {
  compileReviewApiTokenIndex, permitsReviewApiTarget,
  type ReviewApiPrincipal, type ReviewApiScope, type ReviewApiTokenIndex,
} from "./review-api-auth.js";
import type { RuntimeConfigGeneration } from "./runtime-config.js";
import type { ReviewApiRateLimiter } from "./review-api-rate-limit.js";
import { reviewSourceIsWithinProfile } from "./review-api-source-boundary.js";

const apiPath = "/api/v1/workspaces/:workspace/reviews";
const cleanText = (max: number) => z.string().min(1).max(max).refine(value => !/\p{Cc}/u.test(value));
const commit = z.strictObject({ kind: z.literal("commit"), oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu).transform(value => value.toLowerCase()) });
const branch = z.strictObject({ kind: z.literal("branch"), name: cleanText(256) });
const tag = z.strictObject({ kind: z.literal("tag"), name: cleanText(256) });
const singleGitTarget = z.discriminatedUnion("kind", [commit, branch, tag]);
const positiveRevision = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const target = z.discriminatedUnion("kind", [commit, branch, tag,
  z.strictObject({ kind: z.literal("compare"), base: singleGitTarget, head: singleGitTarget, mode: z.enum(["direct", "merge_base"]) }),
  z.strictObject({ kind: z.literal("revision"), number: positiveRevision }),
  z.strictObject({ kind: z.literal("changelist"), number: positiveRevision }),
]);
const createRequest = z.strictObject({
  target,
  source: z.strictObject({ trigger: cleanText(128), repo_ref: cleanText(512) }).optional(),
  dry_run: z.boolean().default(false),
});

export type ReviewApiTarget = z.infer<typeof target>;
type CreateRequest = z.infer<typeof createRequest>;

export interface ReviewApiSource {
  readonly trigger: string;
  readonly repoRef: string;
  readonly vcs: "git" | "p4" | "svn";
  readonly resolution: Extract<WorkspaceResolution, { kind: "legacy_binding" | "match" }>;
  readonly branchAlias?: WorkspaceReviewApiBranch;
}

export interface ReviewApiAccess {
  readonly generation: RuntimeConfigGeneration;
  readonly principal: ReviewApiPrincipal;
  readonly workspace: string;
}

export interface ReviewApiOptions {
  readonly namespace: string;
  readonly admission: () => Promise<RuntimeConfigGeneration>;
  readonly resolveEnv?: (name: string) => string | undefined;
  readonly now?: () => number;
  readonly allowLoopbackHttp?: boolean;
  readonly rateLimit?: ReviewApiRateLimiter | null;
  readonly submit?: (access: ReviewApiAccess, input: CreateRequest, source: ReviewApiSource, idempotencyKey: string) => Promise<Response>;
  readonly read?: (access: ReviewApiAccess, requestId: string, cancel: boolean) => Promise<Response>;
}

class ReviewApiInputError extends Error {
  constructor(readonly status: 400 | 413 | 415, readonly code: string) { super(code); }
}

function error(c: Context, status: 400 | 401 | 403 | 404 | 413 | 415 | 422 | 429 | 503, code: string): Response {
  if (status === 401) c.header("WWW-Authenticate", 'Bearer realm="aicr-review"');
  if (status === 503) c.header("Retry-After", "3");
  return c.json({ error: { code } }, status);
}

async function parseBody(request: Request): Promise<CreateRequest> {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(request.headers.get("content-type") ?? "")) {
    throw new ReviewApiInputError(415, "invalid_content_type");
  }
  if (Number(request.headers.get("content-length")) > REVIEW_API_BODY_LIMIT) throw new ReviewApiInputError(413, "request_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new ReviewApiInputError(400, "invalid_request");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let json = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > REVIEW_API_BODY_LIMIT) throw new ReviewApiInputError(413, "request_too_large");
      json += decoder.decode(value, { stream: true });
    }
    const result = createRequest.safeParse(JSON.parse(json + decoder.decode()));
    if (!result.success) throw new ReviewApiInputError(400, "invalid_request");
    return result.data;
  } catch (cause) {
    if (cause instanceof ReviewApiInputError) throw cause;
    throw new ReviewApiInputError(400, "invalid_request");
  } finally {
    reader.releaseLock();
  }
}

function boundSource(access: ReviewApiAccess, input: CreateRequest): ReviewApiSource | undefined {
  const { generation, workspace, principal } = access;
  const definition = generation.config.workspaces.instances[workspace]!;
  const configured = definition.source_repo;
  const source = input.source ?? (configured ? { trigger: configured.trigger, repo_ref: configured.repo } : undefined);
  if (!source || (configured && (source.trigger !== configured.trigger || source.repo_ref !== configured.repo)) ||
    !permitsReviewApiTarget(principal, workspace, source.repo_ref)) return undefined;
  return resolveReviewApiSource(generation, workspace, source.trigger, source.repo_ref, input.target);
}

export function resolveReviewApiSource(generation: RuntimeConfigGeneration, workspace: string, triggerName: string,
  repoRef: string, target: ReviewApiTarget): ReviewApiSource | undefined {
  const definitions = generation.config.workspaces.instances;
  const definition = Object.hasOwn(definitions, workspace) ? definitions[workspace] : undefined;
  if (!definition || definition.enabled === false) return undefined;
  if (definition.source_repo && (definition.source_repo.trigger !== triggerName || definition.source_repo.repo !== repoRef)) return undefined;
  const trigger = generation.config.triggers.find(item => item.name === triggerName && item.enabled !== false);
  if (!trigger || !reviewSourceIsWithinProfile(trigger, repoRef)) return undefined;
  const vcs = triggerKindToVcs(trigger.kind);
  if (vcs !== "git" && vcs !== "svn" && vcs !== "p4") return undefined;
  const ref = target.kind === "compare" ? target.head : target;
  const resolution = generation.workspaceRuntime.resolveForSource(triggerName, {
    vcs, repo_ref: repoRef, branch: ref.kind === "branch" ? ref.name : null, ref: null,
  }, { target_kind: "commit" }, { workspaceId: workspace });
  if ((resolution.kind !== "legacy_binding" && resolution.kind !== "match") || resolution.definitionId !== workspace) return undefined;
  return { trigger: triggerName, repoRef, vcs, resolution };
}

export function createReviewApi(options: ReviewApiOptions): Hono {
  const app = new Hono();
  const indexes = new WeakMap<RuntimeConfigGeneration, ReviewApiTokenIndex>();
  const handle = (scope: ReviewApiScope, action: (c: Context, access: ReviewApiAccess) => Promise<Response>) => async (c: Context) => {
    c.header("Cache-Control", "no-store");
    let generation: RuntimeConfigGeneration;
    let index: ReviewApiTokenIndex | undefined;
    try {
      generation = await options.admission();
      if (generation.config.review_api?.enabled !== true) return error(c, 404, "not_found");
      index = indexes.get(generation) ?? compileReviewApiTokenIndex(generation.config, options.namespace, options.resolveEnv);
      if (!index) return error(c, 503, "configuration_unavailable");
      indexes.set(generation, index);
    } catch {
      return error(c, 503, "configuration_unavailable");
    }
    const transport = getReviewApiTransport(c.req.raw);
    if (!transport.secure && !(options.allowLoopbackHttp && transport.loopback)) return error(c, 403, "tls_required");
    const limit = async (check: (limiter: ReviewApiRateLimiter) => Promise<number | null>): Promise<Response | null> => {
      if (options.rateLimit === undefined) return null;
      if (options.rateLimit === null) return error(c, 503, "rate_limit_unavailable");
      try {
        const retry = await check(options.rateLimit);
        if (retry === null) return null;
        c.header("Retry-After", String(retry));
        return error(c, 429, "rate_limited");
      } catch {
        return error(c, 503, "rate_limit_unavailable");
      }
    };
    const entryFailure = await limit(limiter => limiter.entrance(transport.clientAddress ?? "unavailable"));
    if (entryFailure) return entryFailure;
    const header = transport.duplicateAuthorization || c.req.raw.headers.has("x-api-key") ? null : c.req.raw.headers.get("authorization");
    const principal = index.authenticate(header, (options.now ?? Date.now)());
    if (!principal) return error(c, 401, "invalid_token");
    if (!principal.scopes.has(scope)) return error(c, 403, "insufficient_scope");
    const workspace = c.req.param("workspace");
    if (workspace === undefined || !reviewApiWorkspaceIdSchema.safeParse(workspace).success || !permitsReviewApiTarget(principal, workspace) ||
      !Object.hasOwn(generation.config.workspaces.instances, workspace) || generation.config.workspaces.instances[workspace]?.enabled === false) {
      return error(c, 404, "not_found");
    }
    if (new URL(c.req.url).search !== "") return error(c, 400, "invalid_request");
    const quotaFailure = await limit(limiter => limiter.workspace(workspace, principal.id));
    if (quotaFailure) return quotaFailure;
    const response = await action(c, { generation, principal, workspace });
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  app.post(apiPath, handle("review:create", async (c, access) => {
    const key = c.req.raw.headers.get("idempotency-key");
    if (!key || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(key)) return error(c, 400, "invalid_idempotency_key");
    let input: CreateRequest;
    try {
      input = await parseBody(c.req.raw);
    } catch (cause) {
      if (cause instanceof ReviewApiInputError) return error(c, cause.status, cause.code);
      throw cause;
    }
    let source: ReviewApiSource | undefined;
    try { source = boundSource(access, input); }
    catch (cause) {
      if (!isConfigError(cause)) throw cause;
      if (cause.code === "no_route") return error(c, 404, "not_found");
      return error(c, 422, "invalid_source_binding");
    }
    if (!source) return error(c, 404, "not_found");
    if ((input.target.kind === "revision" && source.vcs !== "svn") || (input.target.kind === "changelist" && source.vcs !== "p4") ||
      (source.vcs !== "git" && ["compare", "commit", "tag"].includes(input.target.kind))) return error(c, 422, "incompatible_target");
    if (source.vcs !== "git" && input.target.kind === "branch") {
      const aliases = access.generation.config.workspaces.instances[access.workspace]?.review_api?.branches;
      const alias = aliases && Object.hasOwn(aliases, input.target.name) ? aliases[input.target.name] : undefined;
      if (!alias || (source.vcs === "svn") !== ("svn_path" in alias)) return error(c, 422, "invalid_branch_alias");
      source = { ...source, branchAlias: alias };
    }
    return options.submit ? options.submit(access, input, source, key) : error(c, 503, "review_api_unavailable");
  }));
  const read = (scope: ReviewApiScope, cancel: boolean) => handle(scope, async (c, access) => {
    const id = c.req.param("requestId");
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) return error(c, 404, "not_found");
    return options.read ? options.read(access, id, cancel) : error(c, 503, "review_api_unavailable");
  });
  app.get(`${apiPath}/:requestId`, read("review:read", false));
  app.post(`${apiPath}/:requestId/cancel`, read("review:create", true));
  return app;
}
