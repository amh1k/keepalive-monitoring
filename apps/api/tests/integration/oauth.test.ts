import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { verifyAccessToken } from "../../src/auth/service.js";
import type { Logger } from "../../src/lib/log.js";
import { revokeSessions } from "../../src/lib/sessions.js";
import { challengeOf, FakeOAuth, G_CLIENT, GH_CLIENT } from "./fake-oauth.js";
import {
  client, closeOwnerDb, cookieValue, makeApp, ORIGIN, ownerDb, sessionCookies, signInGuest, signUp, type TestApp,
  trackUser, uniqueEmail,
} from "./helpers.js";
import { describeDb } from "./setup.js";

const BOTH = {
  KA_API_URL: "http://api.test",
  // Guests get the demo set, so converting one shows it ending.
  KA_DEMO_TARGET_URL: "http://chaos.test",
  KA_DEMO_EXPIRED_URL: "https://chaos.test:8443",
  KA_GITHUB_CLIENT_ID: GH_CLIENT.id,
  KA_GITHUB_CLIENT_SECRET: GH_CLIENT.secret,
  KA_GOOGLE_CLIENT_ID: G_CLIENT.id,
  KA_GOOGLE_CLIENT_SECRET: G_CLIENT.secret,
};

type Begun = { state: string; bind: string; url: URL; challenge: string; nonce: string | null };

