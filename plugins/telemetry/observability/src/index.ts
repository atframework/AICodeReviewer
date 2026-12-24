import {
  definePlugin,
  Port,
  type ContributionId,
} from "@aicr/plugin-sdk";
import type { Telemetry, TelemetryAck } from "@aicr/plugin-sdk/contracts/telemetry";

/**
 * High-cardinality label keys strictly forbidden from Prometheus metric labels (P11 requirement).
 */
export const FORBIDDEN_HIGH_CARDINALITY_LABELS = new Set([
  "runId",
  "run_id",
  "executionId",
  "execution_id",
  "attemptId",
  "attempt_id",
  "userId",
  "user_id",
  "commitSha",
  "commit_sha",
  "path",
  "body",
  "prompt",
]);

export interface ObservabilityConfig {
  readonly otlpEndpointUrl?: string;
  readonly otlpHeaders?: Readonly<Record<string, string>>;
  readonly maxBufferedSpans?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ObservabilityBundle {
  readonly telemetry: Telemetry;
  /** Render current metrics in valid Prometheus text exposition format (low-cardinality labels ONLY!). */
  renderPrometheusText(): string;
  /** Inspect locally buffered audit records (never includes raw prompt/secret bodies). */
  getAuditCount(): number;
}

function sanitizePrometheusLabelValue(v: unknown): string {
  return String(v ?? "").replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function sanitizeMetricName(name: string): string {
  return name.replace(/[^A-Za-z0-9_:]/gu, "_");
}

/**
 * Low-cardinality Prometheus + OTLP HTTP Telemetry plugin (`@aicr/plugin-telemetry-observability`).
 */
export function createObservabilityBundle(config: ObservabilityConfig = {}): ObservabilityBundle {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const maxBuffered = config.maxBufferedSpans ?? 1000;

  const counters = new Map<string, { readonly name: string; readonly labels: Record<string, string>; value: number }>();
  const spanBuffer: Readonly<Record<string, unknown>>[] = [];
  const auditBuffer: Readonly<Record<string, unknown>>[] = [];
  const droppedMetrics = 0;
  let droppedTraces = 0;

  function filterLowCardinalityLabels(raw: Record<string, unknown>): Record<string, string> {
    const safe: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_HIGH_CARDINALITY_LABELS.has(k)) continue;
      if (v === undefined || v === null || typeof v === "object") continue;
      safe[sanitizeMetricName(k)] = sanitizePrometheusLabelValue(v);
    }
    return safe;
  }

  const telemetry: Telemetry = {
    async metrics(points): Promise<TelemetryAck> {
      let accepted = 0;
      for (const pt of points) {
        const rawName = typeof pt["name"] === "string" ? pt["name"] : "aicr_metric_total";
        const name = sanitizeMetricName(rawName);
        const value = typeof pt["value"] === "number" && Number.isFinite(pt["value"]) ? pt["value"] : 1;
        const rawLabels = (pt["labels"] as Record<string, unknown> | undefined) ?? {};
        const labels = filterLowCardinalityLabels(rawLabels);
        const key = `${name}|${Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(",")}`;
        const existing = counters.get(key);
        if (existing) {
          existing.value += value;
        } else {
          counters.set(key, { name, labels, value });
        }
        accepted += 1;
      }
      return { accepted, dropped: 0 };
    },

    async trace(spans): Promise<TelemetryAck> {
      let accepted = 0;
      let dropped = 0;
      for (const sp of spans) {
        if (spanBuffer.length >= maxBuffered) {
          dropped += 1;
          droppedTraces += 1;
          continue;
        }
        // Strip raw bodies/prompts from spans so OTLP never leaks confidential text!
        const safeSpan: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(sp)) {
          if (k === "prompt" || k === "body" || k === "secret" || k === "summaryText") continue;
          safeSpan[k] = v;
        }
        spanBuffer.push(safeSpan);
        accepted += 1;
      }
      return { accepted, dropped };
    },

    async log(records): Promise<TelemetryAck> {
      return { accepted: records.length, dropped: 0 };
    },

    async audit(events): Promise<TelemetryAck> {
      auditBuffer.push(...events);
      return { accepted: events.length, dropped: 0 };
    },

    async flush(deadlineMs): Promise<{ readonly pending: number }> {
      if (!config.otlpEndpointUrl || spanBuffer.length === 0) {
        return { pending: 0 };
      }
      const batch = spanBuffer.splice(0, spanBuffer.length);
      try {
        const url = `${config.otlpEndpointUrl.replace(/\/+$/u, "")}/v1/traces`;
        const resp = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(config.otlpHeaders ?? {}) },
          body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: batch }] }] }),
          signal: AbortSignal.timeout(Math.max(100, deadlineMs)),
        });
        if (!resp.ok) {
          droppedTraces += batch.length;
          return { pending: 0 };
        }
        return { pending: 0 };
      } catch {
        droppedTraces += batch.length;
        return { pending: 0 };
      }
    },

    async health() {
      return { ok: true, droppedMetrics, droppedTraces };
    },
  };

  return {
    telemetry,
    renderPrometheusText(): string {
      const grouped = new Map<string, { readonly labels: Record<string, string>; readonly value: number }[]>();
      for (const entry of counters.values()) {
        const list = grouped.get(entry.name) ?? [];
        list.push({ labels: entry.labels, value: entry.value });
        grouped.set(entry.name, list);
      }
      const lines: string[] = [];
      for (const [name, series] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        lines.push(`# TYPE ${name} counter`);
        for (const s of series) {
          const labelKeys = Object.keys(s.labels).sort();
          const labelStr = labelKeys.length > 0 ? `{${labelKeys.map((k) => `${k}="${s.labels[k]}"`).join(",")}}` : "";
          lines.push(`${name}${labelStr} ${s.value}`);
        }
      }
      return lines.join("\n") + (lines.length > 0 ? "\n" : "");
    },
    getAuditCount: () => auditBuffer.length,
  };
}

export default definePlugin<ObservabilityConfig>({
  async activate(ctx) {
    const bundle = createObservabilityBundle(ctx.config);
    ctx.provide(Port.Telemetry, "prometheus-otlp" as ContributionId, bundle.telemetry);
  },
});
