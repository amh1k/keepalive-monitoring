// Notifier timing constants (M4-PLAN Global Constraints, D52).
export const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000];
export const MAX_ATTEMPTS = 8;
export const LEASE_MS = 60_000;
export const SEND_TIMEOUT_MS = 10_000;
export const CLAIM_LIMIT = 20;
export const MAX_IN_FLIGHT = 10;
/** Rows one channel may hold in a claim: a slow receiver delays a batch by at most this × SEND_TIMEOUT_MS (final review I1). */
export const PER_CHANNEL_CLAIM = 2;

/** Wait after failed attempt n (1-based); a 429's Retry-After wins when longer. */
export function retryDelay(attempts: number, retryAfterMs?: number): number {
  const i = Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1;
  // A hostile or broken Retry-After can't park a row for longer than the longest backoff.
  return Math.max(BACKOFF_MS[i]!, Math.min(retryAfterMs ?? 0, BACKOFF_MS[BACKOFF_MS.length - 1]!));
}
