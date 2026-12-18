import { describe, expect, it } from "vitest";
import type { Deps } from "../../../src/app.js";
import { pkcePair, safeReturnTo } from "../../../src/auth/oauth/flow.js";
import { authorizeUrl, OAUTH_ENDPOINTS } from "../../../src/auth/oauth/providers.js";
import { challengeOf } from "../../integration/fake-oauth.js";

describe("pkce", () => {
  it("the challenge is base64url(sha256(verifier))", () => {
    const a = pkcePair();
    const b = pkcePair();
    expect(a.challenge).toBe(challengeOf(a.verifier));
    expect(a.challenge).toHaveLength(43);
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.verifier).not.toBe(b.verifier);
  });
});

describe("safeReturnTo", () => {
  it.each(["/app", "/app/monitors/x?y=1", "/app/settings"])("keeps %s", (v) => expect(safeReturnTo(v)).toBe(v));
  it.each([
    "//evil.com", "/\\evil.com", "https://evil.com", "/login", "app", "/apps", "/app\\..\\x", `/app/${"a".repeat(2001)}`, 5, null, undefined,
  ])("refuses %s", (v) => expect(safeReturnTo(v)).toBeNull());
});

describe("authorize URLs", () => {
  const deps = {
    config: {
      apiUrl: "https://api-v2.kalive.dev",
      oauth: { github: { clientId: "gh-id", clientSecret: "s" }, google: { clientId: "g-id", clientSecret: "s" } },
    },
  } as unknown as Deps;
  const a = { state: "st", challenge: "ch", nonce: "no" };

  it("GitHub", () => {
    const u = new URL(authorizeUrl(deps, "github", a));
    expect(u.origin + u.pathname).toBe(OAUTH_ENDPOINTS.github.authorize);
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "gh-id",
      redirect_uri: "https://api-v2.kalive.dev/api/v2/auth/oauth/github/callback",
      scope: "read:user user:email",
      state: "st",
      code_challenge: "ch",
      code_challenge_method: "S256",
      allow_signup: "true",
    });
  });

  it("Google", () => {
    const u = new URL(authorizeUrl(deps, "google", a));
    expect(u.origin + u.pathname).toBe(OAUTH_ENDPOINTS.google.authorize);
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "g-id",
      redirect_uri: "https://api-v2.kalive.dev/api/v2/auth/oauth/google/callback",
      response_type: "code",
      scope: "openid email",
      state: "st",
      nonce: "no",
      code_challenge: "ch",
      code_challenge_method: "S256",
      prompt: "select_account",
    });
  });
});
