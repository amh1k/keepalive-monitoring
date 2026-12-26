// Forgot password (D75-D78). The link is signed and bound to the current password hash and email, so using it,
// or changing either, kills every link sent before. No reset table.
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import { publishOutboxNudge } from "../alerts/nudge.js";
import type { Deps } from "../app.js";
import { endAllGrants } from "../connect/tokens.js";
import type { Scope } from "../deploys/tokens.js";
import { type AccountMail, accountMailPayload, type RemainingAccess } from "../lib/accountmail.js";
import { HttpError, isDbConnectionError, someErrorInChain } from "../lib/errors.js";
import { addressTag, RESET_LINK_TTL_S, signLink, verifyLink } from "../lib/links.js";
import { resetAddressKey } from "../lib/rediskeys.js";
import { revokeSessions } from "../lib/sessions.js";
import { currentTraceparent } from "../lib/trace.js";
import { BCRYPT_COST } from "./confirm.js";

/** Reset mails one address may ask for per hour. More are dropped without a word. */
export const RESET_MAILS_PER_HOUR = 3;

export const resetTag = (u: { id: string; passwordHash: string; email: string }) =>
  createHash("sha256").update(`reset:${u.id}:${u.passwordHash}:${u.email.toLowerCase()}`).digest("hex").slice(0, 32);

const linkInvalid = () => new HttpError(400, "LINK_INVALID", "This link is not valid");
const linkExpired = () => new HttpError(410, "LINK_EXPIRED", "This link has expired");

/** Database errors can quote the values of a query, here an address or a hash. Only names and codes go on. */
function withoutValues(err: unknown): unknown {
  if (err instanceof HttpError) return err;
  const codes = new Set<string>();
  someErrorInChain(err, (e) => {
    for (const c of [e.code, e.originalCode]) if (typeof c === "string" && /^[A-Z0-9_]{1,40}$/.test(c)) codes.add(c);
    return false;
  });
  const name = err instanceof Error ? err.name : "unknown error";
  // The code keeps "database unavailable" a 503 (lib/errors.ts).
  const code = isDbConnectionError(err) ? "P1001" : undefined;
  return Object.assign(new Error(`password reset: ${[name, ...codes].join(" ")}`), code && { code });
}

function mailRow(deps: Deps, userId: string, to: string, mail: AccountMail) {
  return {
    idempotency_key: `acct:${randomUUID()}`, user_id: userId, channel_id: null, event_type: "TEST" as const,
    payload: accountMailPayload(deps.config.encKeys, to, mail), traceparent: currentTraceparent() ?? null,
  };
}

/** Counts this request against the address. True without Redis, as the other limits. */
async function underAddressLimit(deps: Deps, email: string): Promise<boolean> {
  const key = resetAddressKey(addressTag(email), new Date());
  try {
    const n = await deps.redis.incr(key);
    if (n === 1) await deps.redis.expire(key, 3600);
    return n <= RESET_MAILS_PER_HOUR;
  } catch {
    return true;
  }
}

/** Mails the link, or the provider's name to an account without a password. Runs after the answer was sent. */
export async function requestReset(deps: Deps, email: string): Promise<void> {
  try {
    if (!(await underAddressLimit(deps, email))) return;
    const u = (await deps.prisma.$queryRaw<{ id: string; email: string; password_hash: string | null }[]>`
      SELECT id, email, password_hash FROM users WHERE lower(email) = ${email} AND NOT is_guest`)[0];
    if (!u) return;

    let mail: AccountMail;
    if (u.password_hash) {
      const tag = resetTag({ id: u.id, passwordHash: u.password_hash, email: u.email });
      const token = signLink(deps.config.linkSecret, "reset-password", `${u.id}:${tag}`, RESET_LINK_TTL_S);
      mail = { kind: "reset_password", link: `${deps.config.webUrl}/reset-password/${token}` };
    } else {
      const ids = await deps.prisma.$queryRaw<{ provider: "github" | "google" }[]>`
        SELECT provider FROM user_identities WHERE user_id = ${u.id}::uuid ORDER BY provider`;
      if (!ids.length) return;
      mail = { kind: "reset_provider_only", providers: ids.map((i) => i.provider) };
    }
    await deps.prisma.outbox.create({ data: mailRow(deps, u.id, u.email, mail) });
  } catch (e) {
    throw withoutValues(e);
  }
  await publishOutboxNudge(deps.redis, deps.log);
}

