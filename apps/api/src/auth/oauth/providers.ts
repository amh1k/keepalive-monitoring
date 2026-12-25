import { createPublicKey, type JsonWebKeyInput, type KeyObject } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Deps } from "../../app.js";
import type { OAuthClient } from "../../config.js";

export type Provider = "github" | "google";
export const PROVIDERS: readonly Provider[] = ["github", "google"];

export type OAuthEndpoints = {
  github: { authorize: string; token: string; api: string };
  google: { authorize: string; token: string; jwks: string };
};

export const OAUTH_ENDPOINTS: OAuthEndpoints = {
  github: {
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    api: "https://api.github.com",
  },
  google: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    jwks: "https://www.googleapis.com/oauth2/v3/certs",
  },
};

export type OAuthCode =
  | "CANCELLED" | "STATE_INVALID" | "ACCOUNT_EXISTS" | "NO_VERIFIED_EMAIL"
  | "IDENTITY_IN_USE" | "PROVIDER_ALREADY_LINKED" | "OAUTH_FAILED";

/** A sign-in failure; the callback turns it into a redirect to `${webUrl}${base}?oauth_error=<code>`. */
export class OAuthError extends Error {
  constructor(public readonly code: OAuthCode, public readonly base = "/login", detail?: string) {
    super(detail ?? code);
    this.name = "OAuthError";
  }
}

export type ProviderIdentity = { subject: string; email: string };

const TIMEOUT_MS = 10_000;
const GOOGLE_ISSUERS: [string, ...string[]] = ["https://accounts.google.com", "accounts.google.com"];

const endpoints = (deps: Deps) => deps.oauthEndpoints ?? OAUTH_ENDPOINTS;

export function clientFor(deps: Deps, p: Provider): OAuthClient | null {
  return deps.config.oauth?.[p] ?? null;
}

export const redirectUri = (deps: Deps, p: Provider) => `${deps.config.apiUrl}/api/v2/auth/oauth/${p}/callback`;

export function authorizeUrl(deps: Deps, p: Provider, a: { state: string; challenge: string; nonce: string }): string {
  const c = clientFor(deps, p)!;
  const u = new URL(endpoints(deps)[p].authorize);
  const q = u.searchParams;
  q.set("client_id", c.clientId);
  q.set("redirect_uri", redirectUri(deps, p));
  if (p === "github") {
    q.set("scope", "read:user user:email");
    q.set("state", a.state);
    q.set("code_challenge", a.challenge);
    q.set("code_challenge_method", "S256");
    q.set("allow_signup", "true");
  } else {
    q.set("response_type", "code");
    q.set("scope", "openid email");
    q.set("state", a.state);
    q.set("nonce", a.nonce);
    q.set("code_challenge", a.challenge);
    q.set("code_challenge_method", "S256");
    q.set("prompt", "select_account");
  }
  return u.toString();
}

/** One request to a fixed provider host: no redirects, 10 s for the whole answer, JSON or OAUTH_FAILED. */
async function call(url: string, init: { method?: string; form?: Record<string, string>; bearer?: string }): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "keepalive" };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  if (init.form) headers["content-type"] = "application/x-www-form-urlencoded";
  try {
    const res = await fetch(url, {
      method: init.method ?? (init.form ? "POST" : "GET"),
      headers,
      body: init.form ? new URLSearchParams(init.form) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body: unknown = await res.json();
    if (!res.ok) throw new OAuthError("OAUTH_FAILED", undefined, `${new URL(url).host} answered ${res.status}`);
    return body;
  } catch (e) {
    if (e instanceof OAuthError) throw e;
    throw new OAuthError("OAUTH_FAILED", undefined, `${new URL(url).host}: ${(e as Error).name}`);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const field = (o: unknown, k: string): unknown => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined);

/** Trades the code for the user's id and verified email. Provider tokens never leave this function. */
export async function exchange(deps: Deps, p: Provider, code: string, verifier: string, nonce: string): Promise<ProviderIdentity> {
  const c = clientFor(deps, p)!;
  const e = endpoints(deps);
  const form = {
    client_id: c.clientId,
    client_secret: c.clientSecret,
    code,
    redirect_uri: redirectUri(deps, p),
    code_verifier: verifier,
  };
  if (p === "github") {
    const token = str(field(await call(e.github.token, { form }), "access_token"));
    if (!token) throw new OAuthError("OAUTH_FAILED", undefined, "github: no access token");
    const user = await call(`${e.github.api}/user`, { bearer: token });
    const id = field(user, "id");
    if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new OAuthError("OAUTH_FAILED", undefined, "github: no user id");
    const emails = await call(`${e.github.api}/user/emails`, { bearer: token });
    const primary = Array.isArray(emails)
      ? emails.find((m) => field(m, "primary") === true && field(m, "verified") === true)
      : undefined;
    const email = str(field(primary, "email"));
    if (!email) throw new OAuthError("NO_VERIFIED_EMAIL");
    return { subject: String(id), email: email.toLowerCase() };
  }

  const idToken = str(field(await call(e.google.token, { form: { ...form, grant_type: "authorization_code" } }), "id_token"));
  if (!idToken) throw new OAuthError("OAUTH_FAILED", undefined, "google: no id token");
  const kid = str(jwt.decode(idToken, { complete: true })?.header.kid);
  if (!kid) throw new OAuthError("OAUTH_FAILED", undefined, "google: no key id");
  const key = await googleKey(e.google.jwks, kid);
  let claims: jwt.JwtPayload;
  try {
    const v = jwt.verify(idToken, key, { algorithms: ["RS256"], audience: c.clientId, issuer: GOOGLE_ISSUERS });
    if (typeof v === "string") throw new Error("payload is not an object");
    claims = v;
  } catch (err) {
    throw new OAuthError("OAUTH_FAILED", undefined, `google: ${(err as Error).message}`);
  }
  if (claims.nonce !== nonce) throw new OAuthError("OAUTH_FAILED", undefined, "google: nonce mismatch");
  const sub = str(claims.sub);
  const email = str(claims.email);
  if (!sub) throw new OAuthError("OAUTH_FAILED", undefined, "google: no subject");
  if (!email || claims.email_verified !== true) throw new OAuthError("NO_VERIFIED_EMAIL");
  return { subject: sub, email: email.toLowerCase() };
}

const JWKS_TTL_MS = 3_600_000;
const jwksCache = new Map<string, { at: number; keys: Map<string, KeyObject> }>();

/** Google's signing key by `kid`: cached 1 h, refetched once when the kid is unknown (key rotation). */
async function googleKey(url: string, kid: string): Promise<KeyObject> {
  const cached = jwksCache.get(url);
  const hit = cached && Date.now() - cached.at < JWKS_TTL_MS ? cached.keys.get(kid) : undefined;
  if (hit) return hit;
  const body = await call(url, {});
  const keys = new Map<string, KeyObject>();
  const list = field(body, "keys");
  for (const k of Array.isArray(list) ? list : []) {
    const id = str(field(k, "kid"));
    if (!id || field(k, "kty") !== "RSA") continue;
    try {
      keys.set(id, createPublicKey({ key: k, format: "jwk" } as JsonWebKeyInput));
    } catch {
      // a key we can't read is skipped, not fatal
    }
  }
  jwksCache.set(url, { at: Date.now(), keys });
  const key = keys.get(kid);
  if (!key) throw new OAuthError("OAUTH_FAILED", undefined, "google: unknown signing key");
  return key;
}