describeDb("oauth", () => {
  let t: TestApp;
  const fake = new FakeOAuth();
  beforeAll(async () => {
    await fake.start();
    t = await makeApp(BOTH);
    t.deps.oauthEndpoints = fake.endpoints;
  });
  afterAll(async () => {
    await t?.close();
    await fake.stop();
    await closeOwnerDb();
  });
  beforeEach(() => {
    fake.tokenStatus = 0;
    fake.hangMs = 0;
    fake.tokenRequests.length = 0;
  });

  const ghId = () => Math.floor(Math.random() * 1e9) + 1;
  const userByEmail = async (email: string) =>
    (await ownerDb().query("SELECT * FROM users WHERE lower(email) = lower($1)", [email])).rows[0];
  const identities = async (userId: string) =>
    (await ownerDb().query("SELECT * FROM user_identities WHERE user_id = $1 ORDER BY provider", [userId])).rows;

  /** With a session cookie, starts a link (as Settings and "Save my monitors" do). */
  async function begin(p: "github" | "google", cookie?: string, body: object = {}): Promise<Begun> {
    const r = client(t.app).post(`/api/v2/auth/oauth/${p}/start`).send(cookie ? { link: true, ...body } : body);
    const res = await (cookie ? r.set("Cookie", cookie) : r);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const url = new URL(res.body.url);
    return {
      url,
      state: url.searchParams.get("state")!,
      challenge: url.searchParams.get("code_challenge")!,
      nonce: url.searchParams.get("nonce"),
      bind: cookieValue(res, "ka_oauth")!,
    };
  }

  /** The provider's redirect back: a plain cross-site GET, so no session cookies and no Origin. */
  function callback(p: "github" | "google", q: Record<string, string>, bind?: string, app = t.app) {
    const r = request(app).get(`/api/v2/auth/oauth/${p}/callback?${new URLSearchParams(q)}`);
    return bind ? r.set("Cookie", `ka_oauth=${encodeURIComponent(bind)}`) : r;
  }

  /** A full GitHub sign-in for a fresh identity; returns the callback response. */
  async function githubSignIn(email: string, id = ghId(), cookie?: string) {
    const b = await begin("github", cookie);
    const code = randomUUID();
    fake.githubCode(code, { id, emails: [{ email, primary: true, verified: true }] });
    const res = await callback("github", { code, state: b.state }, b.bind);
    const u = await userByEmail(email);
    if (u) trackUser(u.id);
    return { res, id, b };
  }

  const loginError = (res: request.Response) => new URL(res.headers.location!).searchParams.get("oauth_error");

  it("providers lists the configured ones", async () => {
    const both = await client(t.app).get("/api/v2/auth/providers");
    expect(both.body).toEqual({ providers: ["github", "google"] });

    const only = await makeApp({ KA_API_URL: "http://api.test", KA_GITHUB_CLIENT_ID: "x", KA_GITHUB_CLIENT_SECRET: "y" });
    try {
      expect((await client(only.app).get("/api/v2/auth/providers")).body).toEqual({ providers: ["github"] });
      const g = await client(only.app).post("/api/v2/auth/oauth/google/start").send({});
      expect(g.status).toBe(404);
      expect(g.body.error.code).toBe("PROVIDER_DISABLED");
      expect((await client(only.app).post("/api/v2/auth/oauth/gitlab/start").send({})).status).toBe(404);
    } finally {
      await only.close();
    }
  });

  it("start sets state and the binding cookie", async () => {
    const res = await client(t.app).post("/api/v2/auth/oauth/github/start").send({});
    expect(res.status).toBe(200);
    const raw = (res.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("ka_oauth="))!;
    expect(raw).toMatch(/Path=\/api\/v2\/auth\/oauth/);
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Lax/);
    const url = new URL(res.body.url);
    expect(url.origin + url.pathname).toBe(fake.endpoints.github.authorize);
    const state = url.searchParams.get("state")!;
    const stored = await t.deps.redis.get(`ka:oauth:${state}`);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain(cookieValue(res, "ka_oauth")!);
    const ttl = await t.deps.redis.ttl(`ka:oauth:${state}`);
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
  });

  it("a new GitHub user signs in", async () => {
    const email = uniqueEmail("gh").toUpperCase();
    const { res, id, b } = await githubSignIn(email);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    expect(cookieValue(res, "ka_at")).toBeTruthy();
    expect(cookieValue(res, "ka_rt")).toBeTruthy();
    const u = await userByEmail(email);
    expect(u.email).toBe(email.toLowerCase());
    expect(u.email_verified_at).not.toBeNull();
    expect(u.password_hash).toBeNull();
    expect(u.is_guest).toBe(false);
    const ids = await identities(u.id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ provider: "github", provider_subject: String(id), email: email.toLowerCase() });
    const tr = fake.tokenRequests.at(-1)!;
    expect(challengeOf(tr.body.get("code_verifier")!)).toBe(b.challenge);
    expect(tr.body.get("client_secret")).toBe(GH_CLIENT.secret);
    expect(tr.body.get("redirect_uri")).toBe("http://api.test/api/v2/auth/oauth/github/callback");
    const me = await client(t.app).get("/api/v2/auth/me").set("Cookie", sessionCookies(res));
    expect(me.body.user).toMatchObject({ id: u.id, isGuest: false, hasPassword: false });
  });

  it("a returning user gets the same account", async () => {
    const email = uniqueEmail("gh");
    const first = await githubSignIn(email);
    const u1 = await userByEmail(email);
    const again = await githubSignIn(email, first.id);
    expect(again.res.headers.location).toBe(`${ORIGIN}/app`);
    const { rows } = await ownerDb().query("SELECT id FROM users WHERE lower(email) = $1", [email]);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(u1.id);
    expect((await identities(u1.id))[0].last_used_at).not.toBeNull();
  });

  it("state is single use", async () => {
    const email = uniqueEmail("gh");
    const b = await begin("github");
    const code = randomUUID();
    fake.githubCode(code, { id: ghId(), emails: [{ email, primary: true, verified: true }] });
    expect((await callback("github", { code, state: b.state }, b.bind)).headers.location).toBe(`${ORIGIN}/app`);
    const { id: userId } = await userByEmail(email);
    trackUser(userId);
    // Count only this user's sessions: other tests' requests may still be finishing.
    const sessions = async () =>
      (await ownerDb().query("SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1", [userId])).rows[0].n;
    const before = await sessions();
    const replay = await callback("github", { code, state: b.state }, b.bind);
    expect(replay.status).toBe(302);
    expect(replay.headers.location).toBe(`${ORIGIN}/login?oauth_error=STATE_INVALID&provider=github`);
    expect(cookieValue(replay, "ka_at")).toBeUndefined();
    expect(await sessions()).toBe(before);
  });

  it("the callback is bound to the browser", async () => {
    const email = uniqueEmail("gh");
    const b = await begin("github");
    const other = await begin("github");
    const code = randomUUID();
    fake.githubCode(code, { id: ghId(), emails: [{ email, primary: true, verified: true }] });
    expect(loginError(await callback("github", { code, state: b.state }))).toBe("STATE_INVALID");
    const b2 = await begin("github");
    expect(loginError(await callback("github", { code, state: b2.state }, other.bind))).toBe("STATE_INVALID");
    expect(await userByEmail(email)).toBeUndefined();
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("an unknown state, or another provider's, is refused", async () => {
    expect(loginError(await callback("github", { code: "x", state: "nope" }, "nope"))).toBe("STATE_INVALID");
    const b = await begin("github");
    expect(loginError(await callback("google", { code: "x", state: b.state }, b.bind))).toBe("STATE_INVALID");
  });

  it("cancel", async () => {
    const b = await begin("github");
    const res = await callback("github", { error: "access_denied", state: b.state }, b.bind);
    expect(res.headers.location).toBe(`${ORIGIN}/login?oauth_error=CANCELLED&provider=github`);
    const cleared = (res.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("ka_oauth="))!;
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it("matching emails never merge", async () => {
    const member = await signUp(t.app, "pw");
    const { rows } = await ownerDb().query("SELECT email FROM users WHERE id = $1", [member.id]);
    const { res } = await githubSignIn(rows[0].email.toUpperCase());
    expect(loginError(res)).toBe("ACCOUNT_EXISTS");
    expect(new URL(res.headers.location!).searchParams.get("provider")).toBe("github");
    expect(await identities(member.id)).toHaveLength(0);
    expect((await ownerDb().query("SELECT count(*)::int AS n FROM users WHERE lower(email) = $1", [rows[0].email])).rows[0].n).toBe(1);
  });

  it("no verified email", async () => {
    const email = uniqueEmail("gh");
    const b = await begin("github");
    const code = randomUUID();
    fake.githubCode(code, { id: ghId(), emails: [{ email, primary: true, verified: false }] });
    expect(loginError(await callback("github", { code, state: b.state }, b.bind))).toBe("NO_VERIFIED_EMAIL");
    expect(await userByEmail(email)).toBeUndefined();
  });

  describe("Google ID token checks", () => {
    async function googleWith(claims: Record<string, unknown>, opts: { key?: boolean; nonce?: boolean } = {}) {
      const email = uniqueEmail("g");
      const b = await begin("google");
      const code = randomUUID();
      fake.googleCode(
        code,
        { sub: `g-${randomUUID()}`, email, nonce: opts.nonce === false ? "other-nonce" : b.nonce, ...claims },
        opts.key ? fake.otherKey : undefined,
      );
      const res = await callback("google", { code, state: b.state }, b.bind);
      const u = await userByEmail(email);
      if (u) trackUser(u.id);
      return { res, email, u };
    }

    it("a valid token signs in", async () => {
      const { res, u } = await googleWith({});
      expect(res.headers.location).toBe(`${ORIGIN}/app`);
      expect((await identities(u.id))[0].provider).toBe("google");
    });

    it.each([
      ["wrong audience", { aud: "someone-else" }],
      ["wrong issuer", { iss: "https://evil.example" }],
      ["expired", { exp: Math.floor(Date.now() / 1000) - 600 }],
    ])("%s → OAUTH_FAILED", async (_n, claims) => {
      const { res, u } = await googleWith(claims);
      expect(loginError(res)).toBe("OAUTH_FAILED");
      expect(u).toBeUndefined();
    });

    it("wrong nonce → OAUTH_FAILED", async () => {
      const { res, u } = await googleWith({}, { nonce: false });
      expect(loginError(res)).toBe("OAUTH_FAILED");
      expect(u).toBeUndefined();
    });

    it("signed by another key → OAUTH_FAILED", async () => {
      const { res, u } = await googleWith({}, { key: true });
      expect(loginError(res)).toBe("OAUTH_FAILED");
      expect(u).toBeUndefined();
    });

    it("unverified email → NO_VERIFIED_EMAIL", async () => {
      const { res, u } = await googleWith({ email_verified: false });
      expect(loginError(res)).toBe("NO_VERIFIED_EMAIL");
      expect(u).toBeUndefined();
    });
  });

  it("the provider failing", async () => {
    fake.tokenStatus = 500;
    const a = await githubSignIn(uniqueEmail("gh"));
    expect(loginError(a.res)).toBe("OAUTH_FAILED");

    fake.tokenStatus = 0;
    fake.hangMs = 15_000;
    const email = uniqueEmail("gh");
    const started = Date.now();
    const b = await githubSignIn(email);
    expect(loginError(b.res)).toBe("OAUTH_FAILED");
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(await userByEmail(email)).toBeUndefined();
  }, 20_000);

  it("a member links GitHub", async () => {
    const member = await signUp(t.app, "link");
    const email = uniqueEmail("ghlink");
    const { res, id } = await githubSignIn(email, ghId(), member.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app/settings?linked=github`);
    const ids = await identities(member.id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ provider: "github", provider_subject: String(id), email });
    expect(await userByEmail(email)).toBeUndefined(); // the member keeps their own email
  });

  it("a link started before a password reset can't finish after it", async () => {
    const member = await signUp(t.app, "linkreset");
    const b = await begin("github", member.cookie);
    await revokeSessions(t.deps, member.id);
    const code = randomUUID();
    fake.githubCode(code, { id: ghId(), emails: [{ email: uniqueEmail("late"), primary: true, verified: true }] });
    const res = await callback("github", { code, state: b.state }, b.bind);
    expect(loginError(res)).toBe("STATE_INVALID");
    expect(cookieValue(res, "ka_at")).toBeUndefined();
    expect(await identities(member.id)).toHaveLength(0);
  });

  it("linking someone else's identity", async () => {
    const b = await signUp(t.app, "owner");
    const { id } = await githubSignIn(uniqueEmail("x"), ghId(), b.cookie);
    const a = await signUp(t.app, "thief");
    const { res } = await githubSignIn(uniqueEmail("y"), id, a.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app/settings?oauth_error=IDENTITY_IN_USE&provider=github`);
    expect(await identities(a.id)).toHaveLength(0);
    expect(await identities(b.id)).toHaveLength(1);
  });

  it("a second account of the same provider can't be linked", async () => {
    const m = await signUp(t.app, "two");
    await githubSignIn(uniqueEmail("one"), ghId(), m.cookie);
    const { res } = await githubSignIn(uniqueEmail("two"), ghId(), m.cookie);
    expect(new URL(res.headers.location!).searchParams.get("oauth_error")).toBe("PROVIDER_ALREADY_LINKED");
    expect(await identities(m.id)).toHaveLength(1);
  });

  it("a guest saves with GitHub", async () => {
    const g = await signInGuest(t.app);
    const demoBefore = (await ownerDb().query("SELECT count(*)::int AS n FROM monitors WHERE user_id = $1 AND is_demo AND deleted_at IS NULL", [g.id])).rows[0].n;
    expect(demoBefore).toBe(3);
    const own = await g.c.post("/api/v2/monitors").set("Cookie", g.cookie)
      .send({ type: "HTTP", name: "Mine", target: "https://example.com/" });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const email = uniqueEmail("guestgh");
    const { res } = await githubSignIn(email, ghId(), g.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    const u = await userByEmail(email);
    expect(u.id).toBe(g.id);
    expect(u.is_guest).toBe(false);
    expect(u.guest_expires_at).toBeNull();
    const mons = (await ownerDb().query("SELECT name, is_demo FROM monitors WHERE user_id = $1 AND deleted_at IS NULL", [g.id])).rows;
    expect(mons).toEqual([{ name: "Mine", is_demo: false }]);
    expect(verifyAccessToken(t.deps, cookieValue(res, "ka_at")!)).toMatchObject({ sub: g.id, guest: false });
  });

  it("a guest whose email is taken stays a guest", async () => {
    const member = await signUp(t.app, "taken");
    const { rows } = await ownerDb().query("SELECT email FROM users WHERE id = $1", [member.id]);
    const g = await signInGuest(t.app);
    const { res } = await githubSignIn(rows[0].email, ghId(), g.cookie);
    expect(new URL(res.headers.location!).searchParams.get("oauth_error")).toBe("ACCOUNT_EXISTS");
    const u = (await ownerDb().query("SELECT is_guest FROM users WHERE id = $1", [g.id])).rows[0];
    expect(u.is_guest).toBe(true);
    const demo = (await ownerDb().query("SELECT count(*)::int AS n FROM monitors WHERE user_id = $1 AND is_demo AND deleted_at IS NULL", [g.id])).rows[0].n;
    expect(demo).toBeGreaterThan(0);
  });

  it("a signed-in caller who doesn't ask to link just signs in", async () => {
    const owner = await signUp(t.app, "known");
    const { id } = await githubSignIn(uniqueEmail("known-gh"), ghId(), owner.cookie);
    const g = await signInGuest(t.app);
    const b = await begin("github");
    const code = randomUUID();
    fake.githubCode(code, { id, emails: [{ email: uniqueEmail("z"), primary: true, verified: true }] });
    const res = await callback("github", { code, state: b.state }, b.bind);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    expect(verifyAccessToken(t.deps, cookieValue(res, "ka_at")!)?.sub).toBe(owner.id);
    expect((await ownerDb().query("SELECT is_guest FROM users WHERE id = $1", [g.id])).rows[0].is_guest).toBe(true);
  });

  /** "Continue with GitHub" from the sign-in page while a guest: the guest's cookie, no link. */
  async function githubAsGuest(email: string, id: number, cookie: string) {
    const r = await client(t.app).post("/api/v2/auth/oauth/github/start").set("Cookie", cookie).send({});
    expect(r.status).toBe(200);
    const url = new URL(r.body.url);
    const code = randomUUID();
    fake.githubCode(code, { id, emails: [{ email, primary: true, verified: true }] });
    const res = await callback("github", { code, state: url.searchParams.get("state")! }, cookieValue(r, "ka_oauth")!);
    const u = await userByEmail(email);
    if (u) trackUser(u.id);
    return res;
  }
  const guestMonitor = async (g: { id: string }, name = "Mine") =>
    (await ownerDb().query(`INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', $2, 'https://example.com') RETURNING id`,
      [g.id, name])).rows[0].id as string;

  it("a guest continuing with a new GitHub identity becomes the account", async () => {
    const g = await signInGuest(t.app);
    await guestMonitor(g);
    const email = uniqueEmail("guest-continue");
    const res = await githubAsGuest(email, ghId(), g.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    expect((await userByEmail(email)).id).toBe(g.id);
  });

  it("a guest signing into an existing GitHub account brings its monitors", async () => {
    const id = ghId();
    const email = uniqueEmail("gh-owner");
    await githubSignIn(email, id);
    const owner = await userByEmail(email);
    const g = await signInGuest(t.app);
    const mon = await guestMonitor(g);
    const res = await githubAsGuest(uniqueEmail("ignored"), id, g.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    expect(verifyAccessToken(t.deps, cookieValue(res, "ka_at")!)?.sub).toBe(owner.id);
    expect((await ownerDb().query("SELECT user_id FROM monitors WHERE id = $1", [mon])).rows[0].user_id).toBe(owner.id);
    expect((await ownerDb().query("SELECT 1 FROM users WHERE id = $1", [g.id])).rows).toHaveLength(0);
  });

  it("over the limit, a provider sign-in lands on the choice", async () => {
    const id = ghId();
    const email = uniqueEmail("gh-full");
    await githubSignIn(email, id);
    const owner = await userByEmail(email);
    for (let i = 0; i < 20; i++) await guestMonitor({ id: owner.id }, `a${i}`);
    const g = await signInGuest(t.app);
    await guestMonitor(g);
    const res = await githubAsGuest(uniqueEmail("ignored"), id, g.cookie);
    expect(res.headers.location).toBe(`${ORIGIN}/app/keep-monitors`);
    expect((await ownerDb().query("SELECT 1 FROM users WHERE id = $1", [g.id])).rows).toHaveLength(1);
  });

  it("an unconfirmed password account doesn't block a provider sign-in for its address", async () => {
    const email = uniqueEmail("squat");
    const legacy = (await ownerDb().query(`INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`, [email])).rows[0].id;
    trackUser(legacy);
    const { res } = await githubSignIn(email);
    expect(loginError(res)).toBeNull();
    const now = await userByEmail(email);
    expect(now.id).not.toBe(legacy);
    expect(now.email_verified_at).not.toBeNull();
    const old = (await ownerDb().query("SELECT email, pending_email FROM users WHERE id = $1", [legacy])).rows[0];
    expect(old).toEqual({ email: null, pending_email: email });
  });

  it("link needs a session", async () => {
    const r = await client(t.app).post("/api/v2/auth/oauth/github/start").send({ link: true });
    expect(r.status).toBe(401);
  });

  it("returnTo is checked", async () => {
    for (const bad of ["//evil.com", "https://evil.com/app", "/login", "/\\evil.com"]) {
      const r = await client(t.app).post("/api/v2/auth/oauth/github/start").send({ returnTo: bad });
      expect(r.status, bad).toBe(400);
    }
    const email = uniqueEmail("rt");
    const b = await begin("github", undefined, { returnTo: "/app/incidents" });
    const code = randomUUID();
    fake.githubCode(code, { id: ghId(), emails: [{ email, primary: true, verified: true }] });
    const res = await callback("github", { code, state: b.state }, b.bind);
    trackUser((await userByEmail(email)).id);
    expect(res.headers.location).toBe(`${ORIGIN}/app/incidents`);
  });

  it("sign-in methods", async () => {
    const m = await signUp(t.app, "methods");
    const email = uniqueEmail("methods-gh");
    await githubSignIn(email, ghId(), m.cookie);
    const res = await m.c.get("/api/v2/auth/identities").set("Cookie", m.cookie);
    expect(res.status).toBe(200);
    expect(res.body.hasPassword).toBe(true);
    expect(res.body.identities).toEqual([
      expect.objectContaining({ provider: "github", email, createdAt: expect.any(String), lastUsedAt: null }),
    ]);
    const g = await signInGuest(t.app);
    const gr = await g.c.get("/api/v2/auth/identities").set("Cookie", g.cookie);
    expect(gr.status).toBe(403);
    expect(gr.body.error.code).toBe("GUEST_NOT_ALLOWED");
  });

  it("unlink", async () => {
    const m = await signUp(t.app, "unlink");
    await githubSignIn(uniqueEmail("ul"), ghId(), m.cookie);
    const del = await m.c.delete("/api/v2/auth/identities/github").set("Cookie", m.cookie);
    expect(del.status).toBe(204);
    expect(await identities(m.id)).toHaveLength(0);
    const again = await m.c.delete("/api/v2/auth/identities/github").set("Cookie", m.cookie);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("NOT_LINKED");

    const { res } = await githubSignIn(uniqueEmail("only"));
    const only = client(t.app);
    const last = await only.delete("/api/v2/auth/identities/github").set("Cookie", sessionCookies(res));
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("LAST_SIGN_IN_METHOD");
  });

  it("nothing secret is logged", async () => {
    const lines: string[] = [];
    const cap: Logger = {
      info: (m, f) => void lines.push(m + JSON.stringify(f ?? {})),
      warn: (m, f) => void lines.push(m + JSON.stringify(f ?? {})),
      error: (m, f) => void lines.push(m + JSON.stringify(f ?? {})),
    };
    const app = createApp({ ...t.deps, log: cap });
    const start = await request(app).post("/api/v2/auth/oauth/github/start").set("Origin", ORIGIN)
      .set("X-Forwarded-For", "10.9.9.9").send({});
    const url = new URL(start.body.url);
    const bind = cookieValue(start, "ka_oauth")!;
    const code = `code-${randomUUID()}`;
    const email = uniqueEmail("log");
    fake.githubCode(code, { id: ghId(), emails: [{ email, primary: true, verified: true }] });
    const res = await callback("github", { code, state: url.searchParams.get("state")! }, bind, app);
    expect(res.headers.location).toBe(`${ORIGIN}/app`);
    trackUser((await userByEmail(email)).id);
    const verifier = fake.tokenRequests.at(-1)!.body.get("code_verifier")!;
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [code, `gho_${code}`, verifier, bind, GH_CLIENT.secret]) expect(all).not.toContain(secret);
  });
});
