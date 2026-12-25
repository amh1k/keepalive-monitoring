// Break-it panel modes and limits (D58, D59).
export const PANEL_MODES = [
  "healthy", "down_all", "down_region:fra", "down_region:iad", "down_region:sin", "slow:1500", "flaky:30", "tls_expired",
] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

/** Must match the scheduler's cap (pkg/pipeline MaxFollowUps). */
export const MAX_FOLLOW_UPS = 6;

/**
 * Rounds after the immediate one, every 10 s: four rounds settle every scenario with thresholds of 2. A slowdown
 * takes five slow checks to find (D99), so the slow mode gets seven.
 */
export function followUpsFor(mode: PanelMode): number {
  const kind = mode.split(":")[0];
  const n = kind === "slow" || kind === "flaky" ? 6 : 3;
  return Math.min(n, MAX_FOLLOW_UPS);
}

/** Normal checks the evaluator needs from a demo monitor before it judges one (warmDemo in the evaluator's models.go). */
export const NORMAL_CHECKS = 5;
/** What the slow mode adds: an answer that took this long is a slow one. */
export const SLOW_MS = 1500;

/**
 * How many normal checks ran before the first slow one, at most NORMAL_CHECKS, and whether a slow one ran.
 * `checks` are the counted ones, oldest first. Two cities must agree on a slowdown, so the city with the
 * second-highest number decides.
 */
export function normalChecks(checks: { region: string; total_ms: number }[]): { normal: number; slowSeen: boolean } {
  const cities = new Map<string, { n: number; over: boolean }>();
  for (const c of checks) {
    const city = cities.get(c.region) ?? { n: 0, over: false };
    if (c.total_ms >= SLOW_MS) city.over = true;
    else if (!city.over) city.n++;
    cities.set(c.region, city);
  }
  const counts = [...cities.values()].map((c) => c.n).sort((a, b) => b - a);
  return { normal: Math.min(NORMAL_CHECKS, counts[1] ?? 0), slowSeen: [...cities.values()].some((c) => c.over) };
}

export const CLICK_GAP_MS = 5_000, CLICKS_PER_HOUR = 30, CHAOS_TTL_S = 172_800, SESSION_TTL_H = 24;

/** The service the demo target belongs to. A demo deploy always comes with the slow mode. */
export const DEMO_SERVICE = "demo-shop";
export const DEPLOY_MODE: PanelMode = "slow:1500";
