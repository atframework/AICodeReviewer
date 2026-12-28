import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import {
  createSdkError,
  digestStructured,
  ErrorCode,
  type BindingId,
  type Call,
  type Receipt,
} from "@aicr/plugin-sdk";
import { parseRetryAfterMs } from "@aicr/plugin-sdk/contracts/model";
import type { Egress, Intent } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit, StateMutation, StateStore } from "@aicr/plugin-sdk/contracts/storage";

const PREPARED_EGRESS = "prepared_egress";
const MAX_RECEIPT_BODY_BYTES = 64 * 1024;

export interface ApprovedDestination {
  readonly id: BindingId;
  readonly url: string;
  readonly statusUrlTemplate?: string;
  readonly allowedMethods: readonly ("POST" | "PUT" | "PATCH")[];
  readonly allowPrivateNetwork?: boolean;
  readonly timeoutMs?: number;
  /** Image uploads are separate host approvals and cannot reuse a JSON destination. */
  readonly multipart?: "message-png";
  readonly credentialRoutes?: Readonly<Record<string, "GET" | "POST">>;
}

type CredentialRequest = (path: string, options: { json?: string; bearer?: string }) => Promise<string>;

export interface RestrictedEgressOptions {
  readonly destinations: ReadonlyMap<string, ApprovedDestination>;
  readonly resolveCredential: (credentialBinding: string, purpose: string, destinationId: string,
    request?: CredentialRequest) => Promise<Record<string, string>>;
  /** Plain payloads are measured as-is. Trusted notice renderers also supply the final text inside the envelope. */
  readonly renderPayload: (input: { readonly resultRef: string; readonly template: BindingId; readonly maxBodyBytes?: number }, call: Call) =>
    Promise<string | { readonly serializedBody: string; readonly text: string; readonly transaction?: StateCommit } |
      { readonly messagePng: Uint8Array }>;
  /** Host adapters supply fixed reason codes only, never the provider's message. */
  readonly confirmResponse?: (status: number, body: string, requestBytes: number) =>
    { readonly remoteRef?: string; readonly proofRef?: string } |
    { readonly rejected: true; readonly reasonCode?: string } |
    { readonly unverified: true; readonly reasonCode: string } | undefined;
  /** Entire request including JSON escaping and any host-generated signature. */
  readonly maxRequestBytes?: number;
  readonly signPayload?: (body: string) => string;
  readonly checkAuthorized: (call: Call, destinationId: string) => void;
  readonly stateStore?: StateStore;
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: (hostname: string) => Promise<{ readonly address: string }>;
  readonly now?: () => number;
}

export function isPrivateIpAddress(ip: string): boolean {
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80")) {
    return true;
  }
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const parts = v4.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

interface PreparedEgressRecord {
  readonly intent: Intent;
  readonly destination: ApprovedDestination;
  readonly credential: BindingId;
  readonly method: "POST" | "PUT" | "PATCH";
  /** Removed at detail expiry. A status query never needs the body. */
  readonly serializedBody?: string;
  readonly boundary?: string;
  readonly claimed?: boolean;
}

type StoredEgressRecord = Omit<PreparedEgressRecord, "destination"> & {
  readonly workspace: string;
  readonly destinationDigest: string;
};

/** Build a conditional cleanup to commit under the owning delivery's version.
 * A pending status lookup must retain its original scope, destination and idempotency key. */
export async function expirePreparedEgress(
  store: StateStore, workspace: string, intent: Intent, needsStatus: boolean, call: Call,
): Promise<StateMutation | undefined> {
  const key = { collection: PREPARED_EGRESS, key: intent.id };
  const row = await store.read<StoredEgressRecord>(key, call);
  const value = row?.value;
  if (!row || !value || value.workspace !== workspace || value.intent.id !== intent.id ||
      value.intent.targetObject !== intent.targetObject || value.intent.digest !== intent.digest) return;
  // Host-only multipart image uploads have no status endpoint.
  if (!needsStatus || value.boundary) return { ...key, expectedVersion: row.version, op: "delete" };
  if (value.serializedBody === undefined) return;
  return { ...key, expectedVersion: row.version, op: "put", value: {
    intent: value.intent, method: value.method, credential: value.credential, workspace, destinationDigest: value.destinationDigest,
  } satisfies StoredEgressRecord };
}

// Freeze the exact wire body, including its boundary. There are deliberately no
// caller-controlled field names, filenames, MIME types or extra form fields.
function messageImage(png: Uint8Array) {
  const image = Buffer.from(png);
  const boundary = "AICR-" + digestStructured(image.toString("base64")).slice(0, 40);
  if (image.includes(boundary)) throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_multipart");
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image_type"\r\n\r\nmessage\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="review.png"\r\nContent-Type: image/png\r\n\r\n`),
    image, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { serializedBody: body.toString("base64"), boundary, bodyBytes: image.byteLength };
}

