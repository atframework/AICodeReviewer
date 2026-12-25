import { SpanStatusCode } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import { Counter, Histogram, Registry } from "prom-client";

import { createSdkError, definePlugin, ErrorCode, Port, type ContributionId } from "@aicr/plugin-sdk";
import { ReviewMetric, ReviewSpan, type Telemetry } from "@aicr/plugin-sdk/contracts/telemetry";

const STATUSES = new Set(["accepted", "completed", "cancelled", "failed", "degraded", "indexed"]);
const SPAN_NAMES: ReadonlySet<string> = new Set(Object.values(ReviewSpan));
const METRIC_LABELS = ["status"] as const;
const KNOWLEDGE_QUERY_LABELS = ["status", "backend", "purpose"] as const;
const KNOWLEDGE_QUERY_METRICS: ReadonlySet<string> = new Set([ReviewMetric.KnowledgeBackendQueries, ReviewMetric.KnowledgeBackendDuration]);
const KNOWLEDGE_BACKENDS: ReadonlySet<string> = new Set(["llm-wiki", "codegraph"]);
const KNOWLEDGE_PURPOSES: ReadonlySet<string> = new Set(["formal", "comparison", "temporary"]);
type MetricLabel = typeof KNOWLEDGE_QUERY_LABELS[number];
const EXPORT_TIMEOUT_MS = 5_000;

export interface ObservabilityConfig {
  readonly otlpEndpointUrl?: string;
  readonly otlpHeaders?: Readonly<Record<string, string>>;
  readonly maxBufferedSpans?: number;
}

export interface ObservabilityBundle {
  readonly telemetry: Telemetry;
  renderPrometheusText(): Promise<string>;
  getAuditCount(): number;
  shutdown(): Promise<void>;
}

function tracesEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  const loopback = ["127.0.0.1", "::1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username || url.password || url.search || url.hash) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.otlp_endpoint_invalid");
  }
  if (url.pathname === "/") url.pathname = "/v1/traces";
  return url.toString();
}

