import { create, toJsonString } from "@bufbuild/protobuf";
import { OutboxEventSchema } from "../gen/keepalive/v1/events_pb.js";
import type { Logger } from "../lib/log.js";
import { apiMetrics } from "../lib/metrics.js";
import type { Redis } from "../lib/redis.js";
import { OUTBOX_EVENTS } from "../lib/rediskeys.js";
import { currentTraceparent, newTraceparent } from "../lib/trace.js";

/**
 * Tells the notifier new outbox rows are due (ka:events:outbox). Never throws: the notifier also
 * polls every second, so a lost nudge only delays a send.
 */
export async function publishOutboxNudge(redis: Redis, log: Logger): Promise<void> {
  try {
    const traceparent = currentTraceparent() ?? newTraceparent();
    await redis.publish(OUTBOX_EVENTS, toJsonString(OutboxEventSchema, create(OutboxEventSchema, { traceparent })));
  } catch (err) {
    apiMetrics.publishError(OUTBOX_EVENTS);
    log.warn("outbox nudge not published", { err: String(err) });
  }
}
