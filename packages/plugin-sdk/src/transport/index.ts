import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

import { createSdkError, ErrorCode, failureSchema, isSdkError, toFailure, type Failure } from "../errors/index.js";
import { digestStructured, validateContract } from "../schemas/index.js";

export const WIRE_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_IN_FLIGHT = 64;
export const DEFAULT_HEARTBEAT_MS = 15_000;

export const wireKindSchema = z.enum([
  "hello",
  "ready",
  "invoke",
  "chunk",
  "ack",
  "end",
  "error",
  "cancel",
  "heartbeat",
]);

export type WireKind = z.infer<typeof wireKindSchema>;

export const wireEnvelopeSchema = z.object({
  version: z.number().int().positive(),
  kind: wireKindSchema,
  requestId: z.string().min(1),
  parentId: z.string().min(1).optional(),
  instanceId: z.string().min(1),
  generation: z.string().min(1),
  scopeRef: z.string().min(1),
  fence: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  deadline: z.number().int().nonnegative(),
  payload: z.unknown(),
}).strict();

export type WireEnvelope = z.infer<typeof wireEnvelopeSchema>;

export const helloPayloadSchema = z.object({
  wireVersions: z.array(z.number().int().positive()).min(1),
  pluginLockDigest: z.string().min(1),
  portVersions: z.record(z.string().min(1), z.number().int().positive()),
  schemaDigest: z.string().min(1),
  maxFrameBytes: z.number().int().positive(),
  maxInFlight: z.number().int().positive(),
  heartbeatMs: z.number().int().positive(),
}).strict();

export type HelloPayload = z.infer<typeof helloPayloadSchema>;

export const readyPayloadSchema = z.object({
  wireVersion: z.number().int().positive(),
  pluginLockDigest: z.string().min(1),
  negotiatedPorts: z.record(z.string().min(1), z.number().int().positive()),
  maxFrameBytes: z.number().int().positive(),
  maxInFlight: z.number().int().positive(),
  heartbeatMs: z.number().int().positive(),
  capabilities: z.array(z.string().min(1)).default([]),
}).strict();

export type ReadyPayload = z.infer<typeof readyPayloadSchema>;

export function negotiateHandshake(hostHello: HelloPayload, peerHello: HelloPayload): ReadyPayload {
  const sharedVersions = hostHello.wireVersions
    .filter((v) => peerHello.wireVersions.includes(v))
    .sort((a, b) => b - a);
  if (sharedVersions.length === 0) {
    throw createSdkError(ErrorCode.VersionMismatch, "errors.wire_version_mismatch", {
      args: { host: hostHello.wireVersions.join(","), peer: peerHello.wireVersions.join(",") },
    });
  }
  if (hostHello.pluginLockDigest !== peerHello.pluginLockDigest) {
    throw createSdkError(ErrorCode.VersionMismatch, "errors.plugin_lock_digest_mismatch");
  }
  const negotiatedPorts: Record<string, number> = {};
  for (const [port, version] of Object.entries(peerHello.portVersions)) {
    const hostVersion = hostHello.portVersions[port];
    if (hostVersion !== undefined && hostVersion === version) {
      negotiatedPorts[port] = version;
    }
  }
  return {
    wireVersion: sharedVersions[0]!,
    pluginLockDigest: hostHello.pluginLockDigest,
    negotiatedPorts,
    maxFrameBytes: Math.min(hostHello.maxFrameBytes, peerHello.maxFrameBytes),
    maxInFlight: Math.min(hostHello.maxInFlight, peerHello.maxInFlight),
    heartbeatMs: Math.min(hostHello.heartbeatMs, peerHello.heartbeatMs),
    capabilities: [],
  };
}

/**
 * 4-byte big-endian length header + UTF-8 JSON framing (docs/design/plugin-platform/sdk.md).
 */
