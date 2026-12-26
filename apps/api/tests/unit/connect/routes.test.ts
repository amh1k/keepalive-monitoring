// The public documents and the form of /oauth/token, without a database. What tokens do is in tests/integration/connect.test.ts.
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";

const API = "https://api.example.org";
const WEB = "https://app.example.org";
const VERIFIER = "v".repeat(43);

/** The app with a database that must not be asked. */
function setup(mcp = "on") {
  const counts = new Map<string, number>();
  const lines: unknown[] = [];
  const record = (...line: unknown[]) => void lines.push(line);
  const query = vi.fn(async () => []);
  const call = async (command: string, ...args: string[]) => {
    if (command === "SCRIPT") return "sha";
    counts.set(args[2]!, (counts.get(args[2]!) ?? 0) + 1);
    return [counts.get(args[2]!), 60_000];
  };
  const app = createApp({
    config: loadConfig({
      NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
      KA_JWT_SECRET: "x".repeat(32), KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
      KA_WEB_ORIGIN: WEB, KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: WEB, KA_MCP: mcp, KA_API_URL: API,
    }),
    prisma: { $queryRaw: query, $executeRaw: query, $transaction: async () => undefined } as unknown as Deps["prisma"],
    redis: { call } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: record, warn: record, error: record },
  });
  const post = (path: string, fields: Record<string, string> | string) => request(app).post(path).type("form").send(fields);
  return { app, post, counts, lines, query };
}

describe("what an app reads first", () => {
  it("says what /mcp is and where to sign in, whatever Host the request names", async () => {
    const { app } = setup();
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await request(app).get(path).set("Host", "evil.test").set("X-Forwarded-Host", "evil.test");
      expect([res.status, res.body]).toEqual([200, {
        resource: `${API}/mcp`, resource_name: "Keepalive", authorization_servers: [API], scopes_supported: ["read"], bearer_methods_supported: ["header"],
      }]);
    }
    const res = await request(app).get("/.well-known/oauth-authorization-server").set("Host", "evil.test");
    expect(res.body).toEqual({
      issuer: API, authorization_endpoint: `${WEB}/app/connect`, token_endpoint: `${API}/oauth/token`, revocation_endpoint: `${API}/oauth/revoke`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], revocation_endpoint_auth_methods_supported: ["none"], scopes_supported: ["read"],
      client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
  });

  it("nothing of this exists while KA_MCP is off", async () => {
    const { app, post } = setup("");
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/api/v2/connections"]) {
      expect((await request(app).get(path)).status, path).toBe(404);
    }
    expect((await post("/oauth/token", {})).status).toBe(404);
    expect((await post("/oauth/revoke", {})).status).toBe(404);
    expect((await request(app).post("/api/v2/connect").set("Origin", WEB).send({ query: "" })).status).toBe(404);
  });
});

describe("the form of /oauth/token", () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  afterAll(() => quiet.mockRestore());
  const code = { grant_type: "authorization_code", code: `kac_${"c".repeat(43)}`, client_id: "https://app.example.com/a", code_verifier: VERIFIER, redirect_uri: "http://localhost/cb" };

  it("refuses what is wrong with the errors of RFC 6749, before any query", async () => {
    const { post, query } = setup();
    for (const [fields, status, error] of [
      [{}, 400, "unsupported_grant_type"],
      [{ ...code, grant_type: "password" }, 400, "unsupported_grant_type"],
      [{ ...code, code: "" }, 400, "invalid_request"],
      [{ ...code, client_id: "" }, 400, "invalid_request"],
      [{ ...code, code_verifier: "" }, 400, "invalid_request"],
      [{ ...code, code_verifier: "short" }, 400, "invalid_request"],
      [{ ...code, resource: "https://other.example.org/mcp" }, 400, "invalid_target"],
      [{ ...code, client_secret: "x" }, 401, "invalid_client"],
      [{ ...code, client_assertion: "x" }, 401, "invalid_client"],
      [{ grant_type: "refresh_token" }, 400, "invalid_request"],
      [{ grant_type: "refresh_token", refresh_token: "kar_short" }, 400, "invalid_grant"],
      [{ grant_type: "refresh_token", refresh_token: `kao_${"c".repeat(43)}` }, 400, "invalid_grant"],
      [{ ...code, code: `kar_${"c".repeat(43)}` }, 400, "invalid_grant"],
      ["grant_type=refresh_token&grant_type=authorization_code", 400, "invalid_request"],
      [`grant_type=refresh_token&refresh_token=${"x".repeat(17_000)}`, 413, "invalid_request"],
    ] as const) {
      const res = await post("/oauth/token", fields as Record<string, string>);
      expect([res.status, res.body.error], JSON.stringify(fields).slice(0, 90)).toEqual([status, error]);
      expect(Object.keys(res.body)).toEqual(["error", "error_description"]);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-") || h === "set-cookie")).toEqual([]);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("takes a form only, and no client authentication in a header", async () => {
    const { app, post } = setup();
    const res = await request(app).post("/oauth/token").send(code);
    expect([res.status, res.body.error]).toEqual([400, "invalid_request"]);
    const basic = await post("/oauth/token", code).set("Authorization", "Basic eDp5");
    expect([basic.status, basic.body.error, basic.headers["www-authenticate"]]).toEqual([401, "invalid_client", "Basic"]);
  });

  it("counts failed requests by address, 300 in 15 minutes", async () => {
    const { post, counts } = setup();
    await post("/oauth/token", { ...code, code: "x" });
    const [[key, n]] = [...counts] as [[string, number]];
    expect([key, n]).toEqual([expect.stringMatching(/^ka:rl:oauth-failed:/), 1]);
    counts.set(key, 300);
    const over = await post("/oauth/token", { ...code, code: "x" });
    expect([over.status, over.body.error]).toEqual([429, "temporarily_unavailable"]);
  });

  it("a revoked or unknown token gets the same 200", async () => {
    const { post, counts } = setup();
    for (const token of ["x", `kao_${"c".repeat(43)}`]) expect((await post("/oauth/revoke", { token })).status).toBe(200);
    expect((await post("/oauth/revoke", {})).body.error).toBe("invalid_request");
    expect(counts.size).toBe(1);
  });

  it("the log holds no code, verifier or token", async () => {
    const { post, lines } = setup();
    await post("/oauth/token", code);
    await post("/oauth/token?code=kac_inthequery", { grant_type: "refresh_token", refresh_token: `kar_${"d".repeat(43)}` });
    const text = JSON.stringify(lines);
    expect(text).toContain("/oauth/token");
    for (const secret of [code.code, VERIFIER, "d".repeat(43), "inthequery"]) expect(text).not.toContain(secret);
  });
});
