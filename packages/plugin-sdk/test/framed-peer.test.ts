import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import { ErrorCode } from "../src/errors/index.js";
import { FramedRpcPeer, type RpcInvokePayload } from "../src/transport/index.js";

it("rejects cancelled and expired calls before write and releases the slot after a failed send", async () => {
  const callerToWorker = new PassThrough();
  const workerToCaller = new PassThrough();
  const scope = { instanceId: "worker", generation: "one", scopeRef: "known-scope", fence: 1, maxInFlight: 1, maxFrameBytes: 1024 };
  const onInvoke = vi.fn(({ args }: RpcInvokePayload) => Promise.resolve(args));
  const caller = new FramedRpcPeer({ ...scope, input: workerToCaller, output: callerToWorker, onInvoke: async () => undefined });
  const worker = new FramedRpcPeer({ ...scope, input: callerToWorker, output: workerToCaller, onInvoke });
  try {
    const request = { method: "execute", args: "accepted" };
    const deadlineMs = Date.now() + 5_000;
    const abort = new AbortController();
    abort.abort();
    await expect(caller.invoke(request, { deadlineMs, signal: abort.signal })).rejects.toMatchObject({ code: ErrorCode.Cancelled });
    await expect(caller.invoke(request, { deadlineMs: Date.now() - 1 })).rejects.toMatchObject({ code: ErrorCode.Timeout });
    await expect(caller.invoke({ ...request, args: "a".repeat(2_048) }, { deadlineMs })).rejects.toMatchObject({ code: ErrorCode.FrameTooLarge });
    expect(onInvoke).not.toHaveBeenCalled();
    await expect(caller.invoke(request, { deadlineMs })).resolves.toBe("accepted");
    expect(onInvoke).toHaveBeenCalledOnce();
  } finally {
    caller.close();
    worker.close();
  }
});

it("aborts a dispatched request after the transport closes", async () => {
  const callerToWorker = new PassThrough();
  const workerToCaller = new PassThrough();
  const scope = { instanceId: "worker", generation: "one", scopeRef: "known-scope", fence: 1 };
  const entered = Promise.withResolvers<AbortSignal>();
  const caller = new FramedRpcPeer({ ...scope, input: workerToCaller, output: callerToWorker, onInvoke: async () => undefined });
  const worker = new FramedRpcPeer({ ...scope, input: callerToWorker, output: workerToCaller, async onInvoke(_input, _envelope, signal) {
    entered.resolve(signal);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  } });
  try {
    const result = caller.invoke({ method: "execute", args: null }, { deadlineMs: Date.now() + 5_000 });
    const rejected = expect(result).rejects.toMatchObject({ code: ErrorCode.TransportError });
    const signal = await entered.promise;
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    callerToWorker.destroy();
    workerToCaller.destroy();
    await Promise.all([rejected, aborted]);
    expect(signal.aborted).toBe(true);
  } finally {
    caller.close();
    worker.close();
  }
});
