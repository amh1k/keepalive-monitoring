import { AggregationTemporality, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { createApiMetrics, setupMetrics } from "../../../src/lib/metrics.js";

class TestReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected async onForceFlush() {}
  protected async onShutdown() {}
}

describe("api metrics", () => {
  it("metrics count SSE connections and publish errors", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const m = createApiMetrics(provider.getMeter("api"));
    m.sseOpened();
    m.sseOpened();
    m.sseClosed();
    m.publishError("ka:events:monitor");
    const { resourceMetrics } = await reader.collect();
    const all = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
    const find = (name: string) => all.find((x) => x.descriptor.name === name)!;
    expect(find("sse_connections").dataPoints[0]!.value).toBe(1);
    const pe = find("redis_publish_errors_total").dataPoints[0]!;
    expect(pe.value).toBe(1);
    expect(pe.attributes).toEqual({ channel: "ka:events:monitor" });
    await provider.shutdown();
  });

  it("setupMetrics is a no-op without an endpoint", async () => {
    await setupMetrics({}).shutdown();
  });
});
