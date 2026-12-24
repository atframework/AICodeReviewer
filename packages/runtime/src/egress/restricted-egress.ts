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
import type { Egress, Intent } from "@aicr/plugin-sdk/contracts/output";

export interface ApprovedDestination {
  readonly id: BindingId;
  readonly url: string;
  readonly statusUrlTemplate?: string;
  readonly allowedMethods: readonly ("POST" | "PUT" | "PATCH")[];
  readonly allowPrivateNetwork?: boolean;
  readonly timeoutMs?: number;
}

export interface RestrictedEgressOptions {
  readonly destinations: ReadonlyMap<string, ApprovedDestination>;
  readonly resolveCredential: (credentialBinding: string, purpose: string, destinationId: string) => Promise<Record<string, string>>;
  readonly renderPayload: (input: { readonly resultRef: string; readonly template: BindingId }) => Promise<string>;
  readonly checkAuthorized: (call: Call, destinationId: string) => void;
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
  readonly serializedBody: string;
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
  const prepared = new Map<string, PreparedEgressRecord>();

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
    async prepare(input, call): Promise<Intent> {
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
      const serializedBody = await options.renderPayload({
        resultRef: input.resultRef,
        template: input.template,
      });
      const digest = digestStructured({
        destination: dest.id,
        method: input.method,
        body: serializedBody,
        resultRef: input.resultRef,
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
        credentialPurpose: "delivery.send",
        digest,
      };
      prepared.set(id, {
        intent,
        destination: dest,
        credential: input.credential,
        method: input.method,
        serializedBody,
      });
      return intent;
    },

    async dispatch(input, call): Promise<Receipt> {
      const record = prepared.get(input.intentId);
      if (!record || record.intent.digest !== input.digest) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.egress_intent_mismatch");
      }
      options.checkAuthorized(call, record.destination.id);
      if (call.signal.aborted) {
        throw createSdkError(ErrorCode.Cancelled, "errors.cancelled");
      }
      const url = await verifyDestinationIp(record.destination);
      const authHeaders = await options.resolveCredential(
        record.credential,
        "delivery.send",
        record.destination.id,
      );
      const timeoutMs = record.destination.timeoutMs ?? 15_000;
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(timeoutMs)]);

      try {
        const resp = await fetchImpl(url.toString(), {
          method: record.method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": record.intent.idempotencyKey,
            "x-aicr-intent-id": record.intent.id,
            ...authHeaders,
          },
          body: record.serializedBody,
          redirect: "error",
          signal,
        });
        if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
          let remoteRef: string | undefined;
          try {
            const json = (await resp.json()) as { readonly id?: string };
            if (typeof json?.id === "string") remoteRef = json.id;
          } catch {
            // 204 or non-JSON ok response
          }
          return {
            id: `rcpt-${record.intent.id}`,
            operationId: call.operationId,
            state: "confirmed",
            at: now(),
            digest: record.intent.digest,
            ...(remoteRef ? { remoteRef } : {}),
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
          const retryAfter = resp.headers.get("retry-after");
          const seconds = retryAfter ? Number.parseInt(retryAfter, 10) : NaN;
          return {
            id: `rcpt-429-${record.intent.id}`,
            operationId: call.operationId,
            state: "rejected",
            at: now(),
            digest: record.intent.digest,
            reasonCode: "rate_limited_429",
            ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {}),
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
      const record = prepared.get(input.intentId);
      if (!record || record.intent.digest !== input.digest) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.egress_intent_mismatch");
      }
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
      const resp = await fetchImpl(statusUrl, {
        method: "GET",
        headers: { ...authHeaders },
        redirect: "error",
        signal: call.signal,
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
