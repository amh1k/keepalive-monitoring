import { create, toJsonString } from "@bufbuild/protobuf";
import type { Deps } from "../app.js";
import { MonitorEventSchema, type MonitorEvent_Op } from "../gen/keepalive/v1/events_pb.js";

export const MONITOR_EVENTS_CHANNEL = "ka:events:monitor";

/**
 * Publishes a config change on ka:events:monitor as protobuf JSON (Go decodes it with kapb.UnmarshalJSON).
 * Never throws: a lost event is repaired by the scheduler's 5-minute re-sync (Review Focus 4).
 */
export async function publishMonitorEvent(deps: Deps, monitorId: string, op: MonitorEvent_Op): Promise<void> {
  try {
    const msg = create(MonitorEventSchema, { monitorId, op });
    await deps.redis.publish(MONITOR_EVENTS_CHANNEL, toJsonString(MonitorEventSchema, msg));
  } catch (err) {
    deps.log.warn("monitor event not published", { monitorId, op, err: String(err) });
  }
}
