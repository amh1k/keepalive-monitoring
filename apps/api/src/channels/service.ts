import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Deps } from "../app.js";
import { publishOutboxNudge } from "../alerts/nudge.js";
import { verifySendsKey } from "../lib/rediskeys.js";
import { channelConfigSchemas, type ChannelConfig, type ChannelType, isOfficialDiscordUrl, isOfficialSlackUrl } from "../lib/channels.js";
import { HttpError } from "../lib/errors.js";
import { signLink, verifyLink, VERIFY_LINK_TTL_S } from "../lib/links.js";
import { AAD_CHANNEL_CONFIG, AAD_CHANNEL_SECRET, encrypt } from "../lib/secrets.js";
import { assertPublicMonitorUrl, UnsafeMonitorUrlError } from "../lib/ssrf.js";
import { currentTraceparent } from "../lib/trace.js";
import type { CreateChannel, PutPolicies, UpdateChannel } from "./schemas.js";
import { type ChannelRow, channelView, type ChannelView, decryptConfig, type DeliveryView } from "./views.js";

export const CHANNEL_LIMIT = 10;

export type User = { id: string; isGuest: boolean };
type Tx = Parameters<Parameters<Deps["prisma"]["$transaction"]>[0]>[0];

const notFound = () => new HttpError(404, "NOT_FOUND", "Channel not found");
const guestNotAllowed = () => new HttpError(403, "GUEST_NOT_ALLOWED", "Create an account to set up alerts");
const demoReadonly = () => new HttpError(403, "DEMO_CHANNEL_READONLY", "The demo feed can't be changed");
const linkInvalid = () => new HttpError(400, "LINK_INVALID", "This link is not valid");
const linkExpired = () => new HttpError(410, "LINK_EXPIRED", "This link has expired");

const CHANNEL_COLUMNS = {
  id: true, user_id: true, type: true, name: true, config_enc: true, enc_key_id: true,
  is_demo_feed: true, enabled: true, verified_at: true, created_at: true,
} as const;

async function loadOwned(deps: Deps, userId: string, id: string): Promise<ChannelRow> {
  const row = await deps.prisma.notification_channels.findFirst({ where: { id, user_id: userId }, select: CHANNEL_COLUMNS });
  if (!row) throw notFound();
  return row as ChannelRow;
}

/** Save-time rules (D53): official hosts for Discord and Slack; https and a public address for webhooks. */
async function checkConfig(deps: Deps, type: ChannelType, config: ChannelConfig): Promise<void> {
  if (type === "DISCORD" && !isOfficialDiscordUrl(config.url!)) {
    throw new HttpError(400, "UNOFFICIAL_HOST", "Use a Discord webhook URL from discord.com");
  }
  if (type === "SLACK" && !isOfficialSlackUrl(config.url!)) {
    throw new HttpError(400, "UNOFFICIAL_HOST", "Use a Slack incoming-webhook URL from hooks.slack.com");
  }
  if (type === "WEBHOOK") {
    // Plain http only with the dev/test allow list (refused in production), as the notifier: the local
    // stack's receiver (hooksink) has no certificate.
    const protocol = new URL(config.url!).protocol;
    if (protocol !== "https:" && !(protocol === "http:" && deps.config.ssrfAllow)) {
      const message = "Webhook URLs must use https";
      throw new HttpError(400, "VALIDATION_FAILED", message, [{ path: ["config", "url"], message }]);
    }
    try {
      await assertPublicMonitorUrl(config.url!, deps.config.ssrfAllow);
    } catch (e) {
      if (e instanceof UnsafeMonitorUrlError) throw new HttpError(400, "UNSAFE_TARGET", e.message.replace("Monitor", "Webhook"));
      throw new HttpError(400, "UNSAFE_TARGET", "The webhook's host could not be resolved");
    }
  }
}

function sealConfig(deps: Deps, config: ChannelConfig) {
  const { keyId, data } = encrypt(deps.config.encKeys, Buffer.from(JSON.stringify(config), "utf8"), AAD_CHANNEL_CONFIG);
  return { config_enc: new Uint8Array(data), enc_key_id: keyId };
}

/** The verification link's subject binds the address, so a link for an old address can't verify a new one. */
const addressTag = (to: string) => createHash("sha256").update(to.toLowerCase()).digest("hex").slice(0, 32);

/** Queues a TEST row; the caller nudges after its transaction commits. */
async function queueTest(deps: Deps, tx: Tx, userId: string, channelId: string, payload: Record<string, unknown>) {
  const row = await tx.outbox.create({
    data: {
      idempotency_key: `test:${randomUUID()}`,
      user_id: userId,
      channel_id: channelId,
      event_type: "TEST",
      payload: { v: 1, event: "TEST", ...payload },
      traceparent: currentTraceparent() ?? null,
    },
    select: { id: true },
  });
  return row.id;
}

/** D64: the link the notifier mails to the address. */
/** Confirmation emails an account may trigger per UTC day (final review C2). */
export const VERIFY_SENDS_PER_DAY = 3;

/**
 * Takes one of the account's confirmation sends for today, or answers 429. `run` does the change; when it
 * fails, the send is given back. Fails closed: without Redis, no confirmation email is queued.
 */
