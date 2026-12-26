// The TypeScript side of the M4 Redis names (M4-PLAN Global Constraints; Go: pkg/pipeline).
export const OUTBOX_EVENTS = "ka:events:outbox";
/** A cron job ping was recorded (a HeartbeatEvent): the scheduler publishes it now. */
export const HEARTBEAT_EVENTS = "ka:events:heartbeat";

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

/** Unix second of a user's last "sign out everywhere", 15 min: older access tokens are refused (D76). */
export const sessionsRevokedKey = (userId: string) => `ka:sess:revoked:${userId}`;
/** Password reset mails asked for one address (its tag, never the address) in one UTC hour. */
export const resetAddressKey = (tag: string, d: Date) =>
  `ka:rl:reset:addr:${tag}:${d.toISOString().slice(0, 13).replace(/[-T]/g, "")}`;
/** Password reset mails' own share of the day (D78). */
export const resetEmailDayKey = (d: Date) =>
  `ka:email:reset:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
/** Failed sign-ins of one account (its key, never the address), or of one known browser for it. */
export const loginFailuresKey = (account: string, browserId?: string) =>
  `ka:rl:login:${account}${browserId ? `:${browserId}` : ""}`;
/** The new host:port pairs a user pointed a monitor at on one UTC day (a set). */
export const targetDayKey = (userId: string, d: Date) =>
  `ka:rl:target:${userId}:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
/** Who deleted or renamed the status page with this slug, 30 days. */
export const freedSlugKey = (slug: string) => `ka:status:freed:${slug}`;
/**
 * An app's request to connect that waits for this user's answer, 10 min, taken once. Under the user's id: nobody else
 * finds it. The version before write access looks under "ask": it would allow more than what the user chose.
 */
export const connectKey = (userId: string, id: string) => `ka:connect:choice:${userId}:${id}`;
/** What an app's own document says, by the hash of its address. */
export const connectAppKey = (clientIdHash: string) => `ka:connect:app:${clientIdHash}`;
