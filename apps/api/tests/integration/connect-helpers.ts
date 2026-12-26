// What the tests of the browser sign-in share: an app that asks, a user who answers, and the app trading its code.
import { createHash, randomBytes } from "node:crypto";
import request from "supertest";
import { expect } from "vitest";
import { randomIp, type Session, type TestApp } from "./helpers.js";

export const API = "https://api.example.org";
export const CODE_APP = "https://claude.ai/oauth/claude-code-client-metadata";
export const LOCAL = "http://localhost:41233/callback";
export const CODE_DOCUMENT = {
  client_id: CODE_APP, client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none",
};

export type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
export type Fields = Record<string, string | undefined>;
export type Answer = { allow?: unknown; access?: unknown; monitors?: unknown; [field: string]: unknown };
export type ConnectionView = {
  id: string; name: string; host: string | null; returnHost: string | null; access: string; monitors: { id: string; name: string }[] | null;
  createdAt: string; lastUsedAt: string | null;
};

export const newVerifier = () => randomBytes(32).toString("base64url");
export const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

const present = (fields: Fields) => Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined);

/** `t` is a function because the app is made in beforeAll. */
export function connectSteps(t: () => TestApp) {
  /** The page opens an app's request. A string is added to the query as it is. */
  const ask = (s: Session, changes: Fields | string = {}, verifier = newVerifier()) => {
    const fields: Fields = {
      response_type: "code", client_id: CODE_APP, redirect_uri: LOCAL, code_challenge: challengeOf(verifier), code_challenge_method: "S256",
      state: "st/a te+&", scope: "read", resource: `${API}/mcp`, ...(typeof changes === "string" ? {} : changes),
    };
    const query = new URLSearchParams(present(fields)).toString();
    return s.c.post("/api/v2/connect").set("Cookie", s.cookie).send({ query: typeof changes === "string" ? query + changes : query });
  };
  const answer = (s: Session, id: string, allow = true, more: Answer = {}) =>
    s.c.post(`/api/v2/connect/${id}`).set("Cookie", s.cookie).send({ allow, ...more });
  const form = (path: string, fields: Fields) =>
    request(t().app).post(path).set("X-Forwarded-For", randomIp()).type("form").send(Object.fromEntries(present(fields)));
  const token = (fields: Fields) => form("/oauth/token", fields);
  const renewal = (refresh_token: string, more: Fields = {}) => token({ grant_type: "refresh_token", refresh_token, client_id: CODE_APP, ...more });
  const mcp = (bearer: string) =>
    request(t().app).post("/mcp").set("X-Forwarded-For", randomIp()).set("Accept", "application/json, text/event-stream")
      .set("Authorization", `Bearer ${bearer}`).send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_monitors", arguments: {} } });
  const works = async (bearer: string) => {
    const status = (await mcp(bearer)).status;
    expect([200, 401]).toContain(status);
    return status === 200;
  };
  const refused = (res: request.Response, error = "invalid_grant") => expect([res.status, res.body.error]).toEqual([400, error]);

  /** The user presses Allow: the code, and all that the app needs to trade it. */
  async function allowed(s: Session, changes: Fields = {}, choice: Answer = {}): Promise<Fields & { code: string }> {
    const verifier = newVerifier();
    const asked = await ask(s, changes, verifier);
    expect(asked.status, asked.text).toBe(200);
    const res = await answer(s, asked.body.question.id, true, choice);
    expect(res.status, res.text).toBe(200);
    return {
      grant_type: "authorization_code", code: new URL(res.body.url).searchParams.get("code")!, code_verifier: verifier,
      client_id: changes.client_id ?? CODE_APP, redirect_uri: changes.redirect_uri ?? LOCAL,
    };
  }
  async function connect(s: Session, changes: Fields = {}, choice: Answer = {}): Promise<Tokens> {
    const res = await token(await allowed(s, changes, choice));
    expect(res.status, res.text).toBe(200);
    return res.body;
  }
  const connections = async (s: Session) =>
    (await s.c.get("/api/v2/connections").set("Cookie", s.cookie)).body.connections as ConnectionView[];
  return { ask, answer, form, token, renewal, mcp, works, refused, allowed, connect, connections };
}
