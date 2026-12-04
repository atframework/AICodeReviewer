import { randomUUID } from "node:crypto";

import { contentHashOf } from "@aicr/core";
import type { ReviewApiRequestLease, ReviewApiStoredRequest, createReviewApiRequestStore } from "@aicr/store";
import { GitReviewTargetError, P4ReviewTargetError, SvnReviewTargetError } from "@aicr/vcs";

import { permitsReviewApiTarget, type ReviewApiScope } from "./review-api-auth.js";
import type { ReviewApiAccess, ReviewApiOptions, ReviewApiSource, ReviewApiTarget } from "./review-api.js";

interface FixedReviewResolution {
  readonly publicTarget: Readonly<Record<string, unknown>>;
  readonly executionTarget: object;
}

export interface StoredReviewResolution extends FixedReviewResolution {
  readonly source: ReviewApiSource;
}

export interface StoredReviewInput {
  readonly version: 1;
  readonly trigger: string;
  readonly repoRef: string;
  readonly target: ReviewApiTarget;
  readonly dryRun: boolean;
}

export interface DurableReviewApiOptions {
  readonly namespace: string;
  readonly store: ReturnType<typeof createReviewApiRequestStore>;
  readonly pathPrefix?: string;
  readonly supportsSource?: (access: ReviewApiAccess, source: ReviewApiSource) => boolean;
  readonly resolve: (access: ReviewApiAccess, source: ReviewApiSource, target: ReviewApiTarget,
    reservation: { readonly requestId: string; readonly lease: ReviewApiRequestLease }) => Promise<FixedReviewResolution>;
  readonly retainSnapshot: <T>(snapshotId: string | null, accept: () => Promise<T>) => Promise<T>;
  readonly stillAuthorized: (access: ReviewApiAccess, source: ReviewApiSource, scope: ReviewApiScope,
    target: ReviewApiTarget, resolution?: FixedReviewResolution) => Promise<boolean>;
}

const responseDelay = "3";
const resolutionLeaseMs = 120_000;
const rejectionRetentionMs = 60_000;

function machineError(status: number, code: string): Response {
  return Response.json({ error: { code } }, { status, headers: status === 503 ? { "Retry-After": responseDelay } : {} });
}

function pending(request: ReviewApiStoredRequest): boolean {
  return request.state === "queued" || request.state === "running" || request.state === "publishing";
}

function requestResource(request: ReviewApiStoredRequest, path: string, submission: boolean): Response {
  if (request.state === "resolving") return machineError(503, "pending_request");
  if (request.state === "rejected") return machineError(request.rejectionStatus ?? 422, request.errorCode ?? "invalid_target");
  const resolution = request.resolution as FixedReviewResolution;
  const input = request.input as StoredReviewInput;
  const output = request.publication as { readonly dryRunResult?: unknown } | null;
  const isPending = pending(request);
  return Response.json({
    request_id: request.requestId,
    state: request.state,
    workspace: request.definitionId,
    accepted_at: request.acceptedAt === null ? null : new Date(request.acceptedAt).toISOString(),
    updated_at: new Date(request.updatedAt).toISOString(),
    resolved_target: resolution.publicTarget,
    run_id: request.runId,
    error_code: request.errorCode,
    dry_run: input.dryRun,
    ...(input.dryRun && (request.state === "succeeded" || request.state === "skipped") && output?.dryRunResult
      ? { result: output.dryRunResult } : {}),
    ...(request.cancelRequestedAt === null ? {} : { cancel_pending: isPending }),
  }, { status: submission && isPending ? 202 : 200,
    headers: { ...(submission ? { Location: `${path}/${request.requestId}` } : {}), ...(isPending ? { "Retry-After": responseDelay } : {}) } });
}

export function createDurableReviewApiHandlers(options: DurableReviewApiOptions): Required<Pick<ReviewApiOptions, "submit" | "read">> {
  const { namespace, store } = options;
  const path = (workspace: string) => `${options.pathPrefix?.replace(/\/+$/u, "") ?? ""}/api/v1/workspaces/${encodeURIComponent(workspace)}/reviews`;
  return {
    async submit(access, input, source, idempotencyKey) {
      try {
        if (!(await options.stillAuthorized(access, source, "review:create", input.target))) return machineError(404, "not_found");
        if (options.supportsSource && !options.supportsSource(access, source)) return machineError(503, "source_unavailable");
        const canonical: StoredReviewInput = { version: 1, trigger: source.trigger, repoRef: source.repoRef, target: input.target, dryRun: input.dry_run === true };
        const reservation = await store.reserve({ namespace, definitionId: access.workspace, principalId: access.principal.id,
          keyId: access.principal.keyId, idempotencyKey, digest: contentHashOf(canonical), input: canonical,
          owner: randomUUID(), leaseMs: resolutionLeaseMs });
        if (reservation.kind === "conflict") return machineError(409, "idempotency_conflict");
        if (reservation.kind === "busy") return machineError(503, "pending_request");
        if (reservation.kind === "existing") return requestResource(reservation.request, path(access.workspace), true);
        const { requestId } = reservation.request;
        const finish = (outcome: Parameters<typeof store.finishResolution>[3]) =>
          store.finishResolution(namespace, requestId, reservation.lease, outcome);
        try {
          const resolution = await options.resolve(access, source, input.target, { requestId, lease: reservation.lease });
          const saved = await options.retainSnapshot(access.generation.snapshotId, async () => {
            if (!(await options.stillAuthorized(access, source, "review:create", input.target, resolution))) return finish({ kind: "rejected", status: 404,
              errorCode: "not_found", retainMs: rejectionRetentionMs });
            const executionKey = contentHashOf({ workspace: access.workspace, trigger: source.trigger, repo: source.repoRef,
              target: resolution.publicTarget });
            return finish({ kind: "accepted", snapshotId: access.generation.snapshotId, executionKey, resolution: { ...resolution, source } });
          });
          return saved ? requestResource(saved, path(access.workspace), true) : machineError(503, "pending_request");
        } catch (error) {
          if (error instanceof GitReviewTargetError || error instanceof P4ReviewTargetError || error instanceof SvnReviewTargetError) {
            if (error.code !== "source_unavailable") {
              const status = error.code === "invalid_target" ? 422 : 404;
              const failed = await finish({ kind: "rejected", status, errorCode: error.code, retainMs: rejectionRetentionMs });
              return failed ? machineError(status, error.code) : machineError(503, "pending_request");
            }
          }
          await finish({ kind: "retry", backoffMs: 3_000 });
          return machineError(503, "source_unavailable");
        }
      } catch {
        return machineError(503, "request_store_unavailable");
      }
    },
    async read(access, requestId, cancel) {
      try {
        const request = await store.read(namespace, requestId);
        const input = request?.input as StoredReviewInput | undefined;
        const resolution = request?.resolution as StoredReviewResolution | undefined;
        const source = resolution?.source;
        if (!request || request.acceptedAt === null || request.definitionId !== access.workspace || request.principalId !== access.principal.id ||
            !source || input?.version !== 1 || source.repoRef !== input.repoRef ||
            !permitsReviewApiTarget(access.principal, access.workspace, input.repoRef) ||
            !(await options.stillAuthorized(access, source, cancel ? "review:create" : "review:read", input.target, resolution))) return machineError(404, "not_found");
        const current = cancel && pending(request)
          ? await store.cancelExecution(namespace, requestId, access.workspace, access.principal.id) ?? await store.read(namespace, requestId)
          : request;
        return current ? requestResource(current, path(access.workspace), false) : machineError(404, "not_found");
      } catch {
        return machineError(503, "request_store_unavailable");
      }
    },
  };
}
