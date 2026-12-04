import { createHash, randomUUID } from "node:crypto";
import { normalizeMetricsEndpoint, type ReviewMetricsConfig } from "@aicr/core";
import { ProtobufMetricsSerializer } from "@opentelemetry/otlp-transformer";
import { createOtlpPushController } from "./otlp-push-controller.js";
import { sendOtlpMetrics, type SendResult } from "./otlp-metrics-transport.js";
import { formatReviewMetricsPrometheus, metricPoint, type ReviewMetricSeries } from "./review-metric-series.js";
import { makeOtlpReviewMetrics } from "./review-otlp-metrics.js";

const defaultFamilies = ["tgrep", "routing"] as const;
type Family = typeof defaultFamilies[number];
type EffectiveConfig = ReviewMetricsConfig | undefined;

interface SnapshotInput {
  readonly now: number;
  readonly families: readonly Family[];
  readonly workspaces: readonly string[];
  readonly routingWindowHours: number;
}

interface PushSettings extends Omit<SnapshotInput, "now"> {
  readonly revision: string;
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  readonly intervalMs: number;
  readonly timeoutMs: number;
}

export function createReviewMetricsRuntime(options: {
  readonly namespace: string;
  readonly config: () => EffectiveConfig;
  readonly readCurrentConfig: () => Promise<EffectiveConfig>;
  readonly env: (name: string) => string | undefined;
  readonly processSeries: () => readonly ReviewMetricSeries[];
  readonly sharedSeries: (input: SnapshotInput) => Promise<readonly ReviewMetricSeries[]>;
  readonly claimSharedExport: (intervalMs: number) => Promise<boolean>;
}) {
  const processStartedAt = Date.now();
  const instanceId = randomUUID();
  let configStatus: "disabled" | "ready" | "missing_header" = "disabled";
  let activeConfig: PushSettings | undefined;
  let lastProbeAt = 0;
  let probeAbort = new AbortController();
  let revisionKey: string | undefined;
  let closed = false;
  let skippedShared = 0;
  let failedShared = 0;

  function resolveSettings(config: EffectiveConfig): PushSettings | undefined {
    const current = config?.otlp;
    if (!current?.enabled || !current.endpoint) {
      configStatus = "disabled";
      return undefined;
    }
    const endpoint = normalizeMetricsEndpoint(current.endpoint);
    if (!endpoint) throw new Error("Invalid configured metrics destination.");
    const headerEntries: [string, string][] = [];
    for (const [name, header] of Object.entries(current.headers ?? {})) {
      const value = header.env ? options.env(header.env) : header.value;
      if (!value || !/^[\x20-\x7e]+$/u.test(value)) {
        configStatus = "missing_header";
        return undefined;
      }
      headerEntries.push([name, value]);
    }
    configStatus = "ready";
    const routingWindowHours = config?.routing_window_hours ?? 24;
    const revision = createHash("sha256").update(JSON.stringify([current, routingWindowHours, headerEntries])).digest("hex");
    return { revision, endpoint, headers: Object.fromEntries(headerEntries), families: current.families ?? defaultFamilies,
      workspaces: current.workspace_allowlist ?? [], routingWindowHours,
      intervalMs: (current.interval_seconds ?? 60) * 1000, timeoutMs: (current.timeout_seconds ?? 10) * 1000 };
  }

  function push(settings: PushSettings, series: readonly ReviewMetricSeries[], signal: AbortSignal): Promise<SendResult> {
    return sendOtlpMetrics({ endpoint: settings.endpoint, headers: settings.headers, timeoutMs: settings.timeoutMs,
      serializer: ProtobufMetricsSerializer, signal,
      metrics: makeOtlpReviewMetrics({ namespace: options.namespace, series, processStartedAt, collectedAt: Date.now() }) });
  }

  const controller = createOtlpPushController<PushSettings>({
    async send(settings, signal) {
      const matches = async () => {
        if (signal.aborted) return false;
        const changed = resolveSettings(await options.readCurrentConfig())?.revision !== settings.revision;
        if (changed) synchronize();
        return !changed && !signal.aborted;
      };
      if (!await matches()) return { state: "cancelled" };
      const series = settings.families.includes("tgrep") ? withInstance(options.processSeries(), instanceId) : [];
      try {
        if (await options.claimSharedExport(settings.intervalMs)) {
          series.push(...await options.sharedSeries({ ...settings, now: Date.now() }));
        } else skippedShared++;
      } catch { failedShared++; }
      if (!await matches()) return { state: "cancelled" };
      if (!series.some(metric => metric.points.length)) return { state: "empty" };
      return push(settings, series, signal);
    },
  });

  function synchronize(): void {
    if (closed) return;
    activeConfig = resolveSettings(options.config());
    if (revisionKey !== activeConfig?.revision) {
      revisionKey = activeConfig?.revision;
      probeAbort.abort();
      probeAbort = new AbortController();
    }
    controller.configure(activeConfig);
  }

  let scrape: { readonly key: string; readonly until: number; readonly text: Promise<string> } | undefined;
  return {
    synchronize,
    async prometheus(authorizedWorkspace: boolean): Promise<string | undefined> {
      const config = options.config();
      const pull = config?.prometheus;
      if (!pull?.enabled || closed) return undefined;
      const now = Date.now();
      const families = pull.families ?? defaultFamilies;
      const workspaces = authorizedWorkspace && pull.workspace_labels ? pull.workspace_allowlist ?? [] : [];
      const routingWindowHours = config?.routing_window_hours ?? 24;
      const settings = { now, families, workspaces, routingWindowHours };
      const key = JSON.stringify([families, workspaces, routingWindowHours]);
      if (scrape?.key === key && scrape.until > now) return scrape.text;
      const text = options.sharedSeries(settings).then(formatReviewMetricsPrometheus).catch(() => "");
      scrape = { key, until: now + 5000, text };
      return text;
    },
    status() {
      synchronize();
      return { ...controller.status(), config: configStatus, skippedShared, failedShared };
    },
    async probe(): Promise<SendResult | { state: "disabled" | "rate_limited" }> {
      if (closed || Date.now() - lastProbeAt < 10_000) return { state: closed ? "disabled" : "rate_limited" };
      lastProbeAt = Date.now();
      const settings = resolveSettings(await options.readCurrentConfig());
      synchronize();
      if (!settings || activeConfig?.revision !== settings.revision) return { state: "disabled" };
      return push(settings, [{ type: "gauge", name: "aicr_review_metrics_connection_test", unit: "1", points: [metricPoint(1)] }], probeAbort.signal);
    },
    async stop(): Promise<void> {
      closed = true;
      probeAbort.abort();
      await controller.stop();
    },
  };
}

function withInstance(series: readonly ReviewMetricSeries[], id: string): ReviewMetricSeries[] {
  // Shared gauges retain a stable namespace time series across leadership changes.
  return series.map(metric => metric.type === "histogram" ? { ...metric, points: metric.points.map(point =>
    ({ ...point, labels: { ...point.labels, instance_id: id } })) } : { ...metric, points: metric.points.map(point =>
    ({ ...point, labels: { ...point.labels, instance_id: id } })) });
}
