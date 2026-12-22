import { metrics, type Meter } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";

export type ApiMetrics = { sseOpened(): void; sseClosed(): void; publishError(channel: string): void };

export function createApiMetrics(meter: Meter): ApiMetrics {
  const sse = meter.createUpDownCounter("sse_connections", { description: "Open live (SSE) streams" });
  const pubErr = meter.createCounter("redis_publish_errors_total", { description: "Failed Redis PUBLISH calls" });
  return {
    sseOpened: () => sse.add(1),
    sseClosed: () => sse.add(-1),
    publishError: (channel) => pubErr.add(1, { channel }),
  };
}

// The global meter provider is not a proxy: rebind when setupMetrics installs a real one.
let bound: { meter: Meter; m: ApiMetrics } | undefined;
function current(): ApiMetrics {
  const meter = metrics.getMeter("api");
  if (bound?.meter !== meter) bound = { meter, m: createApiMetrics(meter) };
  return bound.m;
}

/** Bound to the global meter: a no-op until setupMetrics. */
export const apiMetrics: ApiMetrics = {
  sseOpened: () => current().sseOpened(),
  sseClosed: () => current().sseClosed(),
  publishError: (channel) => current().publishError(channel),
};

/** OTEL_METRIC_EXPORT_INTERVAL (ms) when a positive integer, else 60 s (D40). */
export function exportIntervalMillis(env: NodeJS.ProcessEnv): number {
  const ms = Number(env.OTEL_METRIC_EXPORT_INTERVAL);
  return Number.isInteger(ms) && ms > 0 ? ms : 60_000;
}

/** Exports metrics over OTLP/HTTP every 60 s (see exportIntervalMillis); a no-op without OTEL_EXPORTER_OTLP_ENDPOINT. */
export function setupMetrics(env: NodeJS.ProcessEnv, serviceName = "api"): { shutdown(): Promise<void> } {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return { shutdown: async () => {} };
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    readers: [
      new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: exportIntervalMillis(env) }),
    ],
  });
  metrics.setGlobalMeterProvider(provider);
  return { shutdown: () => provider.shutdown() };
}