/**
 * An app may have been connected with an old session after the reset ended the others, and before that session was
 * marked as dead. From that mark on it can't happen again (connect/requests.ts), so this second look finds them all.
 */
async function endLateGrants(deps: Deps, userId: string): Promise<void> {
  try {
    await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS x FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      await endAllGrants(tx, userId);
    });
  } catch (err) {
    deps.log.error("connected apps not checked again after a reset", { err: String(withoutValues(err)) });
  }
}

/**
 * The link's form was sent: sets the password, ends every session and every connected app. Linked sign-ins and API tokens stay;
 * the answer and the mail say which. The client gets `access`; `email` is for the sign-in limit.
 */
export async function completeReset(deps: Deps, token: string, password: string): Promise<{ access: RemainingAccess; email: string }> {
  const check = verifyLink(deps.config.linkSecret, "reset-password", token);
  if (!check.ok) throw check.reason === "expired" ? linkExpired() : linkInvalid();
  const [userId, tag] = check.subject.split(":");
  if (!userId || !tag || !/^[0-9a-f-]{36}$/.test(userId)) throw linkInvalid();

  let access: RemainingAccess;
  let address: string;
  try {
    const u = (await deps.prisma.$queryRaw<{ email: string | null; password_hash: string | null }[]>`
      SELECT email, password_hash FROM users WHERE id = ${userId}::uuid AND NOT is_guest`)[0];
    if (!u?.email || !u.password_hash) throw linkInvalid();
    const { email, password_hash: oldHash } = u;
    address = email;
    if (resetTag({ id: userId, passwordHash: oldHash, email }) !== tag) throw linkInvalid();
    const newHash = await bcrypt.hash(password, BCRYPT_COST);

    access = await deps.prisma.$transaction(async (tx) => {
      // The old hash and email in the WHERE make the link single use, also for two requests at once.
      // users before refresh_tokens, as in refresh() and login().
      const n = await tx.$executeRaw`
        UPDATE users SET password_hash = ${newHash}, email_verified_at = coalesce(email_verified_at, now())
        WHERE id = ${userId}::uuid AND password_hash = ${oldHash} AND lower(email) = lower(${email}) AND NOT is_guest`;
      if (n !== 1) throw linkInvalid();
      await tx.$executeRaw`
        UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = ${userId}::uuid AND revoked_at IS NULL`;
      await endAllGrants(tx, userId);
      // Read under the lock on the users row, which linking a provider and making a token take too.
      const ids = await tx.$queryRaw<{ provider: "github" | "google" }[]>`
        SELECT provider FROM user_identities WHERE user_id = ${userId}::uuid ORDER BY provider`;
      // With the MCP server off a token for reading opens nothing, so it isn't counted.
      const count = (scope: Scope) => tx.api_tokens.count({ where: { user_id: userId, revoked_at: null, scopes: { has: scope } } });
      const readTokens = deps.config.mcp ? await count("read") : 0;
      const left: RemainingAccess = {
        linked: ids.map((i) => i.provider),
        apiTokens: (await count("deploys:write")) + readTokens,
        ...(readTokens && { readTokens }),
      };
      const settings = `${deps.config.webUrl}/app/settings`;
      await tx.outbox.create({ data: mailRow(deps, userId, email, { kind: "password_changed", access: left, settings }) });
      return left;
    });
  } catch (e) {
    throw withoutValues(e);
  }
  await revokeSessions(deps, userId);
  await endLateGrants(deps, userId);
  await publishOutboxNudge(deps.redis, deps.log);
  return { access, email: address };
}
