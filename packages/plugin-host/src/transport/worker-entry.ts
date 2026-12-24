/**
 * Isolated child-process plugin runner entrypoint.
 * Speaks Wire v1 framed JSON over stdin/stdout (non-TTY), loads a single plugin
 * module from its validated package path, proxies `ctx.use` back to the host
 * over the same framed channel, and exposes contributed port methods to the host.
 */
import { pathToFileURL } from "node:url";

import {
  createSdkError,
  ErrorCode,
  type BindingId,
  type Call,
  type ContributionId,
  type Dispose,
  type Plugin,
  type PluginContext,
  type Ports,
  type Scope,
} from "@aicr/plugin-sdk";
import { parseManifest } from "@aicr/plugin-sdk/manifest";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_IN_FLIGHT,
  FramedRpcPeer,
  WIRE_PROTOCOL_VERSION,
  type HelloPayload,
  type ReadyPayload,
} from "@aicr/plugin-sdk/transport";

interface WorkerInitParams {
  readonly entryPath: string;
  readonly manifest: unknown;
  readonly config: Record<string, unknown>;
  readonly workspaceId: string;
  readonly instanceId: string;
  readonly generation: string;
  readonly scopeRef: string;
  readonly fence: number;
  readonly lockDigest: string;
  readonly availableUseCapabilities: Record<string, readonly string[]>;
}

const provided = new Map<string, Record<string, (...args: unknown[]) => Promise<unknown>>>();
const disposers: Dispose[] = [];

function parseInitEnv(): WorkerInitParams {
  const raw = process.env.AICR_ISOLATED_PLUGIN_INIT;
  if (!raw) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.worker_missing_init");
  }
  return JSON.parse(raw) as WorkerInitParams;
}

async function main(): Promise<void> {
  const init = parseInitEnv();
  const manifest = parseManifest(init.manifest);

  const peer = new FramedRpcPeer({
    input: process.stdin,
    output: process.stdout,
    instanceId: init.instanceId,
    generation: init.generation,
    scopeRef: init.scopeRef,
    fence: init.fence,
    onInvoke: async (payload, envelope, signal) => {
      if (payload.method === "__handshake__") {
        const ready = payload.args as ReadyPayload;
        peer.updateNegotiatedLimits(ready);
        return { ok: true, capabilities: [...provided.keys()] };
      }
      if (payload.method === "__dispose__") {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            await disposers[i]!();
          } catch {
            // continue reverse disposal
          }
        }
        disposers.length = 0;
        provided.clear();
        setImmediate(() => {
          peer.close();
          process.exit(0);
        });
        return { disposed: true };
      }

      const [port, contribId, methodName] = payload.method.split("::");
      if (!port || !contribId || !methodName) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.wire_invalid_method", {
          args: { method: payload.method },
        });
      }
      const impl = provided.get(`${port}:${contribId}`);
      if (!impl || typeof impl[methodName] !== "function") {
        throw createSdkError(ErrorCode.NotFound, "errors.wire_method_not_found", {
          args: { method: payload.method },
        });
      }

      const scope: Scope = {
        workspaceId: (payload.callMeta?.workspaceId ?? init.workspaceId) as Scope["workspaceId"],
        instanceId: init.instanceId as Scope["instanceId"],
        generation: init.generation as Scope["generation"],
        deadlineMs: envelope.deadline,
        signal,
      };
      const call: Call = {
        scope,
        callId: payload.callMeta?.callId ?? envelope.requestId,
        logicalCallId: payload.callMeta?.logicalCallId ?? envelope.requestId,
        operationId: payload.callMeta?.operationId ?? envelope.requestId,
        attemptId: (payload.callMeta?.attemptId ?? envelope.requestId) as Call["attemptId"],
        permissionHandle: init.scopeRef as Call["permissionHandle"],
        fence: envelope.fence,
        deadlineMs: envelope.deadline,
        signal,
        ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
      };

      return impl[methodName]!(payload.args, call);
    },
  });

  const declaredRequires = new Set(manifest.requires.map((r) => r.port));
  const declaredProvides = new Set(manifest.provides.map((p) => `${p.port}:${p.id}`));

  const scope: Scope = {
    workspaceId: init.workspaceId as Scope["workspaceId"],
    instanceId: init.instanceId as Scope["instanceId"],
    generation: init.generation as Scope["generation"],
    deadlineMs: Date.now() + 60_000,
    signal: new AbortController().signal,
  };

  const ctx: PluginContext<Record<string, unknown>> = {
    config: Object.freeze({ ...init.config }),
    scope,
    use: <K extends keyof Ports>(port: K, binding: BindingId): Ports[K] => {
      if (!declaredRequires.has(port)) {
        throw createSdkError(ErrorCode.Denied, "errors.undeclared_port_dependency", { args: { port, binding } });
      }
      const methodNames = init.availableUseCapabilities[`${port}:${binding}`];
      if (!methodNames) {
        throw createSdkError(ErrorCode.DependencyMissing, "errors.binding_not_found", { args: { port, binding } });
      }
      const proxyObj: Record<string, unknown> = {};
      for (const methodName of methodNames) {
        proxyObj[methodName] = async (args: unknown, call: Call) => {
          return peer.invoke(
            {
              method: `use::${port}::${binding}::${methodName}`,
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
      return proxyObj as unknown as Ports[K];
    },
    provide: <K extends keyof Ports>(port: K, id: ContributionId, impl: Ports[K]): Dispose => {
      if (!declaredProvides.has(`${port}:${id}`)) {
        throw createSdkError(ErrorCode.Denied, "errors.undeclared_contribution", { args: { port, id } });
      }
      const key = `${port}:${id}`;
      provided.set(key, impl as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>);
      const release: Dispose = () => {
        provided.delete(key);
      };
      disposers.push(release);
      return release;
    },
    on: () => {
      throw createSdkError(ErrorCode.Denied, "errors.isolated_hooks_not_supported_inline");
    },
    effect: async (open) => {
      const release = await open();
      disposers.push(release);
    },
  };

  const mod = (await import(pathToFileURL(init.entryPath).href)) as { default?: Plugin<Record<string, unknown>> };
  const plugin = mod.default;
  if (!plugin || typeof plugin.activate !== "function") {
    throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_missing_default_export");
  }
  await plugin.activate(ctx);

  // Advertise negotiated methods per provided contribution in hello payload.
  const portVersions: Record<string, number> = {};
  for (const p of manifest.provides) {
    portVersions[`${p.port}:${p.id}`] = p.version;
  }
  const exportedMethods: Record<string, string[]> = {};
  for (const [key, impl] of provided.entries()) {
    exportedMethods[key] = Object.keys(impl).filter((k) => typeof impl[k] === "function");
  }

  const hello: HelloPayload & { readonly exportedMethods: Record<string, string[]> } = {
    wireVersions: [WIRE_PROTOCOL_VERSION],
    pluginLockDigest: init.lockDigest,
    portVersions,
    schemaDigest: "v1",
    maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
    maxInFlight: DEFAULT_MAX_IN_FLIGHT,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
    exportedMethods,
  };

  peer.sendEnvelope({
    kind: "hello",
    requestId: "handshake-init",
    deadline: Date.now() + 10_000,
    payload: hello,
  });
}

main().catch((error) => {
  process.stderr.write(`isolated-plugin-worker fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