export function createObservabilityBundle(config: ObservabilityConfig = {}): ObservabilityBundle {
  const registry = new Registry();
  const maxBuffered = config.maxBufferedSpans ?? 1_000;
  const counters = new Map<string, Counter<MetricLabel>>();
  for (const [name, help] of [
    [ReviewMetric.Reviews, "Reviews processed by this worker"],
    [ReviewMetric.Completed, "Completed reviews"],
    [ReviewMetric.KnowledgeQueries, "Knowledge queries"],
    [ReviewMetric.KnowledgeBackendQueries, "Queries sent to a knowledge backend"],
    [ReviewMetric.KnowledgeIndexBytes, "Bytes written in published knowledge indexes"],
  ] as const) {
    const labelNames = KNOWLEDGE_QUERY_METRICS.has(name) ? KNOWLEDGE_QUERY_LABELS : METRIC_LABELS;
    counters.set(name, new Counter({ name, help, labelNames, registers: [registry] }));
  }
  const histograms = new Map<string, Histogram<MetricLabel>>();
  for (const [name, help] of [
    [ReviewMetric.Duration, "Seconds from review acceptance to completion"],
    [ReviewMetric.KnowledgeRetrievalDuration, "Seconds spent in knowledge retrieval"],
    [ReviewMetric.KnowledgeBackendDuration, "Seconds spent querying a knowledge backend"],
    [ReviewMetric.KnowledgeIndexDuration, "Seconds spent building a knowledge index"],
  ] as const) {
    histograms.set(name, new Histogram({
      name, help, labelNames: KNOWLEDGE_QUERY_METRICS.has(name) ? KNOWLEDGE_QUERY_LABELS : METRIC_LABELS,
      registers: [registry], buckets: [0.01, 0.05, 0.1, 0.25, 1, 5, 15, 60, 300, 1800],
    }));
  }

  let pending = 0;
  let auditCount = 0;
  let droppedTraces = 0;
  let droppedMetrics = 0;
  let lastExportOk = true;
  const exporter = config.otlpEndpointUrl ? new OTLPTraceExporter({
    url: tracesEndpoint(config.otlpEndpointUrl),
    ...(config.otlpHeaders ? { headers: { ...config.otlpHeaders } } : {}),
    timeoutMillis: EXPORT_TIMEOUT_MS,
  }) : undefined;
  const processor = exporter && new BatchSpanProcessor({
    maxQueueSize: maxBuffered,
    maxExportBatchSize: Math.min(128, maxBuffered),
    exportTimeoutMillis: EXPORT_TIMEOUT_MS + 500,
    exporter: {
      export(spans, callback) {
        exporter.export(spans, (result) => {
          pending = Math.max(0, pending - spans.length);
          lastExportOk = result.code === 0; // ExportResultCode.SUCCESS
          if (!lastExportOk) droppedTraces += spans.length;
          callback(result);
        });
      },
      shutdown: () => exporter.shutdown(),
    } satisfies SpanExporter,
  });
  const provider = processor ? new TracerProvider({ spanProcessors: [processor] }) : undefined;
  const tracer = provider?.getTracer("aicr");

  const telemetry: Telemetry = {
    async metrics(points) {
      let accepted = 0;
      for (const point of points) {
        const name = point["name"];
        const value = point["value"];
        const raw = point["labels"] as Partial<Record<MetricLabel, unknown>> | undefined;
        const rawStatus = raw?.status;
        const status = typeof rawStatus === "string" && STATUSES.has(rawStatus) ? rawStatus : "other";
        if (typeof name !== "string" || typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
        const counter = counters.get(name);
        const histogram = histograms.get(name);
        const labels = KNOWLEDGE_QUERY_METRICS.has(name) ? {
          status,
          backend: typeof raw?.backend === "string" && KNOWLEDGE_BACKENDS.has(raw.backend) ? raw.backend : "other",
          purpose: typeof raw?.purpose === "string" && KNOWLEDGE_PURPOSES.has(raw.purpose) ? raw.purpose : "other",
        } : { status };
        if (counter) counter.inc(labels, value);
        else if (histogram) histogram.observe(labels, value);
        else continue;
        accepted++;
      }
      const dropped = points.length - accepted;
      droppedMetrics += dropped;
      return { accepted, dropped };
    },

    async trace(spans) {
      if (!tracer) return { accepted: 0, dropped: 0 };
      let accepted = 0;
      for (const span of spans) {
        const name = span["name"];
        if (pending >= maxBuffered || typeof name !== "string" || !SPAN_NAMES.has(name)) continue;
        const start = span["startedAt"];
        const end = span["endedAt"];
        const timed = typeof start === "number" && Number.isFinite(start) && typeof end === "number" && Number.isFinite(end) && end >= start;
        const trace = tracer.startSpan(name, timed ? { startTime: start } : {});
        const status = span["status"];
        if (typeof status === "string" && STATUSES.has(status)) trace.setAttribute("aicr.status", status);
        if (status === "failed") trace.setStatus({ code: SpanStatusCode.ERROR });
        pending++;
        trace.end(timed ? end : undefined);
        accepted++;
      }
      const dropped = spans.length - accepted;
      droppedTraces += dropped;
      return { accepted, dropped };
    },

    async log(records) {
      return { accepted: records.length, dropped: 0 };
    },

    async audit(events) {
      auditCount += events.length;
      return { accepted: events.length, dropped: 0 };
    },

    async flush(deadlineMs) {
      if (provider && pending > 0 && deadlineMs > Date.now()) {
        try {
          await provider.forceFlush({ timeoutMillis: Math.min(EXPORT_TIMEOUT_MS, deadlineMs - Date.now()) });
        } catch {
          lastExportOk = false;
        }
      }
      return { pending };
    },

    async health() {
      return { ok: lastExportOk, droppedMetrics, droppedTraces };
    },
  };

  return {
    telemetry,
    renderPrometheusText: () => registry.metrics(),
    getAuditCount: () => auditCount,
    async shutdown() { await provider?.shutdown(); },
  };
}

export default definePlugin<ObservabilityConfig>({
  async activate(ctx) {
    const bundle = createObservabilityBundle(ctx.config);
    await ctx.effect(() => () => bundle.shutdown());
    ctx.provide(Port.Telemetry, "prometheus-otlp" as ContributionId, bundle.telemetry);
  },
});
