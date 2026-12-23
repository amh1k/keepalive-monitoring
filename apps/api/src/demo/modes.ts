// Break-it panel modes and limits (D58, D59).
export const PANEL_MODES = [
  "healthy", "down_all", "down_region:fra", "down_region:iad", "down_region:sin", "slow:1500", "flaky:30", "tls_expired",
] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

/** Must match the scheduler's cap (pkg/pipeline MaxFollowUps). */
export const MAX_FOLLOW_UPS = 6;

/** Rounds after the immediate one, every 10 s: four rounds settle every scenario with thresholds of 2. */
export function followUpsFor(mode: PanelMode): number {
  const kind = mode.split(":")[0];
  const n = kind === "slow" ? 2 : kind === "flaky" ? 6 : 3;
  return Math.min(n, MAX_FOLLOW_UPS);
}

export const CLICK_GAP_MS = 5_000, CLICKS_PER_HOUR = 30, CHAOS_TTL_S = 172_800, SESSION_TTL_H = 24;

/** The service the demo target belongs to. A demo deploy always comes with the slow mode. */
export const DEMO_SERVICE = "demo-shop";
export const DEPLOY_MODE: PanelMode = "slow:1500";
