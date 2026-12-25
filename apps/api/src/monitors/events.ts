import { create, toJsonString } from "@bufbuild/protobuf";
import type { Deps } from "../app.js";
import { HeartbeatEventSchema, MonitorEventSchema, type MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";
import { apiMetrics } from "../lib/metrics.js";
import { HEARTBEAT_EVENTS } from "../lib/rediskeys.js";
import { currentTraceparent, newTraceparent, parseTraceparent } from "../lib/trace.js";

export const MONITOR_EVENTS_CHANNEL = "ka:events:monitor";

/**
 * Publishes a config change on ka:events:monitor as protobuf JSON (Go decodes it with kapb.UnmarshalJSON).
 * The event carries a new span in the current request's trace.
 * Never throws: a lost event is repaired by the scheduler's 5-minute re-sync (Review Focus 4).
 */
export async function publishMonitorEvent(
  deps: Deps, monitorId: string, op: MonitorEvent_Op, opts: { followUps?: number } = {},
): Promise<void> {
  try {
    const traceparent = newTraceparent(parseTraceparent(currentTraceparent())?.traceId);
    const msg = create(MonitorEventSchema, { monitorId, op, traceparent, followUps: opts.followUps ?? 0 });
    await deps.redis.publish(MONITOR_EVENTS_CHANNEL, toJsonString(MonitorEventSchema, msg));
  } catch (err) {
    apiMetrics.publishError(MONITOR_EVENTS_CHANNEL);
    deps.log.warn("monitor event not published", { monitorId, op, err: String(err) });
  }
}

/**
 * Tells the scheduler that a cron job ping was recorded (ka:events:heartbeat). Never throws: the scheduler also
 * polls every 2 seconds, so a lost nudge only delays the ping.
 */
export async function publishHeartbeatNudge(deps: Deps, monitorId: string): Promise<void> {
  try {
    const traceparent = newTraceparent(parseTraceparent(currentTraceparent())?.traceId);
    const msg = create(HeartbeatEventSchema, { monitorId, traceparent });
    await deps.redis.publish(HEARTBEAT_EVENTS, toJsonString(HeartbeatEventSchema, msg));
  } catch (err) {
    apiMetrics.publishError(HEARTBEAT_EVENTS);
    deps.log.warn("heartbeat nudge not published", { monitorId, err: String(err) });
  }
}