async function readReceiptBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return body + decoder.decode();
    bytes += value.byteLength;
    if (bytes > MAX_RECEIPT_BODY_BYTES) {
      await reader.cancel();
      throw createSdkError(ErrorCode.QuotaExceeded, "errors.egress_response_too_large");
    }
    body += decoder.decode(value, { stream: true });
  }
}

/**
 * Host-controlled restricted network Egress enforcing:
 * - pre-registered destination allowlist
 * - DNS resolution + private IP SSRF guard (unless explicitly allowlisted)
 * - redirect disabled (`redirect: "error"`)
 * - host-boundary credential injection (plugins never see raw secrets)
 * - pre-dispatch revocation check & optional status reconciliation
 */
export function createRestrictedEgress(
  options: RestrictedEgressOptions,
  targetDestinationId?: BindingId,
): Egress {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const dnsLookup = options.dnsLookup ?? ((host: string) => lookup(host));
  const now = options.now ?? Date.now;
  const prepared = new Map<string, StoredEgressRecord>();

  async function loadPrepared(input: { intentId: string; digest: string }, call: Call) {
    const row = await options.stateStore?.read<StoredEgressRecord>({ collection: PREPARED_EGRESS, key: input.intentId }, call);
    const record = options.stateStore ? row?.value : prepared.get(input.intentId);
    if (!record || record.intent.digest !== input.digest || record.workspace !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.egress_intent_mismatch");
    }
    const destination = options.destinations.get(record.intent.destination as BindingId);
    if (!destination || digestStructured(destination) !== record.destinationDigest) {
      throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
    }
    if (!!destination.multipart !== !!record.boundary || (record.boundary &&
        (!/^AICR-[0-9a-f]{40}$/u.test(record.boundary) || digestStructured({
          destination: destination.id, method: record.method, body: record.serializedBody,
          resultRef: record.intent.targetObject, boundary: record.boundary,
        }) !== input.digest))) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.egress_intent_mismatch");
    }
    return { ...record, destination, rowVersion: row?.version };
  }

  async function verifyDispatch(call: Call, destinationId: BindingId) {
    options.checkAuthorized(call, destinationId);
    if (call.queueLease) await options.stateStore?.commit({ preconditions: [], mutations: [] }, call);
    call.signal.throwIfAborted();
    call.scope.signal?.throwIfAborted();
  }

  async function verifyDestinationIp(dest: ApprovedDestination): Promise<URL> {
    const parsed = new URL(dest.url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw createSdkError(ErrorCode.Denied, "errors.egress_invalid_url", { args: { destination: dest.id } });
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/gu, "");
    const resolvedIp = isIP(hostname) ? hostname : (await dnsLookup(hostname)).address;
    if (!dest.allowPrivateNetwork && isPrivateIpAddress(resolvedIp)) {
      throw createSdkError(ErrorCode.Denied, "errors.egress_ssrf_private_ip_blocked", {
        args: { destination: dest.id },
      });
    }
    return parsed;
  }

  const baseEgress: Egress = {
    async prepare(input, call, stage): Promise<Intent> {
      options.checkAuthorized(call, input.destination);
      const dest = options.destinations.get(input.destination);
      if (!dest) {
        throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved", {
          args: { destination: input.destination },
        });
      }
      if (!dest.allowedMethods.includes(input.method)) {
        throw createSdkError(ErrorCode.Denied, "errors.egress_method_not_allowed", {
          args: { destination: dest.id, method: input.method },
        });
      }
      const rendered = await options.renderPayload({
        resultRef: input.resultRef,
        template: input.template,
        ...(input.maxBodyBytes !== undefined ? { maxBodyBytes: input.maxBodyBytes } : {}),
      }, call);
      const image = typeof rendered !== "string" && "messagePng" in rendered;
      if (image !== !!dest.multipart || (image && (input.method !== "POST" || !options.stateStore ||
          !options.confirmResponse || options.signPayload || dest.statusUrlTemplate))) {
        throw createSdkError(ErrorCode.Denied, "errors.egress_invalid_multipart");
      }
      const { serializedBody, bodyBytes, boundary } = image ? messageImage(rendered.messagePng) : {
        serializedBody: typeof rendered === "string" ? rendered : rendered.serializedBody,
        bodyBytes: Buffer.byteLength(typeof rendered === "string" ? rendered : rendered.text),
        boundary: undefined,
      };
      if (input.maxBodyBytes !== undefined && bodyBytes > input.maxBodyBytes) {
        throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
      }
      const digest = digestStructured({
        destination: dest.id,
        method: input.method,
        body: serializedBody,
        resultRef: input.resultRef,
        ...(boundary && { boundary }),
      });
      const id = `egr-${randomUUID()}`;
      const intent: Intent = {
        id,
        instanceId: call.scope.instanceId,
        destination: dest.id,
        targetObject: input.resultRef,
        action: input.method,
        contentVersion: "1",
        idempotencyKey: `${input.resultRef}:${dest.id}:${input.method}:${digest.slice(0, 16)}`,
        credentialPurpose: boundary ? "delivery.upload" : "delivery.send",
        bodyBytes,
        digest,
      };
      const frozen = {
        intent,
        destinationDigest: digestStructured(dest),
        workspace: call.scope.workspaceUid ?? call.scope.workspaceId,
        credential: input.credential,
        method: input.method,
        serializedBody,
        ...(boundary && { boundary }),
      };
      if (options.stateStore) {
        const related = typeof rendered === "string" || image ? undefined : rendered.transaction;
        const transaction: StateCommit = {
          ...related,
          preconditions: [...(related?.preconditions ?? []), { collection: PREPARED_EGRESS, key: id, expectedVersion: null }],
          mutations: [...(related?.mutations ?? []), { collection: PREPARED_EGRESS, key: id, op: "put", value: frozen }],
        };
        if (stage) stage(transaction);
        else await options.stateStore.commit(transaction, call);
      } else {
        prepared.set(id, frozen);
      }
      return intent;
    },

    async dispatch(input, call): Promise<Receipt> {
      const record = await loadPrepared(input, call);
      if (record.serializedBody === undefined) throw createSdkError(ErrorCode.Expired, "errors.egress_body_expired");
      const { destination, rowVersion, ...frozen } = record;
      options.checkAuthorized(call, destination.id);
      if (call.signal.aborted || call.scope.signal?.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.cancelled");
      }
      const url = await verifyDestinationIp(destination);
      const timeoutMs = destination.timeoutMs ?? 15_000;
      const signal = AbortSignal.any([call.signal, call.scope.signal ?? call.signal, AbortSignal.timeout(timeoutMs)]);
      const reject = (reasonCode: string): Receipt => ({
        id: "rcpt-denied-" + record.intent.id, operationId: call.operationId, at: now(),
        state: "rejected", reasonCode, digest: record.intent.digest,
      });
      const request: CredentialRequest = async (path, { json, bearer }) => {
        const method = destination.credentialRoutes?.[path];
        const endpoint = new URL(path, url);
        if (endpoint.origin !== url.origin || endpoint.pathname !== path ||
            method !== (json === undefined ? "GET" : "POST")) {
          throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
        }
        await verifyDestinationIp({ ...destination, url: endpoint.href });
        await verifyDispatch(call, destination.id);
        signal.throwIfAborted();
        const response = await fetchImpl(endpoint.href, {
          method, redirect: "error", signal,
          headers: { ...(bearer && { authorization: "Bearer " + bearer }), ...(json && { "content-type": "application/json" }) },
          ...(json !== undefined && { body: json }),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          throw createSdkError(ErrorCode.Denied, "errors.egress_invalid_credential");
        }
        return readReceiptBody(response);
      };
      if (record.boundary) {
        // Image creation has no provider idempotency contract. Persist the
        // single-use claim before any request, including credential exchange.
        const key = { collection: PREPARED_EGRESS, key: record.intent.id };
        if (!options.stateStore || rowVersion === undefined || record.claimed) {
          return { ...reject("upload_already_attempted"), state: "unknown" };
        }
        await options.stateStore.commit({
          preconditions: [{ ...key, expectedVersion: rowVersion }],
          mutations: [{ ...key, op: "put", value: { ...frozen, claimed: true } }],
        }, call);
      }
      const authHeaders = await options.resolveCredential(
        record.credential,
        record.intent.credentialPurpose,
        destination.id,
        request,
      );
      await verifyDispatch(call, destination.id);

      try {
        const body = record.boundary ? Buffer.from(record.serializedBody, "base64") :
          options.signPayload?.(record.serializedBody) ?? record.serializedBody;
        if (options.maxRequestBytes !== undefined && Buffer.byteLength(body) > options.maxRequestBytes) {
          return reject("output_budget_exceeded");
        }
        signal.throwIfAborted();
        const resp = await fetchImpl(url.toString(), {
          method: record.method,
          headers: record.boundary ? {
            "content-type": "multipart/form-data; boundary=" + record.boundary, ...authHeaders,
          } : {
            "content-type": "application/json",
            "idempotency-key": record.intent.idempotencyKey,
            "x-aicr-intent-id": record.intent.id,
            ...authHeaders,
          },
          body,
          redirect: "error",
          signal,
        });
        if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
          let remoteRef: string | undefined;
          let proofRef: string | undefined;
          if (options.confirmResponse) {
            const proof = options.confirmResponse(resp.status, await readReceiptBody(resp), Buffer.byteLength(body));
            if (proof && "rejected" in proof) return reject(proof.reasonCode ?? "provider_rejected");
            if (!proof || "unverified" in proof) return {
              id: `rcpt-uncertain-${record.intent.id}`,
              operationId: call.operationId,
              state: "unknown",
              at: now(),
              digest: record.intent.digest,
              reasonCode: proof?.reasonCode ?? "response_unverified",
            };
            remoteRef = proof.remoteRef;
            proofRef = proof.proofRef;
          } else {
            try {
              const json = (await resp.json()) as { readonly id?: string | number };
              if (typeof json?.id === "string") remoteRef = json.id;
              else if (typeof json?.id === "number" && Number.isSafeInteger(json.id) && json.id > 0) remoteRef = String(json.id);
            } catch {
              // 204 or non-JSON ok response
            }
          }
          return {
            id: `rcpt-${record.intent.id}`,
            operationId: call.operationId,
            state: "confirmed",
            at: now(),
            digest: record.intent.digest,
            ...(remoteRef ? { remoteRef } : {}),
            ...(proofRef ? { proofRef } : {}),
          };
        }
        if (resp.status === 202) {
          return {
            id: `rcpt-async-${record.intent.id}`,
            operationId: call.operationId,
            state: "unknown",
            at: now(),
            digest: record.intent.digest,
            reasonCode: "accepted_async_202",
          };
        }
        if (resp.status === 429) {
          const at = now();
          const retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"), at);
          return {
            id: `rcpt-429-${record.intent.id}`,
            operationId: call.operationId,
            state: "rejected",
            at,
            digest: record.intent.digest,
            reasonCode: "rate_limited_429",
            ...(retryAfterMs !== undefined && { retryAfterMs }),
          };
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408) {
          return {
            id: `rcpt-${resp.status}-${record.intent.id}`,
            operationId: call.operationId,
            state: "rejected",
            at: now(),
            digest: record.intent.digest,
            reasonCode: `http_${resp.status}`,
          };
        }
        return {
          id: `rcpt-uncertain-${record.intent.id}`,
          operationId: call.operationId,
          state: "unknown",
          at: now(),
          digest: record.intent.digest,
          reasonCode: `http_${resp.status}_uncertain`,
        };
      } catch {
        return {
          id: `rcpt-net-${record.intent.id}`,
          operationId: call.operationId,
          state: "unknown",
          at: now(),
          digest: record.intent.digest,
          reasonCode: "transport_error_uncertain",
        };
      }
    },
  };

  // Explicit capability negotiation (T90): ONLY attach `status` when the bound destination declares a status URL!
  const targetDest = targetDestinationId ? options.destinations.get(targetDestinationId) : undefined;
  const hasAnyStatusUrl = targetDest
    ? Boolean(targetDest.statusUrlTemplate)
    : [...options.destinations.values()].some((d) => Boolean(d.statusUrlTemplate));

  if (!hasAnyStatusUrl) {
    return baseEgress;
  }

  return {
    ...baseEgress,
    async status(input, call): Promise<Receipt> {
      const record = await loadPrepared(input, call);
      if (!record.destination.statusUrlTemplate) {
        throw createSdkError(ErrorCode.NotFound, "errors.egress_status_unsupported");
      }
      options.checkAuthorized(call, record.destination.id);
      const statusUrl = record.destination.statusUrlTemplate
        .replaceAll("{{intentId}}", encodeURIComponent(record.intent.id))
        .replaceAll("{{idempotencyKey}}", encodeURIComponent(record.intent.idempotencyKey));
      await verifyDestinationIp({ ...record.destination, url: statusUrl });
      const authHeaders = await options.resolveCredential(
        record.credential,
        "delivery.status",
        record.destination.id,
      );
      await verifyDispatch(call, record.destination.id);
      const resp = await fetchImpl(statusUrl, {
        method: "GET",
        headers: { ...authHeaders },
        redirect: "error",
        signal: AbortSignal.any([call.signal, AbortSignal.timeout(record.destination.timeoutMs ?? 15_000)]),
      });
      if (!resp.ok) {
        return {
          id: `rcpt-status-err-${record.intent.id}`,
          operationId: call.operationId,
          state: "unknown",
          at: now(),
          digest: record.intent.digest,
          reasonCode: `status_http_${resp.status}`,
        };
      }
      const body = (await resp.json()) as { readonly state?: string; readonly remoteRef?: string };
      const mappedState =
        body.state === "confirmed" ? "confirmed" : body.state === "rejected" ? "rejected" : "unknown";
      return {
        id: `rcpt-status-${record.intent.id}`,
        operationId: call.operationId,
        state: mappedState,
        at: now(),
        digest: record.intent.digest,
        ...(body.remoteRef ? { remoteRef: body.remoteRef } : {}),
      };
    },
  };
}
