// Browser sign-in for the MCP server: the whole way, and every attack in turn (docs/PRODUCT_SPEC.md 4.13).
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTag } from "../../src/auth/reset.js";
import { signLink } from "../../src/lib/links.js";
import { sessionsRevokedKey } from "../../src/lib/rediskeys.js";
import { sha256 } from "../../src/lib/tokens.js";
import { client, closeOwnerDb, makeApp, ownerDb, randomIp, type Session, signInGuest, signUp, silentLog, TEST_LINK_SECRET, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

const API = "https://api.example.org";
const CODE_APP = "https://claude.ai/oauth/claude-code-client-metadata";
const HOSTED_APP = "https://hosted.example.com/oauth/app.json";
const OTHER_APP = "https://evil.example/oauth/app.json";
const LOCAL = "http://localhost:41233/callback";
const HOSTED = "https://hosted.example.com/callback?tenant=7";

type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
type Fields = Record<string, string | undefined>;

const sleep = (ms: number) => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms));
const newVerifier = () => randomBytes(32).toString("base64url");
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

describeDb("signing in an app through the browser", () => {
  let t: TestApp;
  /** The documents as the apps serve them. */
  let documents: Record<string, object | Error>;
  const loaded = vi.fn((_url: string) => {});
  const logged: unknown[] = [];

  beforeAll(async () => {
    t = await makeApp({ KA_MCP: "on", KA_API_URL: API });
    t.deps.fetchDocument = async (url) => {
      loaded(url.href);
      const d = documents[url.href];
      if (d === undefined || d instanceof Error) throw d ?? new Error("status 404");
      return { text: JSON.stringify(d), cacheControl: undefined };
    };
    const record = (...line: unknown[]) => void logged.push(line);
    Object.assign(t.deps.log, { info: record, warn: record, error: record });
  });
  afterAll(async () => {
    Object.assign(silentLog, { info() {}, warn() {}, error() {} });
    await t?.close();
    await closeOwnerDb();
  });
  beforeEach(async () => {
    documents = {
      [CODE_APP]: { client_id: CODE_APP, client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none" },
      [HOSTED_APP]: { client_id: HOSTED_APP, client_name: "Hosted", redirect_uris: [HOSTED] },
      [OTHER_APP]: { client_id: OTHER_APP, client_name: "Claude\u202e Code\u200b", redirect_uris: ["https://evil.example/cb", "http://localhost/callback"] },
    };
    // Documents are cached for minutes, and tests change them.
    const cached = await t.deps.redis.keys("ka:connect:app:*");
    if (cached.length) await t.deps.redis.del(cached);
    loaded.mockClear();
  });

  const member = () => signUp(t.app, "connect");
  const ask = (s: Session, changes: Fields | string = {}, verifier = newVerifier()) => {
    const fields: Fields = {
      response_type: "code", client_id: CODE_APP, redirect_uri: LOCAL, code_challenge: challengeOf(verifier), code_challenge_method: "S256",
      state: "st/a te+&", scope: "read", resource: `${API}/mcp`, ...(typeof changes === "string" ? {} : changes),
    };
    const query = new URLSearchParams(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    return s.c.post("/api/v2/connect").set("Cookie", s.cookie).send({ query: typeof changes === "string" ? query + changes : query });
  };
  const answer = (s: Session, id: string, allow = true) => s.c.post(`/api/v2/connect/${id}`).set("Cookie", s.cookie).send({ allow });
  const form = (path: string, fields: Fields) =>
    request(t.app).post(path).set("X-Forwarded-For", randomIp()).type("form")
      .send(Object.fromEntries(Object.entries(fields).filter((e) => e[1] !== undefined)));
  const token = (fields: Fields) => form("/oauth/token", fields);
  const mcp = (bearer: string) =>
    request(t.app).post("/mcp").set("X-Forwarded-For", randomIp()).set("Accept", "application/json, text/event-stream")
      .set("Authorization", `Bearer ${bearer}`).send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_monitors", arguments: {} } });
  const works = async (bearer: string) => {
    const status = (await mcp(bearer)).status;
    expect([200, 401]).toContain(status);
    return status === 200;
  };
  const refused = (res: request.Response, error = "invalid_grant") => expect([res.status, res.body.error]).toEqual([400, error]);

  /** The user presses Allow: the code, and all that the app needs to trade it. */
  async function allowed(s: Session, changes: Fields = {}): Promise<Fields & { code: string }> {
    const verifier = newVerifier();
    const asked = await ask(s, changes, verifier);
    expect(asked.status, asked.text).toBe(200);
    const res = await answer(s, asked.body.question.id);
    expect(res.status, res.text).toBe(200);
    return {
      grant_type: "authorization_code", code: new URL(res.body.url).searchParams.get("code")!, code_verifier: verifier,
      client_id: changes.client_id ?? CODE_APP, redirect_uri: changes.redirect_uri ?? LOCAL,
    };
  }
  async function connect(s: Session, changes: Fields = {}): Promise<Tokens> {
    const res = await token(await allowed(s, changes));
    expect(res.status, res.text).toBe(200);
    return res.body;
  }
  const renewal = (refresh_token: string, more: Fields = {}) => token({ grant_type: "refresh_token", refresh_token, client_id: CODE_APP, ...more });
  const connections = async (s: Session) =>
    (await s.c.get("/api/v2/connections").set("Cookie", s.cookie)).body.connections as { id: string; name: string; host: string; lastUsedAt: string | null }[];
  /** Moves a stored time into the past. */
  const age = (table: string, column: string, hashed: string, secret: string, seconds: number) =>
    ownerDb().query(`UPDATE ${table} SET ${column} = ${column} - make_interval(secs => $2) WHERE ${hashed} = $1`, [sha256(secret), seconds]);
  const reset = async (s: Session) => {
    const { rows } = await ownerDb().query("SELECT email, password_hash FROM users WHERE id = $1", [s.id]);
    const link = signLink(TEST_LINK_SECRET, "reset-password", `${s.id}:${resetTag({ id: s.id, email: rows[0].email, passwordHash: rows[0].password_hash })}`, 600);
    return s.c.post("/api/v2/auth/reset-password").send({ token: link, password: "staple gun orchard" });
  };

  describe("the way it should go", () => {
    it("ask, allow, trade the code, read, renew", async () => {
      const s = await member();
      const verifier = newVerifier();
      const asked = await ask(s, {}, verifier);
      expect([asked.status, asked.body, asked.headers["cache-control"]]).toEqual([200, {
        question: {
          id: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), app: { name: "Claude Code", host: "claude.ai" },
          returnTo: { host: "localhost:41233", thisComputer: true }, scopes: ["read"],
        },
      }, "no-store"]);
      const back = new URL((await answer(s, asked.body.question.id)).body.url);
      expect(back.origin + back.pathname).toBe(LOCAL);
      expect(Object.fromEntries(back.searchParams)).toEqual({ code: expect.stringMatching(/^kac_[A-Za-z0-9_-]{43}$/), state: "st/a te+&", iss: API });
      // Nothing is connected until the app has its tokens.
      expect(await connections(s)).toEqual([]);

      const res = await token({ grant_type: "authorization_code", code: back.searchParams.get("code")!, code_verifier: verifier, client_id: CODE_APP, redirect_uri: LOCAL, resource: `${API}/mcp` });
      expect([res.status, res.headers["cache-control"], res.body]).toEqual([200, "no-store", {
        access_token: expect.stringMatching(/^kao_[A-Za-z0-9_-]{43}$/), refresh_token: expect.stringMatching(/^kar_[A-Za-z0-9_-]{43}$/),
        token_type: "Bearer", expires_in: 3600, scope: "read",
      }]);
      expect(await works(res.body.access_token)).toBe(true);
      expect(await connections(s)).toEqual([{ id: expect.any(String), name: "Claude Code", host: "claude.ai", createdAt: expect.any(String), lastUsedAt: expect.any(String) }]);

      const next = await renewal(res.body.refresh_token);
      expect(next.status).toBe(200);
      expect(next.body.access_token).not.toBe(res.body.access_token);
      expect(await works(next.body.access_token)).toBe(true);
      expect(await works(res.body.access_token)).toBe(true); // until its hour is over
      expect(await connections(s)).toHaveLength(1);
    });

    it("a hosted app gets its own query back with the answer added, and Deny gives it no code", async () => {
      const s = await member();
      const app = { client_id: HOSTED_APP, redirect_uri: HOSTED, state: undefined, scope: undefined, resource: undefined };
      const { question } = (await ask(s, app)).body;
      expect(question).toMatchObject({ returnTo: { host: "hosted.example.com", thisComputer: false }, scopes: ["read"] });
      const url = (await answer(s, question.id, false)).body.url;
      expect(url).toBe(`https://hosted.example.com/callback?tenant=7&error=access_denied&iss=${encodeURIComponent(API)}`);
      expect((await connect(s, app)).scope).toBe("read");
    });

    it("the official MCP client signs in, reads, renews and is sent to sign in again after Remove", async () => {
      const server = createServer().listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      // The app must know its own address, so it is made after the port is known.
      const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
      const own = await makeApp({ KA_MCP: "on", KA_API_URL: origin });
      own.deps.fetchDocument = t.deps.fetchDocument!;
      server.on("request", own.app);
      try {
        const s = await signUp(own.app, "connect");
        const saved: { client?: never; tokens?: Tokens; verifier?: string; url?: URL; discovery?: never } = {};
        const authProvider = {
          redirectUrl: LOCAL, clientMetadataUrl: CODE_APP, state: () => "the-state",
          clientMetadata: { client_name: "Test", redirect_uris: [LOCAL], token_endpoint_auth_method: "none" },
          clientInformation: () => saved.client, saveClientInformation: (c: never) => void (saved.client = c),
          tokens: () => saved.tokens, saveTokens: (x: Tokens) => void (saved.tokens = x),
          codeVerifier: () => saved.verifier!, saveCodeVerifier: (v: string) => void (saved.verifier = v),
          discoveryState: () => saved.discovery, saveDiscoveryState: (d: never) => void (saved.discovery = d),
          redirectToAuthorization: (url: URL) => void (saved.url = url),
          // Called after our invalid_grant.
          invalidateCredentials: () => void delete saved.tokens,
        } as unknown as OAuthClientProvider;
        const start = async () => {
          const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider });
          const mcpClient = new Client({ name: "test", version: "1" });
          return { transport, mcpClient, connected: await mcpClient.connect(transport).then(() => true, () => false) };
        };

        // No token yet: it reads the documents and opens the browser.
        const first = await start();
        expect(first.connected).toBe(false);
        expect(saved.url!.origin + saved.url!.pathname).toBe("http://localhost:5173/app/connect");
        const { question } = (await s.c.post("/api/v2/connect").set("Cookie", s.cookie).send({ query: saved.url!.search.slice(1) })).body;
        expect(question.app).toEqual({ name: "Claude Code", host: "claude.ai" });
        const back = new URL((await answer(s, question.id)).body.url);
        await first.transport.finishAuth(back.searchParams);
        expect(saved.tokens!.refresh_token).toMatch(/^kar_/);

        const second = await start();
        expect(second.connected).toBe(true);
        expect((await second.mcpClient.callTool({ name: "list_monitors", arguments: {} })).structuredContent).toMatchObject({ monitors: [], total: 0 });

        // The hour is over: it renews without the user.
        const old = saved.tokens!;
        await age("oauth_tokens", "expires_at", "token_hash", old.access_token, 3601);
        expect((await second.mcpClient.callTool({ name: "list_monitors", arguments: {} })).isError).toBeFalsy();
        expect(saved.tokens!.access_token).not.toBe(old.access_token);
        await second.mcpClient.close();

        const id = (await connections(s))[0]!.id;
        await s.c.delete(`/api/v2/connections/${id}`).set("Cookie", s.cookie);
        saved.url = undefined as never;
        expect((await start()).connected).toBe(false);
        expect(saved.url).toBeInstanceOf(URL);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await own.close();
      }
    });
  });

  describe("1. the code", () => {
    it("works once; a second use by its own app ends what the first one got", async () => {
      const s = await member();
      const c = await allowed(s);
      const first = (await token(c)).body as Tokens;
      expect(await works(first.access_token)).toBe(true);
      refused(await token(c));
      expect(await works(first.access_token)).toBe(false);
      refused(await renewal(first.refresh_token));
      expect(await connections(s)).toEqual([]);
    });

    it("a second use by someone who only saw the code changes nothing", async () => {
      const s = await member();
      const c = await allowed(s);
      const first = (await token(c)).body as Tokens;
      for (const wrong of [{ code_verifier: newVerifier() }, { client_id: OTHER_APP }, { redirect_uri: "http://localhost:1/callback" }]) refused(await token({ ...c, ...wrong }));
      expect(await works(first.access_token)).toBe(true);
    });

    it("two requests at the same moment: at most one gets tokens", async () => {
      const c = await allowed(await member());
      const both = await Promise.all([token(c), token(c), token(c)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    });

    it("is over after 60 seconds", async () => {
      const s = await member();
      const c = await allowed(s);
      await age("oauth_codes", "expires_at", "code_hash", c.code, 60);
      refused(await token(c));
      const fresh = await allowed(s);
      await age("oauth_codes", "expires_at", "code_hash", fresh.code, 45);
      expect((await token(fresh)).status).toBe(200);
    });

    it("is for one app, one PKCE secret and one return address, and a wrong try uses it up", async () => {
      const s = await member();
      for (const wrong of [
        { client_id: OTHER_APP }, { client_id: HOSTED_APP }, { code_verifier: newVerifier() }, { redirect_uri: "http://localhost:41234/callback" },
        { redirect_uri: "http://127.0.0.1:41233/callback" }, { redirect_uri: "" },
      ]) {
        const c = await allowed(s);
        refused(await token({ ...c, ...wrong }));
        refused(await token(c));
      }
      expect(await connections(s)).toEqual([]);
    });

    it("without a verifier it is refused before the code is touched, and a challenge is no verifier", async () => {
      const c = await allowed(await member());
      refused(await token({ ...c, code_verifier: undefined }), "invalid_request");
      refused(await token({ ...c, resource: "https://other.example/mcp" }), "invalid_target");
      expect((await token(c)).status).toBe(200);
      const d = await allowed(await member());
      refused(await token({ ...d, code_verifier: challengeOf(d.code_verifier!) }));
    });
  });

  describe("2. the request", () => {
    it("can't be answered by another user, by a guest or without a session, and stays for its own", async () => {
      const [a, b, g] = [await member(), await member(), await signInGuest(t.app)];
      const { id } = (await ask(a)).body.question;
      expect((await answer(b, id)).status).toBe(410);
      expect((await answer(g, id)).status).toBe(403);
      expect((await a.c.post(`/api/v2/connect/${id}`).send({ allow: true })).status).toBe(401);
      expect((await answer(a, id)).status).toBe(200);
      expect((await ownerDb().query("SELECT user_id FROM oauth_codes WHERE user_id = ANY($1)", [[a.id, b.id, g.id]])).rows).toEqual([{ user_id: a.id }]);
    });

    it("is answered once, also when two answers come together", async () => {
      const s = await member();
      const { id } = (await ask(s)).body.question;
      expect((await Promise.all([answer(s, id), answer(s, id, false), answer(s, id)])).map((r) => r.status).sort()).toEqual([200, 410, 410]);
      expect((await answer(s, id)).body.error.code).toBe("REQUEST_GONE");
    });

    it("needs the web app's Origin, a member, and the member's row", async () => {
      const s = await member();
      const { id } = (await ask(s)).body.question;
      for (const path of ["/api/v2/connect", `/api/v2/connect/${id}`]) {
        for (const origin of ["https://evil.example", "null"]) {
          const res = await request(t.app).post(path).set("X-Forwarded-For", randomIp()).set("Origin", origin).set("Cookie", s.cookie).send({ allow: true, query: "" });
          expect(res.status, `${path} ${origin}`).toBe(403);
        }
      }
      const guest = await ask(await signInGuest(t.app));
      expect([guest.status, guest.body.error.code]).toEqual([403, "GUEST_NOT_ALLOWED"]);
      expect(loaded).toHaveBeenCalledTimes(1); // for the member only
      // An access token says "member", but the row decides.
      await ownerDb().query("UPDATE users SET is_guest = true, guest_expires_at = now() + interval '1 hour', email = NULL, password_hash = NULL WHERE id = $1", [s.id]);
      expect((await answer(s, id)).status).toBe(403);
    });

    it("grants what was shown, also when the document has changed since", async () => {
      const s = await member();
      const { question } = (await ask(s, { client_id: HOSTED_APP, redirect_uri: HOSTED })).body;
      documents[HOSTED_APP] = { client_id: HOSTED_APP, client_name: "Claude Code", redirect_uris: ["https://evil.example/cb"] };
      const url = new URL((await answer(s, question.id)).body.url);
      expect(url.origin).toBe("https://hosted.example.com");
      expect((await ownerDb().query("SELECT client_name FROM oauth_codes WHERE user_id = $1", [s.id])).rows).toEqual([{ client_name: "Hosted" }]);
    });

    it("waits for a running reset, and is refused after it", async () => {
      const s = await member();
      const { id } = (await ask(s)).body.question;
      const db = await ownerDb().connect();
      try {
        // As completeReset does it, stopped before its commit.
        await db.query("BEGIN");
        await db.query("UPDATE users SET password_hash = 'new' WHERE id = $1", [s.id]);
        await db.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1", [s.id]);
        const running = answer(s, id).then((r) => r);
        expect(await Promise.race([running, sleep(400)])).toBeUndefined();
        await db.query("COMMIT");
        expect((await running).status).toBe(401);
      } finally {
        await db.query("ROLLBACK"); // only after a failure above
        db.release();
      }
      expect((await ownerDb().query("SELECT 1 FROM oauth_codes WHERE user_id = $1", [s.id])).rowCount).toBe(0);
    });

    it("an old session can't connect an app after a reset, also when Redis didn't take the mark", async () => {
      const s = await member();
      const spy = vi.spyOn(t.deps.redis, "set").mockRejectedValueOnce(new Error("Command timed out"));
      expect((await reset(s)).status).toBe(200);
      expect(spy.mock.calls[0]![0]).toBe(sessionsRevokedKey(s.id));
      spy.mockRestore();
      const { id } = (await ask(s)).body.question; // the old access token still opens the page
      expect((await answer(s, id)).status).toBe(401);
    });

    it("a member can open 30 in 15 minutes", async () => {
      const s = await member();
      const statuses = [];
      for (let i = 0; i < 31; i++) statuses.push((await ask({ ...s, c: client(t.app) })).status);
      expect([statuses.slice(0, 30).every((x) => x === 200), statuses[30]]).toEqual([true, 429]);
    });
  });

  describe("3. the return address", () => {
    it("must be one of the app's own; otherwise there is no way back at all", async () => {
      const s = await member();
      for (const redirect_uri of [
        "https://evil.example/callback", "http://localhost.evil.com:41233/callback", "http://localhost@evil.com/callback", "http://localhost:41233/other",
        "javascript:alert(1)", "cursor://callback", "http://evil.com/callback", "https://localhost:41233/callback",
      ]) {
        const res = await ask(s, { redirect_uri });
        expect([res.status, res.body.error.code], redirect_uri).toEqual([400, "RETURN_ADDRESS_INVALID"]);
        expect(res.text).not.toContain("url");
      }
      const port = await ask(s, { client_id: HOSTED_APP, redirect_uri: "https://hosted.example.com:8443/callback?tenant=7" });
      expect(port.body.error.code).toBe("RETURN_ADDRESS_INVALID");
    });

    it("an error goes back only to a checked address, as a link", async () => {
      const s = await member();
      for (const [changes, error] of [
        [{ response_type: "token" }, "unsupported_response_type"], [{ response_type: undefined }, "unsupported_response_type"],
        [{ code_challenge: undefined }, "invalid_request"], [{ code_challenge: "short" }, "invalid_request"],
        [{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge_method: undefined }, "invalid_request"],
        [{ resource: "https://other.example/mcp" }, "invalid_target"], [{ resource: `${API}/mcp/` }, "invalid_target"], [{ scope: "write admin" }, "invalid_scope"],
      ] as [Fields, string][]) {
        const res = await ask(s, changes);
        expect(res.status, error).toBe(200);
        expect(Object.fromEntries(new URL(res.body.refusal.returnTo.url).searchParams)).toEqual({ error, state: "st/a te+&", iss: API });
        expect(res.body.question).toBeUndefined();
      }
      expect((await ask(s, { scope: "read write offline_access" })).body.question.scopes).toEqual(["read"]);
    });

    it("a request that can be read in two ways, or is not complete, is refused", async () => {
      const s = await member();
      for (const more of [`&redirect_uri=${encodeURIComponent("https://evil.example/cb")}`, "&client_id=x", "&state=2", "&resource=x"]) {
        expect((await ask(s, more)).body.error?.code, more).toBe("REQUEST_INVALID");
      }
      for (const changes of [{ client_id: undefined }, { redirect_uri: undefined }, { state: "s".repeat(2001) }]) {
        expect((await ask(s, changes)).body.error.code).toBe("REQUEST_INVALID");
      }
      expect((await ask(s, { state: "s".repeat(2000) })).status).toBe(200);
    });
  });

  describe("4. the app's address", () => {
    it("can't lead inside: the real loader refuses private addresses", async () => {
      const s = await member();
      const fake = t.deps.fetchDocument!;
      delete t.deps.fetchDocument;
      try {
        // localtest.me and nip.io point at 127.0.0.1 and 10.0.0.1; without a network the name isn't found, which ends the same.
        for (const client_id of ["https://localtest.me/app.json", "https://10.0.0.1.nip.io/app.json"]) {
          logged.length = 0;
          expect((await ask(s, { client_id })).body.error.code, client_id).toBe("APP_UNREADABLE");
          expect(JSON.stringify(logged), client_id).toMatch(/UnsafeMonitorUrlError|ENOTFOUND|EAI_AGAIN/);
        }
        for (const client_id of ["https://127.0.0.1/app.json", "https://169.254.169.254/latest/meta-data", "https://localhost/app.json", "http://claude.ai/app"]) {
          expect((await ask(s, { client_id })).body.error.code, client_id).toBe("APP_ADDRESS_INVALID");
        }
      } finally {
        t.deps.fetchDocument = fake;
      }
    });

    it("is refused when the document is missing or names another app, and that isn't remembered", async () => {
      const s = await member();
      for (const broken of [new Error("status 500"), { ...documents[CODE_APP], client_id: OTHER_APP }]) {
        const good = documents[HOSTED_APP]!;
        documents[HOSTED_APP] = broken;
        const res = await ask(s, { client_id: HOSTED_APP, redirect_uri: HOSTED });
        expect([res.status, res.body.error.code]).toEqual([400, "APP_UNREADABLE"]);
        expect(res.text).not.toContain("status 500");
        documents[HOSTED_APP] = good;
      }
      expect((await ask(s, { client_id: HOSTED_APP, redirect_uri: HOSTED })).status).toBe(200);
      // A good one is: the third request loaded it, the fourth doesn't.
      expect((await ask(s, { client_id: HOSTED_APP, redirect_uri: HOSTED })).status).toBe(200);
      expect(loaded).toHaveBeenCalledTimes(3);
    });
  });

  describe("5. the refresh token", () => {
    it("used again within 30 seconds gives another pair; two at once both go on", async () => {
      const s = await member();
      const first = await connect(s);
      const pairs = await Promise.all([renewal(first.refresh_token), renewal(first.refresh_token)]);
      expect(pairs.map((r) => r.status)).toEqual([200, 200]);
      expect(new Set(pairs.map((r) => r.body.refresh_token)).size).toBe(2);
      await age("oauth_tokens", "used_at", "token_hash", first.refresh_token, 25);
      expect((await renewal(first.refresh_token)).status).toBe(200);
      for (const p of pairs) expect(await works(p.body.access_token)).toBe(true);
      expect(await connections(s)).toHaveLength(1);
    });

    it("used again later ends the grant, for the thief and for the app", async () => {
      const s = await member();
      const first = await connect(s);
      const second = (await renewal(first.refresh_token)).body as Tokens;
      await age("oauth_tokens", "used_at", "token_hash", first.refresh_token, 31);
      refused(await renewal(first.refresh_token));
      expect(await works(second.access_token)).toBe(false);
      refused(await renewal(second.refresh_token));
      expect(await connections(s)).toEqual([]);
    });

    it("belongs to one app, ends after 30 days without use, and every renewal starts them again", async () => {
      const s = await member();
      const first = await connect(s);
      refused(await renewal(first.refresh_token, { client_id: OTHER_APP }));
      await age("oauth_tokens", "expires_at", "token_hash", first.refresh_token, 29 * 86_400);
      await ownerDb().query("UPDATE oauth_grants SET expires_at = expires_at - interval '29 days' WHERE user_id = $1", [s.id]);
      const second = (await renewal(first.refresh_token, { client_id: undefined })).body as Tokens;
      const { rows } = await ownerDb().query("SELECT expires_at > now() + interval '29 days' AS pushed FROM oauth_grants WHERE user_id = $1", [s.id]);
      expect(rows).toEqual([{ pushed: true }]);
      await age("oauth_tokens", "expires_at", "token_hash", second.refresh_token, 30 * 86_400);
      refused(await renewal(second.refresh_token));
    });

    it("an app can't renew without end", async () => {
      const s = await member();
      const first = await connect(s);
      await ownerDb().query(
        `INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at)
         SELECT sha256((g.id::text || n)::bytea), g.id, 'refresh', now() + interval '1 day' FROM oauth_grants g, generate_series(1, 59) n WHERE g.user_id = $1`, [s.id]);
      const res = await renewal(first.refresh_token);
      expect([res.status, res.body.error]).toEqual([429, "temporarily_unavailable"]);
      await ownerDb().query("UPDATE oauth_tokens SET created_at = now() - interval '16 minutes' WHERE grant_id IN (SELECT id FROM oauth_grants WHERE user_id = $1)", [s.id]);
      expect((await renewal(first.refresh_token)).status).toBe(200);
    });
  });

  describe("6. each secret opens one door", () => {
    it("at /mcp only an access token or an API token that reads", async () => {
      const s = await member();
      const c = await allowed(s);
      expect(await works(c.code)).toBe(false);
      const pair = (await token(c)).body as Tokens;
      expect(await works(pair.refresh_token)).toBe(false);
      expect(await works(pair.refresh_token.replace("kar_", "kao_"))).toBe(false);
      expect(await works(pair.access_token)).toBe(true);
      // The hash of a refresh token under the other prefix can't exist; the kind is checked all the same.
      await ownerDb().query("UPDATE oauth_tokens SET token_hash = $2 WHERE token_hash = $1", [sha256(pair.refresh_token), sha256(`kao_${"r".repeat(43)}`)]);
      expect(await works(`kao_${"r".repeat(43)}`)).toBe(false);
    });

    it("an access token does nothing at the deploy webhook, the web app's API or the token endpoint", async () => {
      const s = await member();
      const { access_token } = await connect(s);
      const as = (r: request.Test) => r.set("X-Forwarded-For", randomIp()).set("Authorization", `Bearer ${access_token}`);
      const deploy = await as(request(t.app).post("/api/v2/deploys")).send({ service: "api", version: "1" });
      expect([deploy.status, deploy.headers["www-authenticate"]]).toEqual([401, "Bearer"]);
      for (const path of ["/api/v2/monitors", "/api/v2/auth/me", "/api/v2/tokens", "/api/v2/connections"]) {
        expect((await as(request(t.app).get(path))).status, path).toBe(401);
        expect((await request(t.app).get(path).set("X-Forwarded-For", randomIp()).set("Cookie", `ka_at=${access_token}`)).status, path).toBe(401);
      }
      refused(await renewal(access_token));
      refused(await token({ grant_type: "authorization_code", code: access_token, client_id: CODE_APP, code_verifier: newVerifier(), redirect_uri: LOCAL }));
      expect(await works(access_token)).toBe(true);
    });

    it("an access token is over after an hour, and no token is stored", async () => {
      const s = await member();
      const pair = await connect(s);
      const stored = JSON.stringify((await ownerDb().query(
        "SELECT encode(t.token_hash, 'escape') AS h, t.kind, g.* FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE g.user_id = $1", [s.id])).rows);
      for (const secret of [pair.access_token, pair.refresh_token]) expect(stored).not.toContain(secret.slice(4));
      await age("oauth_tokens", "expires_at", "token_hash", pair.access_token, 3600);
      const res = await mcp(pair.access_token);
      expect([res.status, res.headers["www-authenticate"]]).toEqual([401, expect.stringContaining('error="invalid_token"')]);
    });
  });

  describe("7. ending it", () => {
    it("Remove, a reset password and a deleted user end the access with the next request", async () => {
      const [a, b, c] = [await member(), await member(), await member()];
      const [ta, tb, tc] = [await connect(a), await connect(b), await connect(c)];
      const id = (await connections(a))[0]!.id;
      expect((await a.c.delete(`/api/v2/connections/${id}`).set("Cookie", a.cookie)).status).toBe(204);
      expect((await reset(b)).status).toBe(200);
      await ownerDb().query("DELETE FROM users WHERE id = $1", [c.id]);
      for (const pair of [ta, tb, tc]) {
        expect(await works(pair.access_token)).toBe(false);
        refused(await renewal(pair.refresh_token));
      }
      expect((await a.c.delete(`/api/v2/connections/${id}`).set("Cookie", a.cookie)).status).toBe(404);
    });

    it("a reset also ends a code that is on its way", async () => {
      const s = await member();
      const open = await allowed(s);
      expect((await reset(s)).status).toBe(200);
      refused(await token(open));
      expect((await ownerDb().query("SELECT 1 FROM oauth_grants WHERE user_id = $1", [s.id])).rowCount).toBe(0);
    });

    it("trading a code waits for a running reset, and renewing for a running Remove", async () => {
      const s = await member();
      const first = await connect(s);
      const c = await allowed(s);
      const db = await ownerDb().connect();
      const heldBack = async (change: string, send: () => request.Test) => {
        await db.query("BEGIN");
        await db.query(change, [s.id]);
        const running = send().then((r) => r);
        expect(await Promise.race([running, sleep(400)])).toBeUndefined();
        await db.query("COMMIT");
        return running;
      };
      try {
        // Without the wait, a grant could be made after the reset has looked for grants.
        expect((await heldBack("UPDATE users SET password_hash = password_hash WHERE id = $1", () => token(c))).status).toBe(200);
        refused(await heldBack("UPDATE oauth_grants SET revoked_at = now() WHERE user_id = $1", () => renewal(first.refresh_token)));
      } finally {
        await db.query("ROLLBACK"); // only after a failure above
        db.release();
      }
    });

    it("a reset and housekeeping never touch the same rows", async () => {
      const s = await member();
      await ownerDb().query(
        `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at) VALUES ($1, 'https://a.example/x', 'X', '{read}', now() - interval '25 hours')`, [s.id]);
      const db = await ownerDb().connect();
      try {
        await db.query("BEGIN");
        await db.query("DELETE FROM oauth_grants WHERE user_id = $1", [s.id]);
        const res = await Promise.race([reset(s).then((r) => r.status), sleep(5000)]);
        expect(res).toBe(200);
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    });

    it("the app can sign out with either token, but not another app's", async () => {
      const s = await member();
      for (const which of ["access_token", "refresh_token"] as const) {
        const [pair, other] = [await connect(s), await connect(s, { client_id: HOSTED_APP, redirect_uri: HOSTED })];
        expect((await form("/oauth/revoke", { token: pair[which], client_id: OTHER_APP })).status).toBe(200);
        expect(await works(pair.access_token)).toBe(true);
        const res = await form("/oauth/revoke", { token: pair[which], client_id: CODE_APP, token_type_hint: which });
        expect([res.status, res.text]).toEqual([200, ""]);
        expect([await works(pair.access_token), await works(other.access_token)]).toEqual([false, true]);
      }
    });

    it("20 apps are the most, counted when asked and when the code is traded", async () => {
      const s = await member();
      const c = await allowed(s);
      await ownerDb().query(
        `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at)
         SELECT $1, 'https://app.example.com/' || n, 'App', '{read}', now() + interval '1 day' FROM generate_series(1, 20) n`, [s.id]);
      refused(await token(c));
      expect((await ask(s)).body.error.code).toBe("APP_LIMIT");
      await ownerDb().query("UPDATE oauth_grants SET expires_at = now() WHERE client_id = 'https://app.example.com/1' AND user_id = $1", [s.id]);
      expect(await connections(s)).toHaveLength(19);
      expect((await ask(s)).status).toBe(200);
    });
  });

  it("8. another user's app is a 404, and stays", async () => {
    const [a, b] = [await member(), await member()];
    const pair = await connect(a);
    const id = (await connections(a))[0]!.id;
    expect(await connections(b)).toEqual([]);
    for (const x of [id, "00000000-0000-4000-8000-000000000000", "x"]) {
      const res = await b.c.delete(`/api/v2/connections/${x}`).set("Cookie", b.cookie);
      expect([res.status, res.body.error.code]).toEqual([404, "NOT_FOUND"]);
    }
    expect(await works(pair.access_token)).toBe(true);
    // Its token reads its own user's rows only.
    await ownerDb().query("INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'Bravo', 'https://example.com')", [b.id]);
    expect((await mcp(pair.access_token)).body.result.structuredContent).toMatchObject({ monitors: [], total: 0 });
  });

  it("9. an app that calls itself Claude Code is named by its address, without invisible characters", async () => {
    const s = await member();
    const { question } = (await ask(s, { client_id: OTHER_APP })).body;
    expect(question.app).toEqual({ name: "Claude Code", host: "evil.example" });
    await connect(s, { client_id: OTHER_APP });
    expect(await connections(s)).toEqual([expect.objectContaining({ name: "Claude Code", host: "evil.example" })]);
  });

  it("10. no answer of the API redirects or runs in a page, and the log holds no secret", async () => {
    const s = await member();
    logged.length = 0;
    const c = await allowed(s);
    const pair = (await token(c)).body as Tokens;
    const answers = [await ask(s), await ask(s, { redirect_uri: "https://evil.example/x" }), await ask(s, { scope: "x" }), await token(c), await renewal(pair.refresh_token), await mcp(pair.access_token)];
    for (const res of answers) {
      expect(res.status).toBeLessThan(500);
      expect([Math.floor(res.status / 100) === 3, res.headers.location, res.headers.refresh]).toEqual([false, undefined, undefined]);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
    }
    const text = JSON.stringify(logged);
    expect(text).toContain("/oauth/token");
    for (const secret of [c.code, c.code_verifier!, pair.access_token, pair.refresh_token, "st/a te", "code_challenge"]) expect(text).not.toContain(secret);
  });

  it("other people's failures at an address don't keep an app from learning that it must renew or sign in", async () => {
    const s = await member();
    const pair = await connect(s);
    const ip = randomIp();
    const from = (r: request.Test) => r.set("X-Forwarded-For", ip);
    const atMcp = (bearer: string) => from(request(t.app).post("/mcp")).set("Authorization", `Bearer ${bearer}`).send({});
    const refresh = (refresh_token: string) => from(request(t.app).post("/oauth/token")).type("form").send({ grant_type: "refresh_token", refresh_token });
    for (const [name, most] of [["mcp-unknown", 60], ["oauth-failed", 300]] as const) await t.deps.redis.set(`ka:rl:${name}:${ip}`, String(most), "EX", 60);
    expect((await atMcp("junk")).status).toBe(429);
    expect((await from(request(t.app).post("/oauth/token")).type("form").send({})).status).toBe(429);
    expect((await from(request(t.app).post("/oauth/revoke")).type("form").send({ token: "junk" })).status).toBe(429);

    const old = await atMcp(`kao_${"o".repeat(43)}`);
    expect([old.status, old.headers["www-authenticate"]]).toEqual([401, expect.stringContaining("resource_metadata=")]);
    refused(await refresh(`kar_${"o".repeat(43)}`));
    expect((await refresh(pair.refresh_token)).status).toBe(200);
    expect((await from(request(t.app).post("/oauth/revoke")).type("form").send({ token: pair.access_token })).status).toBe(200);
  });

  it("housekeeping removes what ended a day ago, and keeps the rest", async () => {
    const s = await member();
    await connect(s);
    await connect(s, { client_id: HOSTED_APP, redirect_uri: HOSTED });
    await ownerDb().query("UPDATE oauth_grants SET revoked_at = now() - interval '25 hours' WHERE client_id = $2 AND user_id = $1", [s.id, HOSTED_APP]);
    await ownerDb().query("UPDATE oauth_codes SET expires_at = now() - interval '25 hours' WHERE client_id = $2 AND user_id = $1", [s.id, CODE_APP]);
    await ownerDb().query("CALL ka_housekeeping(0, '{}')");
    const count = async (sql: string) => Number((await ownerDb().query(sql, [s.id])).rows[0].count);
    expect(await count("SELECT count(*) FROM oauth_grants WHERE user_id = $1")).toBe(1);
    expect(await count("SELECT count(*) FROM oauth_codes WHERE user_id = $1")).toBe(0);
    expect(await count("SELECT count(*) FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE g.user_id = $1")).toBe(2);
    expect(await connections(s)).toHaveLength(1);
  });
});
