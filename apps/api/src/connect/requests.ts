// The question "may this app use your account?": what is checked before it is asked, and what an answer does.
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { connectKey } from "../lib/rediskeys.js";
import { randomToken } from "../lib/tokens.js";
import { link } from "../mcp/text.js";
import { hostOf, type Limits } from "./access.js";
import { findReturnAddress, getApp, type ReturnAddress } from "./clients.js";
import { isOurResource, issuerOf, scopesOf } from "./metadata.js";
import { storedClientId } from "./registration.js";
import { type Asked, countGrants, createCode, GRANT_LIMIT } from "./tokens.js";

const REQUEST_TTL_S = 600;
const STATE_MAX = 2000;
const MONITORS_MAX = 50;
const TARGET_MAX = 300;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** What waits in Redis for the answer. */
type Waiting = Asked & { state: string | null };

/** What the user can choose. Only with KA_MCP_WRITE. */
type Choice = {
  asksToWrite: boolean;
  /** Write access needs a confirmed address, for the mails about changes. */
  emailConfirmed: boolean;
  monitors: { id: string; name: string; type: string; target: string | null }[];
};
/**
 * What the page shows. `host` is where the app's document is: a fact, while the name is the app's own claim. It is null
 * for an app that only registered.
 */
export type Question = {
  id: string;
  app: { name: string; host: string | null };
  returnTo: { host: string; thisComputer: boolean };
  scopes: string[];
  choice?: Choice;
};
/** The answer. Without `access` it is reading, without `monitors` all of them. */
export type Answer = { allow: boolean; access?: "read" | "write"; monitors?: "all" | string[] };
/** The app is real but asked for something that isn't possible. The user may go back to it with the error. */
export type Refusal = { message: string; returnTo: { host: string; url: string } };

const incomplete = () =>
  new HttpError(400, "REQUEST_INVALID", "The address of this page is not complete. Start again from your assistant");

/** The parameters of the page's address. One that appears twice could be read in two ways, so it is refused. */
function readQuery(query: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(query)) {
    if (found.has(name)) throw incomplete();
    found.set(name, value);
  }
  return found;
}

/** The app's return address with an answer in it. `iss` says who answers, so an app can't mix up two servers (RFC 9207). */
function answerUrl(deps: Deps, redirectUri: string, state: string | null, answer: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(answer)) url.searchParams.append(name, value);
  if (state !== null) url.searchParams.append("state", state);
  url.searchParams.append("iss", issuerOf(deps.config));
  return url.href;
}

const askedScopes = (q: Map<string, string>): string[] => (q.get("scope") ?? "").split(" ").filter(Boolean);

/** What is wrong with the rest of the request, as an error of RFC 6749 and as a sentence. */
function findProblem(deps: Deps, q: Map<string, string>): [string, string] | undefined {
  if (q.get("response_type") !== "code") return ["unsupported_response_type", "The app asked for a way to sign in that Keepalive doesn't have"];
  if (q.get("code_challenge_method") !== "S256" || !CHALLENGE.test(q.get("code_challenge") ?? "")) {
    return ["invalid_request", "The app didn't protect its request (PKCE with S256 is required)"];
  }
  const resource = q.get("resource");
  if (resource !== undefined && !isOurResource(deps.config, resource)) {
    return ["invalid_target", "The app asked for access to another service"];
  }
  // Scopes we don't have are ignored. None at all means reading.
  const scopes = askedScopes(q);
  if (scopes.length > 0 && !scopes.some((s) => scopesOf(deps.config).includes(s))) return ["invalid_scope", "The app asked for rights that Keepalive doesn't have"];
  return undefined;
}

const emailConfirmed = (u: { email: string | null; email_verified_at: Date | null }): boolean => u.email !== null && u.email_verified_at !== null;

async function choiceOf(deps: Deps, userId: string, asksToWrite: boolean): Promise<Choice> {
  const [user, monitors] = await Promise.all([
    deps.prisma.users.findUnique({ where: { id: userId }, select: { email: true, email_verified_at: true } }),
    deps.prisma.monitors.findMany({
      where: { user_id: userId, deleted_at: null }, select: { id: true, name: true, type: true, target: true },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
    }),
  ]);
  return {
    asksToWrite, emailConfirmed: user !== null && emailConfirmed(user),
    monitors: monitors.map((m) => ({ ...m, target: link(m.target, TARGET_MAX) })),
  };
}

