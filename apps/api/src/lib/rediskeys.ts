// The TypeScript side of the M4 Redis names (M4-PLAN Global Constraints; Go: pkg/pipeline).
export const OUTBOX_EVENTS = "ka:events:outbox";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export const chaosKey = (sid: string) => `ka:chaos:${sid}`;
/** Fast-lane invocations this UTC month: ka:fastlane:YYYYMM. */
export const fastLaneKey = (d: Date) => `ka:fastlane:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}`;
/** One break-it click per 5 s. */
export const chaosGapKey = (sid: string) => `ka:rl:chaos:${sid}:gap`;
/** Break-it clicks in the current Unix hour. */
export const chaosHourKey = (sid: string, d: Date) => `ka:rl:chaos:${sid}:h:${Math.floor(d.getTime() / 3_600_000)}`;
/** Emails sent on this UTC day: ka:email:YYYYMMDD. */
export const emailDayKey = (d: Date) =>
  `ka:email:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;

/** A provider sign-in in progress (spec 4.10): PKCE verifier, nonce, bind-cookie hash; 10 min, read once. */
export const oauthKey = (state: string) => `ka:oauth:${state}`;
