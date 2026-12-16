import { AggregationTemporality, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { metrics } from "@opentelemetry/api";
import { fromJsonString } from "@bufbuild/protobuf";
import { afterAll, expect, it } from "vitest";
import { publishOutboxNudge } from "../../src/alerts/nudge.js";
import { OutboxEventSchema } from "../../src/gen/keepalive/v1/events_pb.js";
import { createRedis, createSubscriber } from "../../src/lib/redis.js";
import { parseTraceparent } from "../../src/lib/trace.js";
import { CLOSED_PORT, silentLog } from "./helpers.js";
import { describeDb, env } from "./setup.js";

class TestReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected async onForceFlush() {}
  protected async onShutdown() {}
}

describeDb("publishOutboxNudge", () => {
  const redis = createRedis(env.redisUrl!);
  const sub = createSubscriber(env.redisUrl!);
  afterAll(() => {
    redis.disconnect();
    sub.disconnect();
  });

  it("publishes one OutboxEvent with a valid traceparent", async () => {
    const got: string[] = [];
    sub.on("message", (_ch: string, msg: string) => got.push(msg));
    await sub.subscribe("ka:events:outbox");
    await new Promise<void>((r) => (redis.status === "ready" ? r() : redis.once("ready", () => r())));
    await publishOutboxNudge(redis, silentLog);
    await expect.poll(() => got.length).toBe(1);
    const ev = fromJsonString(OutboxEventSchema, got[0]!, { ignoreUnknownFields: true });
    expect(parseTraceparent(ev.traceparent)).not.toBeNull();
  });

  it("only counts a failed publish", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    const down = createRedis(`redis://127.0.0.1:${CLOSED_PORT}`);
    down.on("error", () => {});
    await publishOutboxNudge(down, silentLog);
    down.disconnect();
    const { resourceMetrics } = await reader.collect();
    const pe = resourceMetrics.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "redis_publish_errors_total")!;
    expect(pe.dataPoints[0]).toMatchObject({ value: 1, attributes: { channel: "ka:events:outbox" } });
    metrics.disable();
    await provider.shutdown();
  });
});