/** Checks an app's request and keeps it for the answer. Without a valid app and return address there is no way back. */
export async function openRequest(deps: Deps, userId: string, query: string): Promise<{ question: Question } | { refusal: Refusal }> {
  const q = readQuery(query);
  const clientId = q.get("client_id");
  const redirectUri = q.get("redirect_uri");
  const state = q.get("state") ?? null;
  if (!clientId || !redirectUri || (state?.length ?? 0) > STATE_MAX) throw incomplete();
  const app = await getApp(deps, clientId);
  const back: ReturnAddress | undefined = findReturnAddress(app, redirectUri);
  if (!back) {
    throw new HttpError(400, "RETURN_ADDRESS_INVALID", "The app asked to send you to an address that it doesn't list as its own");
  }

  const problem = findProblem(deps, q);
  if (problem) {
    const [error, message] = problem;
    return { refusal: { message, returnTo: { host: back.host, url: answerUrl(deps, back.uri, state, { error }) } } };
  }
  if ((await countGrants(deps.prisma, userId)) >= GRANT_LIMIT) {
    throw new HttpError(409, "APP_LIMIT", `You have ${GRANT_LIMIT} connected apps, which is the most. Remove one in Settings, then start again from your assistant`);
  }

  const id = randomToken();
  const stored = storedClientId(clientId);
  const host = hostOf(stored);
  const waiting: Waiting = {
    clientId: stored, clientName: app.name, appHost: host === null ? back.host : null, redirectUri: back.uri,
    challenge: q.get("code_challenge")!, state,
  };
  const asksToWrite = deps.config.mcpWrite && askedScopes(q).includes("write");
  const choice = deps.config.mcpWrite ? await choiceOf(deps, userId, asksToWrite) : undefined;
  await deps.redis.set(connectKey(userId, id), JSON.stringify(waiting), "EX", REQUEST_TTL_S);
  return {
    question: {
      id, app: { name: app.name, host }, returnTo: { host: back.host, thisComputer: back.thisComputer },
      scopes: asksToWrite ? ["read", "write"] : ["read"], ...(choice && { choice }),
    },
  };
}

const gone = () =>
  new HttpError(410, "REQUEST_GONE", "This request was already answered or is older than 10 minutes. Start again from your assistant");

/** Gets the request, for one answer only: whoever comes second finds nothing. */
async function take(deps: Deps, userId: string, id: string): Promise<Waiting> {
  const raw = await deps.redis.getdel(connectKey(userId, id));
  if (raw === null) throw gone();
  return JSON.parse(raw) as Waiting;
}

const badMonitors = (message: string) => new HttpError(400, "MONITORS_INVALID", message);

/** What the answer allows, as far as it can be said without the database. */
function limitsOf(deps: Deps, a: Answer): Limits {
  if (!deps.config.mcpWrite && (a.access !== undefined || a.monitors !== undefined)) {
    throw new HttpError(400, "CHOICE_NOT_AVAILABLE", "Access and monitors can't be chosen here. Reload the page");
  }
  const { access = "read", monitors = "all" } = a;
  if (monitors === "all") return { access, monitorIds: null };
  const monitorIds = [...new Set(monitors.map((m) => m.toLowerCase()))];
  if (monitorIds.length < 1 || monitorIds.length > MONITORS_MAX) throw badMonitors(`Choose 1 to ${MONITORS_MAX} monitors`);
  return { access, monitorIds };
}

/**
 * The user pressed Allow or Deny. Gives the address to go to. The request is answered once, and what is granted is what
 * was shown, whatever the app's document says by now. A refused answer leaves it open, so the user can choose again.
 */
export async function answerRequest(deps: Deps, user: { id: string; iat: number }, id: string, answer: Answer): Promise<string> {
  const limits = limitsOf(deps, answer);
  if (!answer.allow) {
    const denied = await take(deps, user.id, id);
    return answerUrl(deps, denied.redirectUri, denied.state, { error: "access_denied" });
  }
  return deps.prisma.$transaction(async (tx) => {
    // Waits for a running password reset. A thief who is signed in with the old password must not connect an app that
    // survives it. The reset has revoked every refresh token, so one from the time of this session must still be good.
    // The mark in Redis isn't enough here: it comes after the reset, and Redis can be down. (2 s: iat has no fractions.)
    const [row] = await tx.$queryRaw<{ is_guest: boolean; email: string | null; email_verified_at: Date | null }[]>`
      SELECT is_guest, email, email_verified_at FROM users WHERE id = ${user.id}::uuid FOR SHARE`;
    const alive = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS x FROM refresh_tokens
      WHERE user_id = ${user.id}::uuid AND revoked_at IS NULL AND created_at <= to_timestamp(${user.iat + 2}) LIMIT 1`;
    if (!row || alive.length === 0) {
      throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    }
    // The row decides who is a guest, not the access token.
    if (row.is_guest) throw guestsCant();
    if (limits.access === "write" && !emailConfirmed(row)) {
      throw new HttpError(400, "EMAIL_REQUIRED", "Confirm your email address before you allow an app to change monitors");
    }
    if (limits.monitorIds) {
      const own = await tx.monitors.count({ where: { id: { in: limits.monitorIds }, user_id: user.id, deleted_at: null } });
      if (own !== limits.monitorIds.length) throw badMonitors("A chosen monitor doesn't exist any more. Reload the page and choose again");
    }
    // Last, so that everything above leaves the request open. If the commit fails, the request is used up without a code.
    const waiting = await take(deps, user.id, id);
    const code = await createCode(tx, user.id, waiting, limits);
    return answerUrl(deps, waiting.redirectUri, waiting.state, { code });
  });
}

export const guestsCant = () => new HttpError(403, "GUEST_NOT_ALLOWED", "Save your account before you connect an app");
