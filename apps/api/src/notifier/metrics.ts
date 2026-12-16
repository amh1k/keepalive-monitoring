// Notifier metrics (D65). Buckets match Go's telemetry.MsBuckets.
import type { Meter } from "@opentelemetry/api";

export const MS_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
const COUNT_TIMEOUT_MS = 2_000;

export type NotifierMetrics = {
  finished(channelType: string, outcome: "delivered" | "failed", sinceCreatedMs: number): void;
};

export function createNotifierMetrics(meter: Meter, counts: () => Promise<Record<string, number>>): NotifierMetrics {
  const delivery = meter.createHistogram("alert_delivery_ms", {
    description: "Time from outbox row creation to delivery or final failure",
    unit: "ms",
    advice: { explicitBucketBoundaries: MS_BUCKETS },
  });
  const pending = meter.createObservableGauge("outbox_pending", {
    description: "Outbox rows by status (PENDING, SENDING, FAILED)",
  });
  pending.addCallback(async (result) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const got = await Promise.race([
        counts(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("outbox count timed out")), COUNT_TIMEOUT_MS);
        }),
      ]);
      for (const [status, n] of Object.entries(got)) result.observe(n, { status });
    } catch {
      // No observation this round: a gap in the series rather than a wrong number.
    } finally {
      clearTimeout(timer);
    }
  });
  return {
    finished: (channelType, outcome, ms) =>
      delivery.record(Math.max(0, ms), { channel_type: channelType, outcome }),
  };
}
