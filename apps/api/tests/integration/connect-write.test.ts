// What the user can choose on the Allow page, that it never grows, and apps that register (docs/PRODUCT_SPEC.md 4.13).
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { REGISTERED } from "../../src/connect/access.js";
import { findAccessToken } from "../../src/connect/tokens.js";
import { findApiToken } from "../../src/deploys/tokens.js";
import { connectKey } from "../../src/lib/rediskeys.js";
import { randomToken, sha256 } from "../../src/lib/tokens.js";
import { type Answer, API, CODE_APP, CODE_DOCUMENT, connectSteps, type Fields, LOCAL } from "./connect-helpers.js";
import { client, closeOwnerDb, makeApp, ownerDb, randomIp, type Session, signUp, type TestApp } from "./helpers.js";
import { describeDb } from "./setup.js";

describeDb("access and monitors", () => {
  let t: TestApp;
  let off: TestApp;
  const fetchDocument = async () => ({ text: JSON.stringify(CODE_DOCUMENT), cacheControl: undefined });

  beforeAll(async () => {
    t = await makeApp({ KA_MCP: "on", KA_API_URL: API, KA_MCP_WRITE: "on", KA_MCP_REGISTRATION: "on" });
    off = await makeApp({ KA_MCP: "on", KA_API_URL: API });
    for (const app of [t, off]) app.deps.fetchDocument = fetchDocument;
  });
  afterAll(async () => {
    await t?.close();
    await off?.close();
    await closeOwnerDb();
  });

  const { ask, answer, token, form, renewal, works, refused, allowed, connect, connections } = connectSteps(() => t);
  const member = () => signUp(t.app, "write");
  const addMonitor = async (s: Session, name: string, target = "https://example.com"): Promise<string> =>
    (await ownerDb().query("INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', $2, $3) RETURNING id", [s.id, name, target])).rows[0].id;
  const drop = (id: string) => ownerDb().query("UPDATE monitors SET deleted_at = now() WHERE id = $1", [id]);
  const grantOf = async (s: Session) =>
    (await ownerDb().query("SELECT access, monitor_ids::text[] AS monitor_ids, scopes FROM oauth_grants WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1", [s.id])).rows[0];
  const connectionOf = async (bearer: string) => (await findAccessToken(t.deps, bearer))?.connection;
  const codes = async (s: Session) => (await ownerDb().query("SELECT 1 FROM oauth_codes WHERE user_id = $1", [s.id])).rowCount;

  describe("connections from before", () => {
    it("a grant and an API token made by the old version read all, renew and can't write", async () => {
      const s = await member();
      const grant = (await ownerDb().query(
        `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at) VALUES ($1, $2, 'Old', '{read}', now() + interval '1 day') RETURNING id`,
        [s.id, CODE_APP])).rows[0].id;
      const [access, refresh, made] = [`kao_${randomToken()}`, `kar_${randomToken()}`, `ka_${randomToken()}`];
      await ownerDb().query(
        `INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES ($1, $3, 'access', now() + interval '1 hour'), ($2, $3, 'refresh', now() + interval '1 day')`,
        [sha256(access), sha256(refresh), grant]);
      await ownerDb().query("INSERT INTO api_tokens (user_id, name, token_prefix, token_hash, scopes) VALUES ($1, 'Old', 'ka_abcd', $2, '{read}')", [s.id, sha256(made)]);
      const limits = { access: "read", monitorIds: null, grantId: grant, appName: "Old", appHost: "claude.ai" };
      expect(await works(access)).toBe(true);
      expect(await connectionOf(access)).toEqual(limits);
      const next = await renewal(refresh);
      expect([next.status, next.body.scope]).toEqual([200, "read"]);
      expect(await connectionOf(next.body.access_token)).toEqual(limits);
      expect(await works(made)).toBe(true);
      expect((await findApiToken(t.deps, made, "read"))!.connection).toBeNull();
    });
  });

  describe("the statements of the version before, on the new tables", () => {
    // Copied from origin/v2, apps/api/src/connect/tokens.ts.
    const FIND = `SELECT g.id, g.user_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > now()
        AND g.revoked_at IS NULL AND 'read'::text = ANY(g.scopes)`;
    const TAKE = `UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id, client_id, client_name, redirect_uri, code_challenge, scopes, grant_id`;
    const GRANT = `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at)
      VALUES ($1::uuid, $2, $3, $4, now() + make_interval(secs => 2592000)) RETURNING id`;
    const CODE = `INSERT INTO oauth_codes (code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, scopes, expires_at)
      VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, now() + make_interval(secs => 60))`;
    const redeem = async (code: string) => {
      const [c] = (await ownerDb().query(TAKE, [sha256(code)])).rows;
      return ownerDb().query(GRANT, [c.user_id, c.client_id, c.client_name, c.scopes]);
    };

    it("trade a code without limits, and fail for one with limits", async () => {
      const s = await member();
      const id = await addMonitor(s, "Shop");
      expect((await redeem((await allowed(s)).code)).rowCount).toBe(1);
      expect(await grantOf(s)).toEqual({ access: "read", monitor_ids: null, scopes: ["read"] });
      for (const choice of [{ access: "write" }, { monitors: [id] }, { access: "write", monitors: [id] }]) {
        const { code } = await allowed(s, {}, choice);
        await expect(redeem(code), JSON.stringify(choice)).rejects.toThrow("oauth_grants_limits");
      }
      expect(await connections(s)).toHaveLength(1);
    });

    it("don't find a connection with limits", async () => {
      const s = await member();
      const id = await addMonitor(s, "Shop");
      const finds = async (choice: Answer) => (await ownerDb().query(FIND, [sha256((await connect(s, {}, choice)).access_token)])).rowCount;
      expect(await finds({})).toBe(1);
      expect(await finds({ access: "read", monitors: "all" })).toBe(1);
      for (const choice of [{ access: "write" }, { monitors: [id] }, { access: "write", monitors: [id] }]) expect(await finds(choice), JSON.stringify(choice)).toBe(0);
    });

    it("make a code that this version trades for reading everything", async () => {
      const s = await member();
      const c = await allowed(s);
      const code = `kac_${randomToken()}`;
      const [old] = (await ownerDb().query("SELECT * FROM oauth_codes WHERE code_hash = $1", [sha256(c.code)])).rows;
      await ownerDb().query(CODE, [sha256(code), s.id, old.client_id, old.client_name, old.redirect_uri, old.code_challenge, ["read"]]);
      const pair = await token({ ...c, code });
      expect([pair.status, pair.body.scope]).toEqual([200, "read"]);
      expect(await connectionOf(pair.body.access_token)).toMatchObject({ access: "read", monitorIds: null });
    });

    it("look for a waiting request under another key", async () => {
      const s = await member();
      const { id } = (await ask(s)).body.question;
      expect(await t.deps.redis.get(`ka:connect:ask:${s.id}:${id}`)).toBeNull();
      expect(await t.deps.redis.get(connectKey(s.id, id))).not.toBeNull();
    });
  });

  describe("the question", () => {
    it("lists the user's own monitors, without query strings, and says whether the app wants to write", async () => {
      const [s, other] = [await member(), await member()];
      const a = await addMonitor(s, "Shop", "https://shop.example.com/health?key=secret#x");
      const b = await addMonitor(s, "Blog");
      await drop(await addMonitor(s, "Gone"));
      await addMonitor(other, "Bravo");
      const res = await ask(s, { scope: "read write" });
      expect(res.body.question).toMatchObject({ scopes: ["read", "write"], choice: { asksToWrite: true, emailConfirmed: true } });
      expect(res.body.question.choice.monitors).toEqual([
        { id: a, name: "Shop", type: "HTTP", target: "https://shop.example.com/health?…" }, { id: b, name: "Blog", type: "HTTP", target: "https://example.com" },
      ]);
      expect(res.text).not.toContain("secret");
      expect((await ask(s, { scope: "write" })).body.question.choice.asksToWrite).toBe(true);
      for (const scope of ["read", undefined]) expect((await ask(s, { scope })).body.question).toMatchObject({ scopes: ["read"], choice: { asksToWrite: false } });
      expect((await ask(s, { scope: "admin" })).body.refusal).toBeDefined();
    });
  });

  describe("the answer", () => {
    it("is reading everything unless the user chose otherwise, whatever the app asked for", async () => {
      const s = await member();
      const pair = await connect(s, { scope: "read write" });
      expect(pair.scope).toBe("read");
      expect(await grantOf(s)).toEqual({ access: "read", monitor_ids: null, scopes: ["read"] });
    });

    it("write and a list are kept, shown in Settings and given to the tools", async () => {
      const s = await member();
      const [a, b] = [await addMonitor(s, "Shop"), await addMonitor(s, "Blog")];
      // The app asked for reading only; the user may still allow more. Twice and in upper case is the same monitor.
      const pair = await connect(s, {}, { access: "write", monitors: [a, b.toUpperCase(), b] });
      expect(pair.scope).toBe("read write");
      expect(await grantOf(s)).toEqual({ access: "write", monitor_ids: [a, b], scopes: ["limited"] });
      expect(await connectionOf(pair.access_token)).toMatchObject({ access: "write", monitorIds: [a, b], appName: "Claude Code", appHost: "claude.ai" });
      expect(await connections(s)).toMatchObject([{ access: "write", returnHost: null, monitors: [{ id: b, name: "Blog" }, { id: a, name: "Shop" }] }]);
      await drop(a);
      expect((await connections(s))[0]!.monitors).toEqual([{ id: b, name: "Blog" }]);
      await drop(b);
      expect((await connections(s))[0]!.monitors).toEqual([]);
      expect((await connectionOf(pair.access_token))!.monitorIds).toEqual([a, b]);
    });

    it("that isn't valid is refused, makes no code and leaves the request open", async () => {
      const [s, other] = [await member(), await member()];
      const own = await addMonitor(s, "Shop");
      const foreign = await addMonitor(other, "Bravo");
      const deleted = await addMonitor(s, "Gone");
      await drop(deleted);
      const { id } = (await ask(s)).body.question;
      const unknown = "00000000-0000-4000-8000-000000000000";
      for (const [more, code] of [
        [{ monitors: [] }, "MONITORS_INVALID"], [{ monitors: [own, foreign] }, "MONITORS_INVALID"], [{ monitors: [deleted] }, "MONITORS_INVALID"],
        [{ monitors: [unknown] }, "MONITORS_INVALID"], [{ access: "write", monitors: [foreign] }, "MONITORS_INVALID"],
        [{ monitors: Array.from({ length: 51 }, (_, i) => unknown.slice(0, -2) + String(i).padStart(2, "0")) }, "MONITORS_INVALID"],
        [{ access: "admin" }, "VALIDATION_FAILED"], [{ access: null }, "VALIDATION_FAILED"], [{ access: ["write"] }, "VALIDATION_FAILED"],
        [{ monitors: "none" }, "VALIDATION_FAILED"], [{ monitors: null }, "VALIDATION_FAILED"], [{ monitors: ["x"] }, "VALIDATION_FAILED"], [{ monitors: own }, "VALIDATION_FAILED"],
        // A limit that isn't understood must not be left out.
        [{ access: "write", monitorIds: [own] }, "VALIDATION_FAILED"], [{ allow: "yes" }, "VALIDATION_FAILED"],
      ] as const) {
        const res = await answer(s, id, true, more);
        expect([res.status, res.body.error?.code], JSON.stringify(more).slice(0, 80)).toEqual([400, code]);
        expect(res.body.error.message).toMatch(/\w/);
      }
      const messages = [];
      for (const m of [foreign, deleted, unknown]) messages.push((await answer(s, id, true, { monitors: [m] })).body.error.message);
      expect(new Set(messages).size).toBe(1);
      expect(await codes(s)).toBe(0);
      expect((await answer(s, id, true, { monitors: [own] })).status).toBe(200);
      expect((await answer(s, id, true, { monitors: [own] })).status).toBe(410);
      expect(await codes(s)).toBe(1);
    });

    it("50 monitors are allowed", async () => {
      const s = await member();
      const { rows } = await ownerDb().query(
        "INSERT INTO monitors (user_id, type, name, target) SELECT $1, 'HTTP', 'M' || n, 'https://example.com' FROM generate_series(1, 50) n RETURNING id", [s.id]);
      await connect(s, {}, { monitors: rows.map((r) => r.id) });
      expect((await grantOf(s)).monitor_ids).toHaveLength(50);
    });

    it("write needs a confirmed address", async () => {
      const s = await member();
      await ownerDb().query("UPDATE users SET email_verified_at = NULL WHERE id = $1", [s.id]);
      const { question } = (await ask(s)).body;
      expect(question.choice.emailConfirmed).toBe(false);
      const res = await answer(s, question.id, true, { access: "write" });
      expect([res.status, res.body.error.code]).toEqual([400, "EMAIL_REQUIRED"]);
      expect((await answer(s, question.id, true, { access: "read" })).status).toBe(200);
    });

    it("many at the same moment make one code", async () => {
      const s = await member();
      const own = await addMonitor(s, "Shop");
      const { id } = (await ask(s)).body.question;
      const all = await Promise.all([{}, { access: "write" }, { monitors: [own] }, { monitors: [] }, { access: "write", monitors: [own] }].map((more) => answer(s, id, true, more)));
      expect(all.map((r) => r.status).sort()).toEqual([200, 400, 410, 410, 410]);
      expect(await codes(s)).toBe(1);
    });

    it("when the code can't be stored nothing is allowed, and the request is used up", async () => {
      const s = await member();
      const { id } = (await ask(s)).body.question;
      const key = connectKey(s.id, id);
      const waiting = JSON.parse((await t.deps.redis.get(key))!);
      await t.deps.redis.set(key, JSON.stringify({ ...waiting, appHost: "x".repeat(301) }), "EX", 60);
      expect((await answer(s, id)).status).toBe(500);
      expect([(await answer(s, id)).status, await codes(s)]).toEqual([410, 0]);
    });
  });

  describe("never wider", () => {
    it("renewing, a second use of the code and a new monitor change nothing", async () => {
      const s = await member();
      const own = await addMonitor(s, "Shop");
      const c = await allowed(s, {}, { monitors: [own] });
      const first = (await token({ ...c, scope: "read write" })).body;
      expect(first.scope).toBe("read");
      await addMonitor(s, "Later");
      const next = await renewal(first.refresh_token, { scope: "read write", access: "write", monitors: "all" });
      expect([next.status, next.body.scope]).toEqual([200, "read"]);
      expect(await grantOf(s)).toEqual({ access: "read", monitor_ids: [own], scopes: ["limited"] });
      expect(await connectionOf(next.body.access_token)).toMatchObject({ access: "read", monitorIds: [own] });
      refused(await token(c));
      expect(await connectionOf(next.body.access_token)).toBeUndefined();
      expect(await connections(s)).toEqual([]);
    });

    it("a list whose monitors are all gone stays a list", async () => {
      const s = await member();
      const own = await addMonitor(s, "Shop");
      const pair = await connect(s, {}, { monitors: [own] });
      await ownerDb().query("DELETE FROM monitors WHERE id = $1", [own]);
      const next = await renewal(pair.refresh_token);
      expect((await connectionOf(next.body.access_token))!.monitorIds).toEqual([own]);
    });

    it("the database refuses limits that don't fit together", async () => {
      const s = await member();
      const id = await addMonitor(s, "Shop");
      for (const [scopes, access, monitors] of [
        ["{read}", "write", null], ["{read}", "read", [id]], ["{limited}", "read", null], ["{read,write}", "write", null], ["{limited}", "read", []], ["{limited}", "read", [null]],
      ] as const) {
        await expect(ownerDb().query(
          "INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, access, monitor_ids, expires_at) VALUES ($1, 'https://a.example/x', 'X', $2, $3, $4::uuid[], now())",
          [s.id, scopes, access, monitors]), `${scopes} ${access}`).rejects.toThrow("check constraint");
      }
    });
  });

  describe("while KA_MCP_WRITE is off", () => {
    const steps = connectSteps(() => off);
    const at = (s: Session): Session => ({ ...s, c: client(off.app) });

    it("the question is the one of today, and a choice is refused instead of ignored", async () => {
      const s = at(await member());
      const own = await addMonitor(s, "Shop");
      const { question } = (await steps.ask(s, { scope: "read write" })).body;
      expect(question).toEqual({
        id: expect.any(String), app: { name: "Claude Code", host: "claude.ai" }, returnTo: { host: "localhost:41233", thisComputer: true }, scopes: ["read"],
      });
      expect((await steps.ask(s, { scope: "write" })).body.refusal.returnTo.url).toContain("error=invalid_scope");
      for (const more of [{ access: "write" }, { access: "read" }, { monitors: [own] }, { monitors: "all" }]) {
        const res = await steps.answer(s, question.id, true, more);
        expect([res.status, res.body.error.code], JSON.stringify(more)).toEqual([400, "CHOICE_NOT_AVAILABLE"]);
      }
      expect((await steps.answer(s, question.id)).status).toBe(200);
    });

    it("limits chosen before stay in force", async () => {
      const s = await member();
      const own = await addMonitor(s, "Shop");
      const pair = await connect(s, {}, { monitors: [own] });
      const next = await steps.renewal(pair.refresh_token);
      expect((await findAccessToken(off.deps, next.body.access_token))!.connection!.monitorIds).toEqual([own]);
      expect((await steps.connections(at(s)))[0]!.monitors).toEqual([{ id: own, name: "Shop" }]);
    });
  });

  describe("an app that registered", () => {
    const register = async (body: object = { client_name: "Claude", redirect_uris: [LOCAL] }): Promise<string> => {
      const res = await request(t.app).post("/oauth/register").set("X-Forwarded-For", randomIp()).send(body);
      expect(res.status, res.text).toBe(201);
      return res.body.client_id;
    };

    it("asks without a host, and its connection is kept under a hash", async () => {
      const s = await member();
      const load = vi.spyOn(t.deps, "fetchDocument");
      const client_id = await register();
      const used = { client_id, redirect_uri: "http://localhost:50999/callback" };
      const { question } = (await ask(s, used)).body;
      expect(question).toMatchObject({ app: { name: "Claude", host: null }, returnTo: { host: "localhost:50999", thisComputer: true } });
      const pair = await connect(s, used, { access: "write" });
      expect(load).not.toHaveBeenCalled();
      load.mockRestore();
      expect(await connections(s)).toMatchObject([{ name: "Claude", host: null, returnHost: "localhost:50999", access: "write", monitors: null }]);
      expect(await connectionOf(pair.access_token)).toMatchObject({ appName: "Claude", appHost: null });
      const stored = `${REGISTERED}${sha256(client_id).toString("hex")}`;
      expect((await ownerDb().query("SELECT client_id FROM oauth_grants WHERE user_id = $1 UNION ALL SELECT client_id FROM oauth_codes WHERE user_id = $1", [s.id])).rows)
        .toEqual([{ client_id: stored }, { client_id: stored }]);
      // The Settings page of the version before reads it so.
      expect(new URL(stored).host).toBe("");
    });

    it("only that app can trade its code, renew and sign out", async () => {
      const s = await member();
      const [mine, other] = [await register(), await register({ client_name: "Other", redirect_uris: [LOCAL] })];
      for (const wrong of [other, CODE_APP, `${mine}x`]) refused(await token({ ...(await allowed(s, { client_id: mine })), client_id: wrong }));
      const pair = await connect(s, { client_id: mine });
      for (const wrong of [other, CODE_APP]) {
        refused(await renewal(pair.refresh_token, { client_id: wrong }));
        await form("/oauth/revoke", { token: pair.refresh_token, client_id: wrong });
      }
      const next = await renewal(pair.refresh_token, { client_id: mine });
      expect(next.status).toBe(200);
      expect((await form("/oauth/revoke", { token: next.body.refresh_token, client_id: mine })).status).toBe(200);
      expect(await works(next.body.access_token)).toBe(false);
    });

    it("a changed client_id, another return address or doubled parameters get nothing", async () => {
      const s = await member();
      const client_id = await register();
      const code = async (changes: Fields | string) => (await ask(s, changes)).body.error?.code;
      expect(await code({ client_id: `${client_id}x` })).toBe("APP_NOT_REGISTERED");
      expect(await code({ client_id: client_id.replace("kad_", "kad_A") })).toBe("APP_NOT_REGISTERED");
      for (const redirect_uri of ["https://evil.example/cb", "http://localhost:41233/other", "http://127.0.0.1:41233/callback", "http://localhost.evil.com/callback"]) {
        expect(await code({ client_id, redirect_uri }), redirect_uri).toBe("RETURN_ADDRESS_INVALID");
      }
      expect(await code(`&client_id=${client_id}`)).toBe("REQUEST_INVALID");
      expect((await connections(s))).toEqual([]);
    });

    it("can't start while registration is off, but what is connected goes on", async () => {
      const s = await member();
      const client_id = await register();
      const pair = await connect(s, { client_id });
      const steps = connectSteps(() => off);
      expect((await steps.ask({ ...s, c: client(off.app) }, { client_id })).body.error.code).toBe("APP_ADDRESS_INVALID");
      expect((await steps.renewal(pair.refresh_token, { client_id })).status).toBe(200);
    });
  });
});
