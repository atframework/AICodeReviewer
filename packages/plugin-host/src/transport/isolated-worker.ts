import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createSdkError,
  ErrorCode,
  type Call,
  type PortName,
  type Ports,
} from "@aicr/plugin-sdk";
import type { PluginManifest } from "@aicr/plugin-sdk/manifest";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_IN_FLIGHT,
  FrameDecoder,
  FramedRpcPeer,
  helloPayloadSchema,
  negotiateHandshake,
  WIRE_PROTOCOL_VERSION,
  type HelloPayload,
  type ReadyPayload,
} from "@aicr/plugin-sdk/transport";

export interface IsolatedPluginOptions {
  readonly entryPath: string;
  readonly manifest: PluginManifest;
  readonly config: Readonly<Record<string, unknown>>;
  readonly workspaceId: string;
  readonly instanceId: string;
  readonly generation: string;
  readonly lockDigest: string;
  readonly fence: number;
  readonly handshakeTimeoutMs?: number;
  readonly resolveHostBinding: (port: PortName, binding: string) => Record<string, (...args: unknown[]) => Promise<unknown>> | undefined;
  readonly checkAuthorized: () => void;
}

export interface IsolatedPluginHandle {
  readonly scopeRef: string;
  readonly ready: ReadyPayload;
  readonly exportedContributions: ReadonlyMap<string, unknown>;
  updateFence(fence: number): void;
  dispose(): Promise<void>;
}

function resolveWorkerEntryPath(): { readonly execPath: string; readonly args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const jsEntry = resolve(here, "worker-entry.js");
  if (existsSync(jsEntry)) {
    return { execPath: process.execPath, args: [jsEntry] };
  }
  const tsEntry = resolve(here, "worker-entry.ts");
  const repoRoot = resolve(here, "../../../..");
  const tsxCli = resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  if (existsSync(tsEntry) && existsSync(tsxCli)) {
    return { execPath: process.execPath, args: [tsxCli, tsEntry] };
  }
  throw createSdkError(ErrorCode.InternalError, "errors.worker_entry_not_found");
}

function killWorker(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited
  }
}

/**
 * Runs the Wire v1 transport over a child process. The deployment supplies
 * OS-level isolation before using this transport for untrusted plugins.
 */