export function encodeFrame(envelope: WireEnvelope, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Buffer {
  validateContract(wireEnvelopeSchema, envelope, "wireEnvelope");
  const body = Buffer.from(JSON.stringify(envelope), "utf8");
  if (body.byteLength > maxFrameBytes) {
    throw createSdkError(ErrorCode.FrameTooLarge, "errors.frame_too_large", {
      args: { bytes: body.byteLength, maxFrameBytes },
    });
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

/**
 * Streaming decoder that checks the 4-byte length prefix BEFORE allocating
 * payload buffers, rejecting oversized frames immediately.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private maxFrameBytes: number;

  constructor(maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  setMaxFrameBytes(limit: number): void {
    this.maxFrameBytes = limit;
  }

  push(chunk: Uint8Array): WireEnvelope[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: WireEnvelope[] = [];
    while (this.buffer.length >= 4) {
      const frameLength = this.buffer.readUInt32BE(0);
      if (frameLength === 0 || frameLength > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw createSdkError(ErrorCode.FrameTooLarge, "errors.frame_too_large", {
          args: { bytes: frameLength, maxFrameBytes: this.maxFrameBytes },
        });
      }
      if (this.buffer.length < 4 + frameLength) {
        break;
      }
      const rawJson = this.buffer.subarray(4, 4 + frameLength).toString("utf8");
      this.buffer = this.buffer.subarray(4 + frameLength);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (error) {
        throw createSdkError(ErrorCode.TransportError, "errors.wire_invalid_json", { cause: error });
      }
      frames.push(validateContract(wireEnvelopeSchema, parsed, "wireEnvelope"));
    }
    return frames;
  }
}

export interface RpcInvokePayload {
  readonly method: string;
  readonly args: unknown;
  readonly idempotencyKey?: string;
  readonly callMeta?: {
    readonly callId: string;
    readonly logicalCallId: string;
    readonly operationId: string;
    readonly attemptId: string;
    readonly workspaceId: string;
  };
}

export interface RpcChunkPayload {
  readonly data: unknown;
  readonly digest: string;
}

export interface FramedPeerOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly instanceId: string;
  readonly generation: string;
  readonly scopeRef: string;
  readonly fence: number;
  readonly maxFrameBytes?: number;
  readonly maxInFlight?: number;
  readonly ackWindow?: number;
  readonly onInvoke: (
    payload: RpcInvokePayload,
    envelope: WireEnvelope,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly onProtocolError?: (error: Failure) => void;
}

interface PendingOutbound {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly chunks: unknown[];
  expectedChunkSeq: number;
  seenChunkDigests: Map<number, string>;
}

/**
 * Bidirectional framed RPC peer shared by in-process loopback tests, isolated
 * child-process plugins, and remote stream adapters.
 */
export class FramedRpcPeer {
  private readonly decoder: FrameDecoder;
  private readonly pendingOutbound = new Map<string, PendingOutbound>();
  private readonly activeInbound = new Map<string, AbortController>();
  private readonly options: FramedPeerOptions;
  private maxFrameBytes: number;
  private maxInFlight: number;
  private currentFence: number;
  private closed = false;
  private outboundSeq = 0;

  constructor(options: FramedPeerOptions) {
    this.options = options;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.currentFence = options.fence;
    this.decoder = new FrameDecoder(this.maxFrameBytes);

    options.input.on("data", (chunk: Buffer) => {
      this.handleData(chunk);
    });
    options.input.on("close", () => {
      this.failAllPending(createSdkError(ErrorCode.TransportError, "errors.wire_closed"));
    });
    options.input.on("error", (err) => {
      this.failAllPending(createSdkError(ErrorCode.TransportError, "errors.wire_stream_error", { cause: err }));
    });
  }

  updateNegotiatedLimits(ready: ReadyPayload): void {
    this.maxFrameBytes = ready.maxFrameBytes;
    this.maxInFlight = ready.maxInFlight;
    this.decoder.setMaxFrameBytes(ready.maxFrameBytes);
  }

  updateFence(fence: number): void {
    this.currentFence = fence;
  }

  sendEnvelope(partial: Omit<WireEnvelope, "version" | "instanceId" | "generation" | "scopeRef" | "fence" | "seq"> & { readonly seq?: number }): void {
    if (this.closed) {
      throw createSdkError(ErrorCode.TransportError, "errors.wire_closed");
    }
    const envelope: WireEnvelope = {
      version: WIRE_PROTOCOL_VERSION,
      instanceId: this.options.instanceId,
      generation: this.options.generation,
      scopeRef: this.options.scopeRef,
      fence: this.currentFence,
      seq: partial.seq ?? ++this.outboundSeq,
      ...partial,
    };
    const encoded = encodeFrame(envelope, this.maxFrameBytes);
    this.options.output.write(encoded);
  }

  async invoke(
    payload: RpcInvokePayload,
    options: { readonly deadlineMs: number; readonly parentId?: string; readonly signal?: AbortSignal } = {
      deadlineMs: Date.now() + 30_000,
    },
  ): Promise<unknown> {
    if (this.closed) {
      throw createSdkError(ErrorCode.TransportError, "errors.wire_closed");
    }
    if (this.pendingOutbound.size >= this.maxInFlight) {
      throw createSdkError(ErrorCode.RateLimited, "errors.wire_max_inflight", {
        args: { maxInFlight: this.maxInFlight },
      });
    }
    const requestId = randomUUID();
    const remainingMs = Math.max(1, options.deadlineMs - Date.now());

    return new Promise((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        const entry = this.pendingOutbound.get(requestId);
        if (entry?.timer) clearTimeout(entry.timer);
        this.pendingOutbound.delete(requestId);
      };

      const onAbort = () => {
        if (!this.pendingOutbound.has(requestId)) return;
        cleanup();
        try {
          this.sendEnvelope({
            kind: "cancel",
            requestId,
            deadline: options.deadlineMs,
            payload: { reason: "aborted" },
          });
        } catch {
          // Best-effort cancel notification on closed stream
        }
        rejectPromise(createSdkError(ErrorCode.Cancelled, "errors.cancelled"));
      };

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (!this.pendingOutbound.has(requestId)) return;
        cleanup();
        try {
          this.sendEnvelope({
            kind: "cancel",
            requestId,
            deadline: options.deadlineMs,
            payload: { reason: "timeout" },
          });
        } catch {
          // ignore
        }
        rejectPromise(createSdkError(ErrorCode.Timeout, "errors.wire_timeout"));
      }, remainingMs);

      this.pendingOutbound.set(requestId, {
        resolve: (value) => {
          options.signal?.removeEventListener("abort", onAbort);
          cleanup();
          resolvePromise(value);
        },
        reject: (err) => {
          options.signal?.removeEventListener("abort", onAbort);
          cleanup();
          rejectPromise(err);
        },
        timer,
        chunks: [],
        expectedChunkSeq: 1,
        seenChunkDigests: new Map(),
      });

      this.sendEnvelope({
        kind: "invoke",
        requestId,
        ...(options.parentId ? { parentId: options.parentId } : {}),
        deadline: options.deadlineMs,
        payload,
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.activeInbound.values()) {
      controller.abort("peer_closed");
    }
    this.activeInbound.clear();
    this.failAllPending(createSdkError(ErrorCode.TransportError, "errors.wire_closed"));
  }

  private failAllPending(error: unknown): void {
    for (const entry of this.pendingOutbound.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pendingOutbound.clear();
  }

  private handleData(chunk: Buffer): void {
    let frames: WireEnvelope[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      const failure = toFailure(error);
      this.options.onProtocolError?.(failure);
      this.failAllPending(error);
      return;
    }

    for (const frame of frames) {
      if (frame.version !== WIRE_PROTOCOL_VERSION) {
        this.options.onProtocolError?.(
          createSdkError(ErrorCode.VersionMismatch, "errors.wire_version_mismatch").toFailure(),
        );
        continue;
      }
      if (frame.scopeRef !== this.options.scopeRef) {
        this.options.onProtocolError?.(
          createSdkError(ErrorCode.Denied, "errors.wire_scope_mismatch").toFailure(),
        );
        continue;
      }
      if (frame.fence < this.currentFence) {
        this.options.onProtocolError?.(
          createSdkError(ErrorCode.LostLease, "errors.wire_stale_fence").toFailure(),
        );
        continue;
      }

      if (frame.kind === "invoke") {
        void this.handleInboundInvoke(frame);
      } else if (frame.kind === "cancel") {
        this.activeInbound.get(frame.requestId)?.abort("cancelled_by_peer");
      } else if (frame.kind === "chunk") {
        this.handleInboundChunk(frame);
      } else if (frame.kind === "end") {
        const pending = this.pendingOutbound.get(frame.requestId);
        if (pending) {
          pending.resolve(frame.payload);
        }
      } else if (frame.kind === "error") {
        const pending = this.pendingOutbound.get(frame.requestId);
        if (pending) {
          const parsed = failureSchema.safeParse(frame.payload);
          const failure: Failure = parsed.success
            ? {
                code: parsed.data.code,
                messageKey: parsed.data.messageKey,
                args: parsed.data.args,
                retryClass: parsed.data.retryClass,
                ...(parsed.data.retryAfterMs !== undefined ? { retryAfterMs: parsed.data.retryAfterMs } : {}),
                ...(parsed.data.diagnosticRef !== undefined ? { diagnosticRef: parsed.data.diagnosticRef } : {}),
              }
            : createSdkError(ErrorCode.TransportError, "errors.wire_remote_error").toFailure();
          pending.reject(createSdkError(failure.code, failure.messageKey, {
            args: failure.args,
            retryClass: failure.retryClass,
            ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
            ...(failure.diagnosticRef !== undefined ? { diagnosticRef: failure.diagnosticRef } : {}),
          }));
        }
      } else if (frame.kind === "heartbeat") {
        // Keep-alive accepted.
      }
    }
  }

  private handleInboundChunk(frame: WireEnvelope): void {
    const pending = this.pendingOutbound.get(frame.requestId);
    if (!pending) return;
    const payload = frame.payload as RpcChunkPayload;
    const computedDigest = digestStructured(payload.data);
    const existingDigest = pending.seenChunkDigests.get(frame.seq);
    if (existingDigest !== undefined) {
      if (existingDigest !== computedDigest) {
        pending.reject(createSdkError(ErrorCode.InvalidContract, "errors.wire_chunk_conflict"));
      }
      return;
    }
    if (frame.seq !== pending.expectedChunkSeq) {
      pending.reject(createSdkError(ErrorCode.InvalidContract, "errors.wire_chunk_out_of_order"));
      return;
    }
    pending.seenChunkDigests.set(frame.seq, computedDigest);
    pending.chunks.push(payload.data);
    pending.expectedChunkSeq += 1;
    this.sendEnvelope({
      kind: "ack",
      requestId: frame.requestId,
      seq: frame.seq,
      deadline: frame.deadline,
      payload: { ackSeq: frame.seq },
    });
  }

  private async handleInboundInvoke(frame: WireEnvelope): Promise<void> {
    const controller = new AbortController();
    this.activeInbound.set(frame.requestId, controller);
    try {
      const payload = frame.payload as RpcInvokePayload;
      const result = await this.options.onInvoke(payload, frame, controller.signal);
      if (controller.signal.aborted) {
        this.sendEnvelope({
          kind: "error",
          requestId: frame.requestId,
          deadline: frame.deadline,
          payload: createSdkError(ErrorCode.Cancelled, "errors.cancelled").toFailure(),
        });
        return;
      }
      this.sendEnvelope({
        kind: "end",
        requestId: frame.requestId,
        deadline: frame.deadline,
        payload: result,
      });
    } catch (error) {
      const failure = isSdkError(error) ? error.toFailure() : toFailure(error);
      try {
        this.sendEnvelope({
          kind: "error",
          requestId: frame.requestId,
          deadline: frame.deadline,
          payload: failure,
        });
      } catch {
        // Ignore write error if stream already closed.
      }
    } finally {
      this.activeInbound.delete(frame.requestId);
    }
  }
}
