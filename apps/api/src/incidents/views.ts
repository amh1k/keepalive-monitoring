import type { PublicStatus } from "../alerts/status.js";

export type IncidentView = {
  id: string; monitorId: string; monitorName: string; status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  firstFailureAt: string; openedAt: string; acknowledgedAt: string | null; resolvedAt: string | null;
  errorClass: string | null; failingRegions: string[]; summary: string | null;
  timeToDetectMs: number; durationMs: number | null; // opened − first failure; resolved − opened
};
export type TimelineEvent = { id: string; at: string; kind: string; actor: "system" | "user" | "link"; data: Record<string, unknown> };
export type IncidentAlert = PublicStatus & {
  id: string; channelId: string; channelName: string; channelType: string; event: "DOWN" | "RECOVERED"; attempts: number;
};
/** The deploy named in the summary; null when there was none or it has been deleted since. */
export type SuspectedDeploy = { id: string; service: string; version: string; deployedAt: string };
export type IncidentDetail = IncidentView & {
  timeline: TimelineEvent[]; alerts: IncidentAlert[]; suspectedDeploy: SuspectedDeploy | null;
};

export type IncidentRow = {
  id: string; monitor_id: string; monitor_name: string; status: IncidentView["status"];
  first_failure_at: Date; opened_at: Date; acknowledged_at: Date | null; resolved_at: Date | null;
  error_class: string | null; failing_regions: string[]; summary: string | null;
};

export function incidentView(r: IncidentRow): IncidentView {
  return {
    id: r.id, monitorId: r.monitor_id, monitorName: r.monitor_name, status: r.status,
    firstFailureAt: r.first_failure_at.toISOString(), openedAt: r.opened_at.toISOString(),
    acknowledgedAt: r.acknowledged_at?.toISOString() ?? null, resolvedAt: r.resolved_at?.toISOString() ?? null,
    errorClass: r.error_class, failingRegions: r.failing_regions, summary: r.summary,
    timeToDetectMs: r.opened_at.getTime() - r.first_failure_at.getTime(),
    durationMs: r.resolved_at ? r.resolved_at.getTime() - r.opened_at.getTime() : null,
  };
}