async function withVerifySend<T>(deps: Deps, userId: string, run: () => Promise<T>): Promise<T> {
  const key = verifySendsKey(userId, new Date());
  let n: number;
  try {
    n = await deps.redis.incr(key);
    if (n === 1) await deps.redis.expire(key, 2 * 24 * 3600);
  } catch {
    throw new HttpError(503, "UNAVAILABLE", "Try again in a moment");
  }
  const giveBack = () => deps.redis.decr(key).catch(() => undefined);
  if (n > VERIFY_SENDS_PER_DAY) {
    await giveBack();
    throw new HttpError(429, "VERIFY_LIMIT", `You can send ${VERIFY_SENDS_PER_DAY} confirmation emails a day. Try again tomorrow.`);
  }
  try {
    return await run();
  } catch (e) {
    await giveBack();
    throw e;
  }
}

async function queueVerification(deps: Deps, tx: Tx, userId: string, channelId: string, name: string, to: string) {
  const token = signLink(deps.config.linkSecret, "verify-email", `${channelId}:${addressTag(to)}`, VERIFY_LINK_TTL_S);
  await queueTest(deps, tx, userId, channelId, {
    kind: "verify_email", channelName: name, link: `${deps.config.webUrl}/verify-email/${token}`,
  });
}

export async function listChannels(deps: Deps, userId: string): Promise<ChannelView[]> {
  const rows = await deps.prisma.notification_channels.findMany({
    where: { user_id: userId },
    select: CHANNEL_COLUMNS,
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => channelView(deps.config.encKeys, r as ChannelRow));
}

export async function createChannel(
  deps: Deps, user: User, input: CreateChannel,
): Promise<{ channel: ChannelView; signingSecret?: string }> {
  if (user.isGuest) throw guestNotAllowed();
  await checkConfig(deps, input.type, input.config);
  const signingSecret = input.type === "WEBHOOK" ? randomBytes(32).toString("base64url") : undefined;

  const write = () => deps.prisma.$transaction(async (tx) => {
    // Serialises creates per user, so parallel requests can't overshoot the limit.
    const users = await tx.$queryRaw<{ is_guest: boolean }[]>`
      SELECT is_guest FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
    if (!users[0]) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    if (users[0].is_guest) throw guestNotAllowed();
    const n = await tx.notification_channels.count({ where: { user_id: user.id, is_demo_feed: false } });
    if (n >= CHANNEL_LIMIT) throw new HttpError(409, "CHANNEL_LIMIT", `An account can have at most ${CHANNEL_LIMIT} channels`);
    const secret = signingSecret
      ? encrypt(deps.config.encKeys, Buffer.from(signingSecret, "utf8"), AAD_CHANNEL_SECRET)
      : undefined;
    const created = await tx.notification_channels.create({
      data: {
        user_id: user.id,
        type: input.type,
        name: input.name,
        ...sealConfig(deps, input.config),
        // One key ring: the secret is sealed with the same current key as the config.
        signing_secret_enc: secret ? new Uint8Array(secret.data) : null,
      },
      select: CHANNEL_COLUMNS,
    });
    if (input.type === "EMAIL") await queueVerification(deps, tx, user.id, created.id, input.name, input.config.to);
    return created as ChannelRow;
  });
  const row = input.type === "EMAIL" ? await withVerifySend(deps, user.id, write) : await write();
  if (input.type === "EMAIL") await publishOutboxNudge(deps.redis, deps.log);
  const channel = channelView(deps.config.encKeys, row);
  return signingSecret ? { channel, signingSecret } : { channel };
}

export async function updateChannel(deps: Deps, user: User, id: string, patch: UpdateChannel): Promise<ChannelView> {
  const cur = await loadOwned(deps, user.id, id);
  if (cur.is_demo_feed) throw demoReadonly();
  let config: ChannelConfig | undefined;
  let newAddress = false;
  if (patch.config !== undefined) {
    const parsed = channelConfigSchemas[cur.type].safeParse(patch.config);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_FAILED", "The config is invalid for this channel type",
        parsed.error.issues.map((i) => ({ ...i, path: ["config", ...i.path] })));
    }
    config = parsed.data as ChannelConfig;
    await checkConfig(deps, cur.type, config);
    if (cur.type === "EMAIL") newAddress = config.to!.toLowerCase() !== (decryptConfig(deps.config.encKeys, cur).to ?? "").toLowerCase();
  }
  const name = patch.name ?? cur.name;
  const write = () => deps.prisma.$transaction(async (tx) => {
    const { count } = await tx.notification_channels.updateMany({
      where: { id, user_id: user.id, is_demo_feed: false },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.enabled !== undefined && { enabled: patch.enabled }),
        ...(config && sealConfig(deps, config)),
        ...(newAddress && { verified_at: null }),
      },
    });
    if (count !== 1) throw notFound();
    if (newAddress) await queueVerification(deps, tx, user.id, id, name, config!.to!);
  });
  if (newAddress) await withVerifySend(deps, user.id, write);
  else await write();
  if (newAddress) await publishOutboxNudge(deps.redis, deps.log);
  return channelView(deps.config.encKeys, await loadOwned(deps, user.id, id));
}

export async function deleteChannel(deps: Deps, user: User, id: string): Promise<void> {
  const cur = await loadOwned(deps, user.id, id);
  if (cur.is_demo_feed) throw demoReadonly();
  // Policies, outbox rows and deliveries cascade.
  const { count } = await deps.prisma.notification_channels.deleteMany({ where: { id, user_id: user.id, is_demo_feed: false } });
  if (count !== 1) throw notFound();
}

export async function sendTest(deps: Deps, user: User, id: string): Promise<{ alertId: string }> {
  const cur = await loadOwned(deps, user.id, id);
  if (cur.is_demo_feed) throw demoReadonly();
  if (cur.type === "EMAIL" && !cur.verified_at) {
    throw new HttpError(409, "EMAIL_NOT_VERIFIED", "Confirm this address from the email we sent first");
  }
  const alertId = await deps.prisma.$transaction((tx) =>
    queueTest(deps, tx, user.id, id, { kind: "test", channelName: cur.name }));
  await publishOutboxNudge(deps.redis, deps.log);
  return { alertId };
}

export async function listDeliveries(deps: Deps, userId: string, id: string, limit: number): Promise<DeliveryView[]> {
  await loadOwned(deps, userId, id);
  const rows = await deps.prisma.alert_deliveries.findMany({
    where: { channel_id: id, user_id: userId },
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: limit,
  });
  return rows.map((r) => ({
    id: String(r.id), outboxId: r.outbox_id, attempt: r.attempt, delivered: r.delivered, httpStatus: r.http_status,
    latencyMs: r.latency_ms, error: r.error, at: r.at.toISOString(),
  }));
}

/** POST /channels/verify: no session; the token names the channel and the address it was sent to. */
export async function verifyEmail(deps: Deps, token: string): Promise<ChannelView> {
  const check = verifyLink(deps.config.linkSecret, "verify-email", token);
  if (!check.ok) throw check.reason === "expired" ? linkExpired() : linkInvalid();
  const [id, tag] = check.subject.split(":");
  if (!id || !tag || !/^[0-9a-f-]{36}$/.test(id)) throw linkInvalid();
  const row = (await deps.prisma.notification_channels.findFirst({
    where: { id, type: "EMAIL" }, select: CHANNEL_COLUMNS,
  })) as ChannelRow | null;
  if (!row) throw new HttpError(404, "NOT_FOUND", "This channel no longer exists");
  if (addressTag(decryptConfig(deps.config.encKeys, row).to ?? "") !== tag) throw linkInvalid();
  await deps.prisma.$executeRaw`
    UPDATE notification_channels SET verified_at = now() WHERE id = ${id}::uuid AND verified_at IS NULL`;
  return channelView(deps.config.encKeys, { ...row, verified_at: row.verified_at ?? new Date() });
}

async function ownedMonitor(deps: Deps, userId: string, monitorId: string) {
  const m = await deps.prisma.monitors.findFirst({
    where: { id: monitorId, user_id: userId, deleted_at: null }, select: { is_demo: true },
  });
  if (!m) throw new HttpError(404, "NOT_FOUND", "Monitor not found");
  return m;
}

export async function getPolicies(deps: Deps, userId: string, monitorId: string) {
  await ownedMonitor(deps, userId, monitorId);
  const rows = await deps.prisma.notification_policies.findMany({
    where: { monitor_id: monitorId, user_id: userId },
    select: { channel_id: true, events: true },
    orderBy: { created_at: "asc" },
  });
  return rows.map((r) => ({ channelId: r.channel_id, events: r.events as string[] }));
}

export async function putPolicies(deps: Deps, user: User, monitorId: string, input: PutPolicies) {
  if (user.isGuest) throw guestNotAllowed();
  const m = await ownedMonitor(deps, user.id, monitorId);
  if (m.is_demo) throw new HttpError(403, "DEMO_MONITOR_READONLY", "Demo monitors can't be changed");
  const ids = input.policies.map((p) => p.channelId);
  const mine = await deps.prisma.notification_channels.findMany({
    where: { id: { in: ids }, user_id: user.id, is_demo_feed: false }, select: { id: true },
  });
  const ok = new Set(mine.map((c) => c.id));
  const bad = input.policies
    .map((p, i) => [p, i] as const)
    .filter(([p]) => !ok.has(p.channelId))
    .map(([, i]) => ({ path: ["policies", i, "channelId"], message: "Unknown channel" }));
  if (bad.length) throw new HttpError(400, "VALIDATION_FAILED", "Unknown channel", bad);
  await deps.prisma.$transaction(async (tx) => {
    await tx.notification_policies.deleteMany({ where: { monitor_id: monitorId, user_id: user.id } });
    if (input.policies.length) {
      await tx.notification_policies.createMany({
        data: input.policies.map((p) => ({ monitor_id: monitorId, user_id: user.id, channel_id: p.channelId, events: p.events })),
      });
    }
  });
  return getPolicies(deps, user.id, monitorId);
}
