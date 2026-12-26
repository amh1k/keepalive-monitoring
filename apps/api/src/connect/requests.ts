// The question "may this app read your account?": what is checked before it is asked, and what an answer does.
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { connectKey } from "../lib/rediskeys.js";
import { randomToken } from "../lib/tokens.js";
import { findReturnAddress, getApp, type ReturnAddress } from "./clients.js";
import { isOurResource, issuerOf, SCOPE } from "./metadata.js";
import { type Allowed, countGrants, createCode, GRANT_LIMIT } from "./tokens.js";

const REQUEST_TTL_S = 600;
const STATE_MAX = 2000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** What waits in Redis for the answer. */
type Waiting = Allowed & { state: string | null };

/** What the page shows. `host` is where the app's document is: a fact, while the name is the app's own claim. */
export type Question = {
  id: string;
  app: { name: string; host: string };
  returnTo: { host: string; thisComputer: boolean };
  scopes: string[];
};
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
  const scopes = (q.get("scope") ?? "").split(" ").filter(Boolean);
  if (scopes.length > 0 && !scopes.includes(SCOPE)) return ["invalid_scope", "The app asked for rights that Keepalive doesn't have"];
  return undefined;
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
  const waiting: Waiting = {
    clientId, clientName: app.name, redirectUri: back.uri, challenge: q.get("code_challenge")!, scopes: [SCOPE], state,
  };
  await deps.redis.set(connectKey(userId, id), JSON.stringify(waiting), "EX", REQUEST_TTL_S);
  return {
    question: {
      id, app: { name: app.name, host: new URL(clientId).host }, returnTo: { host: back.host, thisComputer: back.thisComputer },
      scopes: waiting.scopes,
    },
  };
}

/**
 * The user pressed Allow or Deny. Gives the address to go to. The request is gone after this, so it is answered once,
 * and what is granted is what was shown, whatever the app's document says by now.
 */
export async function answerRequest(deps: Deps, user: { id: string; iat: number }, id: string, allow: boolean): Promise<string> {
  const raw = await deps.redis.getdel(connectKey(user.id, id));
  if (raw === null) {
    throw new HttpError(410, "REQUEST_GONE", "This request was already answered or is older than 10 minutes. Start again from your assistant");
  }
  const waiting = JSON.parse(raw) as Waiting;
  if (!allow) return answerUrl(deps, waiting.redirectUri, waiting.state, { error: "access_denied" });

  const code = await deps.prisma.$transaction(async (tx) => {
    // Waits for a running password reset. A thief who is signed in with the old password must not connect an app that
    // survives it. The reset has revoked every refresh token, so one from the time of this session must still be good.
    // The mark in Redis isn't enough here: it comes after the reset, and Redis can be down. (2 s: iat has no fractions.)
    const [row] = await tx.$queryRaw<{ is_guest: boolean }[]>`SELECT is_guest FROM users WHERE id = ${user.id}::uuid FOR SHARE`;
    const alive = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS x FROM refresh_tokens
      WHERE user_id = ${user.id}::uuid AND revoked_at IS NULL AND created_at <= to_timestamp(${user.iat + 2}) LIMIT 1`;
    if (!row || alive.length === 0) {
      throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    }
    // The row decides who is a guest, not the access token.
    if (row.is_guest) throw guestsCant();
    return createCode(tx, user.id, waiting);
  });
  return answerUrl(deps, waiting.redirectUri, waiting.state, { code });
}

export const guestsCant = () => new HttpError(403, "GUEST_NOT_ALLOWED", "Save your account before you connect an app");
