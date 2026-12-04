import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendOtlpMetrics, type SendResult } from "../src/otlp-metrics-transport.js";
import { createOtlpPushController } from "../src/otlp-push-controller.js";

describe("OTLP metrics scheduling", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("waits for Retry-After, backs off transport errors and keeps permanent errors at normal cadence", async () => {
    const responses: SendResult[] = [
      { state: "http_error", status: 429, retryable: true, retryAfterMs: 3000 },
      { state: "transport_error" }, { state: "http_error", status: 401, retryable: false }, { state: "sent" },
    ];
    const send = vi.fn(async () => responses.shift() ?? { state: "sent" as const });
    const controller = createOtlpPushController({ send, random: () => 0 });
    controller.configure({ revision: "1", intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.status()).toMatchObject({ attempts: 1, failures: 1, nextAttemptAt: 13_000 });
    await vi.advanceTimersByTimeAsync(2999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(controller.status()).toMatchObject({ attempts: 2, failures: 2, nextAttemptAt: 17_000 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(controller.status()).toMatchObject({ attempts: 3, failures: 3, nextAttemptAt: 18_000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.status()).toMatchObject({ state: "sent", attempts: 4, lastSuccessAt: 18_000 });
    await controller.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("aborts the prior configuration before its successor can send", async () => {
    const seen: string[] = [];
    const controller = createOtlpPushController({ async send(settings, signal) {
      seen.push(settings.revision);
      if (settings.revision === "first") {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { state: "cancelled" };
      }
      return { state: "sent" };
    } });
    controller.configure({ revision: "first", intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.status().state).toBe("sending");
    controller.configure({ revision: "second", intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(["first", "second"]);
    expect(controller.status()).toMatchObject({ state: "sent", failures: 0 });
    await controller.stop();
  });

  it("handles partial rejection without a retry and keeps credentials off redirect destinations", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 302,
      headers: { location: "https://redirect.example.invalid/" } })).mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", request);
    const input = { endpoint: "https://collector.example.invalid/v1/metrics", headers: { Authorization: "Bearer test-only" },
      serializer: { serializeRequest: () => new Uint8Array([1]), deserializeResponse: () => ({ partialSuccess: { rejectedDataPoints: 2 } }) },
      metrics: {}, timeoutMs: 1000, signal: new AbortController().signal };
    expect(await sendOtlpMetrics(input)).toEqual({ state: "http_error", status: 302, retryable: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(await sendOtlpMetrics(input)).toEqual({ state: "partial", rejected: "2" });
  });
});