export async function startIsolatedPlugin(options: IsolatedPluginOptions): Promise<IsolatedPluginHandle> {
  const scopeRef = `scope:${options.workspaceId}:${options.instanceId}:${options.generation}:${randomUUID()}`;
  const availableUseCapabilities: Record<string, string[]> = {};
  for (const req of options.manifest.requires) {
    // Advertise method names for every configured binding string referenced in config.
    for (const val of Object.values(options.config)) {
      if (typeof val !== "string" || !val) continue;
      const hostImpl = options.resolveHostBinding(req.port, val);
      if (hostImpl) {
        availableUseCapabilities[`${req.port}:${val}`] = Object.keys(hostImpl).filter(
          (k) => typeof hostImpl[k] === "function",
        );
      }
    }
  }

  const workerEntry = resolveWorkerEntryPath();
  const child = spawn(workerEntry.execPath, workerEntry.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: process.env.NODE_ENV ?? "production",
      AICR_ISOLATED_PLUGIN_INIT: JSON.stringify({
        entryPath: options.entryPath,
        manifest: options.manifest,
        config: options.config,
        workspaceId: options.workspaceId,
        instanceId: options.instanceId,
        generation: options.generation,
        scopeRef,
        fence: options.fence,
        lockDigest: options.lockDigest,
        availableUseCapabilities,
      }),
    },
  });
  // A failed spawn also closes stdio. The handshake reports that close to its caller.
  child.on("error", () => {});

  if (!child.stdin || !child.stdout) {
    killWorker(child);
    throw createSdkError(ErrorCode.TransportError, "errors.worker_missing_stdio");
  }

  // Worker stderr can contain private configuration or request data.
  child.stderr?.resume();

  // Step 1: Wait for the child's `hello` frame within handshake timeout.
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
  const peerHello = await new Promise<HelloPayload>(
    (resolveHello, rejectHello) => {
      const decoder = new FrameDecoder(DEFAULT_MAX_FRAME_BYTES);
      const timer = setTimeout(() => {
        cleanup();
        killWorker(child);
        rejectHello(createSdkError(ErrorCode.Timeout, "errors.worker_handshake_timeout"));
      }, handshakeTimeoutMs);

      const onData = (chunk: Buffer) => {
        try {
          const frames = decoder.push(chunk);
          for (const frame of frames) {
            if (frame.kind !== "hello" || frame.instanceId !== options.instanceId || frame.generation !== options.generation ||
                frame.scopeRef !== scopeRef || frame.fence !== options.fence) {
              throw createSdkError(ErrorCode.TransportError, "errors.worker_handshake_scope_mismatch");
            }
            const hello = helloPayloadSchema.safeParse(frame.payload);
            if (!hello.success) throw createSdkError(ErrorCode.InvalidContract, "errors.worker_invalid_hello");
            cleanup();
            resolveHello(hello.data);
            return;
          }
        } catch (err) {
          cleanup();
          killWorker(child);
          rejectHello(err);
        }
      };

      const onExit = (code: number | null) => {
        cleanup();
        rejectHello(
          createSdkError(ErrorCode.TransportError, "errors.worker_exited_during_handshake", {
            args: { exitCode: code ?? -1 },
          }),
        );
      };

      const cleanup = () => {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.off("close", onExit);
      };

      child.stdout?.on("data", onData);
      child.once("close", onExit);
    },
  );

  // Step 2: Negotiate Wire v1 handshake and enforce lock digest & port versions.
  const hostPortVersions: Record<string, number> = {};
  for (const provide of options.manifest.provides) {
    hostPortVersions[`${provide.port}:${provide.id}`] = provide.version;
  }
  const hostHello: HelloPayload = {
    wireVersions: [WIRE_PROTOCOL_VERSION],
    pluginLockDigest: options.lockDigest,
    portVersions: hostPortVersions,
    schemaDigest: "v1",
    maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
    maxInFlight: DEFAULT_MAX_IN_FLIGHT,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
  };
  let ready: ReadyPayload;
  try {
    ready = negotiateHandshake(hostHello, peerHello);
    if (peerHello.schemaDigest !== hostHello.schemaDigest || Object.keys(hostPortVersions).some((key) => !ready.negotiatedPorts[key])) {
      throw createSdkError(ErrorCode.VersionMismatch, "errors.worker_contribution_version_mismatch");
    }
  } catch (err) {
    killWorker(child);
    throw err;
  }

  // Step 3: Attach bidirectional FramedRpcPeer for live calls + reverse `ctx.use` callbacks.
  const peer = new FramedRpcPeer({
    input: child.stdout,
    output: child.stdin,
    instanceId: options.instanceId,
    generation: options.generation,
    scopeRef,
    fence: options.fence,
    maxFrameBytes: ready.maxFrameBytes,
    maxInFlight: ready.maxInFlight,
    onInvoke: async (payload, envelope, signal) => {
      options.checkAuthorized();
      if (!payload.method.startsWith("use::")) {
        throw createSdkError(ErrorCode.Denied, "errors.worker_unauthorized_reverse_call");
      }
      const [, port, binding, methodName, trailing] = payload.method.split("::");
      if (!port || !binding || !methodName || trailing !== undefined) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.wire_invalid_method");
      }
      if (!availableUseCapabilities[`${port}:${binding}`]?.includes(methodName)) {
        throw createSdkError(ErrorCode.Denied, "errors.undeclared_port_dependency");
      }
      const impl = options.resolveHostBinding(port as PortName, binding);
      if (!impl || typeof impl[methodName] !== "function") {
        throw createSdkError(ErrorCode.NotFound, "errors.binding_method_not_found", {
          args: { port, binding, method: methodName },
        });
      }
      const call: Call = {
        scope: {
          workspaceId: options.workspaceId as Call["scope"]["workspaceId"],
          instanceId: options.instanceId as Call["scope"]["instanceId"],
          generation: options.generation as Call["scope"]["generation"],
          deadlineMs: envelope.deadline,
          signal,
        },
        callId: payload.callMeta?.callId ?? envelope.requestId,
        logicalCallId: payload.callMeta?.logicalCallId ?? envelope.requestId,
        operationId: payload.callMeta?.operationId ?? envelope.requestId,
        attemptId: (payload.callMeta?.attemptId ?? envelope.requestId) as Call["attemptId"],
        permissionHandle: scopeRef as Call["permissionHandle"],
        fence: envelope.fence,
        deadlineMs: envelope.deadline,
        signal,
        ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
      };
      return impl[methodName]!(payload.args, call);
    },
  });

  try {
    await peer.invoke({ method: "__handshake__", args: ready }, { deadlineMs: Date.now() + handshakeTimeoutMs });
  } catch (error) {
    peer.close();
    killWorker(child);
    throw error;
  }

  // Step 4: Build transparent Port proxies matching the exact negotiated method surface.
  const exportedContributions = new Map<string, unknown>();
  const methodMap = peerHello.exportedMethods ?? {};
  for (const provide of options.manifest.provides) {
    const key = `${provide.port}:${provide.id}`;
    const methods = methodMap[key] ?? [];
    const proxyObj: Record<string, unknown> = Object.create(null);
    for (const methodName of methods) {
      proxyObj[methodName] = async (args: unknown, call: Call) => {
        options.checkAuthorized();
        return peer.invoke(
          {
            method: `${provide.port}::${provide.id}::${methodName}`,
            args,
            ...(call.idempotencyKey ? { idempotencyKey: call.idempotencyKey } : {}),
            callMeta: {
              callId: call.callId,
              logicalCallId: call.logicalCallId,
              operationId: call.operationId,
              attemptId: call.attemptId,
              workspaceId: call.scope.workspaceId,
            },
          },
          { deadlineMs: call.deadlineMs, parentId: call.callId, signal: call.signal },
        );
      };
    }
    exportedContributions.set(key, proxyObj as unknown as Ports[typeof provide.port]);
  }

  let disposed = false;
  return {
    scopeRef,
    ready,
    exportedContributions,
    updateFence(fence: number): void {
      peer.updateFence(fence);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        await peer.invoke({ method: "__dispose__", args: {} }, { deadlineMs: Date.now() + 2000 });
      } catch {
        // Force kill on timeout/disconnect
      }
      peer.close();
      killWorker(child);
    },
  };
}
