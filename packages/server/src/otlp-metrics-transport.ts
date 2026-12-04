import { isMetricsHeaderName, normalizeMetricsEndpoint } from "@aicr/core";

interface MetricsSerializer<T> {
  serializeRequest(metrics: T): Uint8Array | undefined;
  deserializeResponse(body: Uint8Array): { partialSuccess?: { rejectedDataPoints?: string | number | bigint; errorMessage?: string } };
}

const retryableStatus = new Set([429, 502, 503, 504]);
const maxResponseBytes = 4 * 1024 * 1024;
const maxRequestBytes = 4 * 1024 * 1024;

export type SendResult =
  | { readonly state: "sent" }
  | { readonly state: "partial"; readonly rejected: string }
  | { readonly state: "http_error"; readonly status: number; readonly retryable: boolean; readonly retryAfterMs?: number }
  | { readonly state: "invalid_response" | "oversized" | "cancelled" | "transport_error" | "empty" };

function readRetryAfter(raw: string | null, now: number): number | undefined {
  if (!raw) return undefined;
  const delay = /^\d+$/u.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isSafeInteger(delay) ? Math.max(0, delay) : undefined;
}

async function readBounded(response: Response): Promise<Uint8Array | undefined> {
  if (Number(response.headers.get("content-length")) > maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.length;
      if (bytes > maxResponseBytes) return undefined;
      chunks.push(item.value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function sendOtlpMetrics<T>(input: {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly serializer: MetricsSerializer<T>;
  readonly metrics: T;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<SendResult> {
  const destination = normalizeMetricsEndpoint(input.endpoint);
  if (!destination) throw new TypeError("Invalid OTLP Metrics destination.");
  const headers = new Headers();
  for (const [name, value] of Object.entries(input.headers)) {
    if (!isMetricsHeaderName(name)) throw new TypeError("A managed OTLP header cannot be replaced.");
    headers.set(name, value);
  }
  headers.set("content-type", "application/x-protobuf");
  headers.set("accept", "application/x-protobuf");
  if (input.signal.aborted) return { state: "cancelled" };
  const payload = input.serializer.serializeRequest(input.metrics);
  if (!payload || payload.byteLength > maxRequestBytes) return { state: "oversized" };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]);
  try {
    const response = await fetch(destination, { method: "POST", headers, body: Buffer.from(payload), signal, redirect: "manual" });
    if (!response.ok) {
      const retryable = retryableStatus.has(response.status);
      const delay = retryable ? readRetryAfter(response.headers.get("retry-after"), Date.now()) : undefined;
      await response.body?.cancel().catch(() => {});
      return { state: "http_error", status: response.status, retryable, ...(delay === undefined ? {} : { retryAfterMs: delay }) };
    }
    const responseBody = await readBounded(response);
    if (!responseBody) return { state: "oversized" };
    try {
      const { partialSuccess } = input.serializer.deserializeResponse(responseBody);
      const rejected = BigInt(partialSuccess?.rejectedDataPoints ?? 0);
      return rejected > 0n || partialSuccess?.errorMessage ? { state: "partial", rejected: String(rejected) } : { state: "sent" };
    } catch { return { state: "invalid_response" }; }
  } catch { return { state: input.signal.aborted ? "cancelled" : "transport_error" }; }
}
