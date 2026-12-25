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
/** Confirmation emails' own share of the day (final review C2). */
export const verifyEmailDayKey = (d: Date) =>
  `ka:email:verify:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
/** Confirmation emails one user may trigger per UTC day (final review C2). */
/** Account confirmation sends of one account in one UTC hour (email verification design). */
export const confirmSendsHourKey = (userId: string, d: Date) =>
  `ka:rl:confirm:${userId}:${d.toISOString().slice(0, 13).replace(/[-T]/g, "")}`;

/** A guest waiting for its member to choose which monitors to keep (guest-to-account design): the guest's id, 24 h. */
export const mergeKey = (memberId: string) => `ka:merge:${memberId}`;

export const verifySendsKey = (userId: string, d: Date) =>
  `ka:rl:verify:${userId}:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
/** Demo sessions started from one address on one UTC day. */
export const demoIpKey = (ip: string, d: Date) =>
  `ka:rl:demo-ip:${ip}:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
export const emailDayKey = (d: Date) =>
  `ka:email:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;

/** A provider sign-in in progress (spec 4.10): PKCE verifier, nonce, bind-cookie hash; 10 min, read once. */
export const oauthKey = (state: string) => `ka:oauth:${state}`;
