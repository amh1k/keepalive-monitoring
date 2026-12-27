import type { PublicStatus } from "../alerts/status.js";

export type DemoRegionCell = { ok: boolean; errorClass: string | null; totalMs: number | null };
export type DemoState = {
  sessionId: string; expiresAt: string;
  mode: string; modeSince: string;
  monitors: { chaos: string; sleepy: string; public: string };
  /** The chaos monitor, newest first, at most 8, from modeSince − 60 s. */
  rounds: { scheduledAt: string; verdict: "UP" | "DEGRADED" | "DOWN" | "UNKNOWN" | null; regions: Record<string, DemoRegionCell> }[];
  /** The chaos monitor's newest incident that is unresolved or resolved after modeSince. */
  incident: { id: string; status: string; openedAt: string; resolvedAt: string | null; summary: string | null } | null;
  /** Demo-feed rows, newest first, at most 20. */
  feed: (Omit<PublicStatus, "lastError"> & { id: string; event: "DOWN" | "RECOVERED"; createdAt: string; summary: string })[];
  limits: { nextClickAt: string | null; clicksLeftThisHour: number };
  /** GET fastLaneKey(now) < fastLaneMonthlyCap. */
  fastLane: boolean;
};
