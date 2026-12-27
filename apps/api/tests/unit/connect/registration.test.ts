// Apps that register: what is accepted, and that only our own signature makes a client_id (docs/PRODUCT_SPEC.md 4.13).
import { createHash } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";
import { findReturnAddress, getApp, readDocument } from "../../../src/connect/clients.js";
import { readClientId, register, storedClientId } from "../../../src/connect/registration.js";
import { signLink } from "../../../src/lib/links.js";

const API = "https://api.example.org";
const WEB = "https://app.example.org";

const configOf = (env: Record<string, string> = {}) => loadConfig({
  NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
  KA_JWT_SECRET: "x".repeat(32), KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
  KA_WEB_ORIGIN: WEB, KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: WEB, KA_MCP: "on", KA_API_URL: API, KA_MCP_REGISTRATION: "on", ...env,
});
const config = configOf();

function setup(env: Record<string, string> = {}) {
  const counts = new Map<string, number>();
  const query = vi.fn(async () => []);
  const call = async (command: string, ...args: string[]) => {
    if (command === "SCRIPT") return "sha";
    counts.set(args[2]!, (counts.get(args[2]!) ?? 0) + 1);
    return [counts.get(args[2]!), 60_000];
  };
  const quiet = () => {};
  const app = createApp({
    config: configOf(env),
    prisma: { $queryRaw: query, $executeRaw: query, $transaction: async () => undefined } as unknown as Deps["prisma"],
    redis: { call } as unknown as Deps["redis"], subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: quiet, warn: quiet, error: quiet },
  });
  return { app, counts, query, post: (body: object) => request(app).post("/oauth/register").send(body) };
}

const LOCAL = ["http://localhost:7777/oauth/callback"];
const BOTH = ["authorization_code", "refresh_token"];
/** What the clients send, from their sources (26 December 2026), and an address that they then use. */
const CLIENTS: [string, { client_name: string; redirect_uris: string[]; [field: string]: unknown }, string][] = [
  ["Gemini CLI", {
    client_name: "Gemini CLI MCP Client", redirect_uris: LOCAL, grant_types: BOTH, response_types: ["code"],
    token_endpoint_auth_method: "none", scope: "",
  }, LOCAL[0]!],
  ["Cursor", {
    client_name: "Cursor", logo_uri: "https://www.cursor.com/logo.png",
    redirect_uris: ["https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"],
    grant_types: BOTH, response_types: ["code"], token_endpoint_auth_method: "none",
  }, "http://localhost:8787/callback"],
  ["VS Code", {
    client_name: "Visual Studio Code", client_uri: "https://code.visualstudio.com", grant_types: BOTH, response_types: ["code"],
    redirect_uris: ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1/", "http://127.0.0.1:33418/"],
    scope: "read write", token_endpoint_auth_method: "none", application_type: "native",
  }, "http://127.0.0.1:50123/"],
  ["Codex", {
    client_name: "Codex", redirect_uris: ["http://127.0.0.1:1455/callback"], grant_types: BOTH, token_endpoint_auth_method: "none",
    response_types: ["code"], application_type: "native",
  }, "http://127.0.0.1:1455/callback"],
  ["OpenCode", {
    redirect_uris: ["http://127.0.0.1:19876/callback", "http://localhost:19876/callback"], client_name: "opencode",
    client_uri: "https://opencode.ai", logo_uri: "https://opencode.ai/web-app-manifest-512x512.png", grant_types: BOTH,
    response_types: ["code"], token_endpoint_auth_method: "none",
  }, "http://localhost:19876/callback"],
];
const idOf = (body: object) => (register(config, body) as { client_id: string }).client_id;

describe("POST /oauth/register", () => {
  it.each(CLIENTS)("takes what %s sends", async (_name, body, used) => {
    const { post, query } = setup();
    const res = await post(body);
    expect([res.status, res.headers["cache-control"]]).toEqual([201, "no-store"]);
    expect(res.body).toEqual({
      client_id: expect.stringMatching(/^kad_[\w-]+\.[\w-]{43}$/), client_id_issued_at: expect.any(Number), client_name: body.client_name,
      redirect_uris: body.redirect_uris, grant_types: BOTH, response_types: ["code"], token_endpoint_auth_method: "none",
    });
    expect(Math.abs(res.body.client_id_issued_at - Date.now() / 1000)).toBeLessThan(10);
    const app = readClientId(config, res.body.client_id)!;
    expect(app).toEqual({ name: body.client_name, redirectUris: body.redirect_uris });
    expect(findReturnAddress(app, used)).toMatchObject({ uri: used, thisComputer: true });
    expect(query).not.toHaveBeenCalled();
  });

  it("needs only the addresses, and leaves out what is absent", async () => {
    const res = await setup().post({ redirect_uris: LOCAL });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual([
      "client_id", "client_id_issued_at", "grant_types", "redirect_uris", "response_types", "token_endpoint_auth_method",
    ]);
    expect(readClientId(config, res.body.client_id)!.name).toBe("Unnamed app");
    const some = await setup().post({ redirect_uris: LOCAL, grant_types: ["authorization_code", "implicit"] });
    expect(some.body.grant_types).toEqual(["authorization_code"]);
  });

  it("refuses addresses that lead elsewhere, and too many or too long ones", async () => {
    const long = `https://app.example.com/${"a".repeat(476)}`;
    expect(long).toHaveLength(500);
    const { app } = setup();
    for (const redirect_uris of [
      undefined, null, "http://localhost/cb", [], Array(6).fill(LOCAL[0]), [7], ["cursor://anysphere.cursor-mcp/oauth/callback"], ["javascript:alert(1)"],
      ["data:text/html,x"], ["http://example.com/cb"], ["http://localhost.evil.com/cb"], ["http://127.0.0.1.evil.com/cb"], ["http://localhost@evil.com/cb"],
      ["http://user@localhost/cb"], ["https://user:pw@example.com/cb"], ["https://example.com/cb#x"], ["http://localhost/cb#x"], ["http://localhost:99999/cb"],
      ["https://example.com/a\r\nb"], ["https://example.com\\@evil.com/"], ["//example.com/cb"], [""], [`${long}a`], Array(5).fill(long),
      [`https://${"a".repeat(301)}/`], [LOCAL[0], "cursor://callback"],
    ]) {
      const res = await request(app).post("/oauth/register").send({ redirect_uris });
      expect([res.status, res.body.error], JSON.stringify(redirect_uris)?.slice(0, 90)).toEqual([400, "invalid_redirect_uri"]);
      expect(Object.keys(res.body)).toEqual(["error", "error_description"]);
    }
    expect((await request(app).post("/oauth/register").send({ redirect_uris: [long] })).status).toBe(201);
  });

  it("gives no secret, and only the code grant", async () => {
    for (const more of [
      { token_endpoint_auth_method: "client_secret_basic" }, { token_endpoint_auth_method: "client_secret_post" }, { token_endpoint_auth_method: "private_key_jwt" },
      { grant_types: ["client_credentials"] }, { grant_types: [] }, { response_types: ["token"] }, { client_name: 5 }, { grant_types: "authorization_code" },
    ]) {
      const res = await setup().post({ redirect_uris: LOCAL, ...more });
      expect([res.status, res.body.error], JSON.stringify(more)).toEqual([400, "invalid_client_metadata"]);
    }
  });

  it("refuses what isn't a JSON object, and more than 16 KB", async () => {
    const { app } = setup();
    const send = (type: string, body: string) => request(app).post("/oauth/register").set("Content-Type", type).send(body);
    for (const [type, body, status] of [
      ["application/json", "{", 400], ["application/json", "[]", 400], ["application/json", "7", 400], ["application/x-www-form-urlencoded", "client_name=x", 400],
      ["application/json", JSON.stringify({ redirect_uris: LOCAL, x: "x".repeat(17_000) }), 413],
    ] as const) {
      const res = await send(type, body);
      expect([res.status, res.body.error], body.slice(0, 30)).toEqual([status, "invalid_client_metadata"]);
    }
  });

  it("the name is one line of visible text, at most 60 characters", () => {
    const name = (client_name: string) => readClientId(config, idOf({ client_name, redirect_uris: LOCAL }))!.name;
    expect(name("Claude\u202e Code\u200b\n\u0000!")).toBe("Claude Code !");
    expect(name("x".repeat(100))).toHaveLength(60);
    expect(name("\u200b\u202e \n")).toBe("Unnamed app");
    expect(name("\ud800Ünïcode 👋")).toBe("Ünïcode 👋");
  });

  it("60 an hour for one address, and they don't count as failures of sign-ins", async () => {
    const { post, counts } = setup();
    expect((await post({})).status).toBe(400);
    expect([...counts.keys()]).toEqual([expect.stringMatching(/^ka:rl:oauth-register:/)]);
    counts.set([...counts.keys()][0]!, 60);
    const res = await post({ redirect_uris: LOCAL });
    expect([res.status, res.body.error]).toEqual([429, "temporarily_unavailable"]);
  });
});

describe("the client_id", () => {
  const id = idOf({ client_name: "Good", redirect_uris: LOCAL });
  const [payload, signature] = id.slice(4).split(".") as [string, string];

  it("is refused when anything in it was changed", () => {
    expect(readClientId(config, id)).toBeDefined();
    const forged = Buffer.from(JSON.stringify({ n: "Good", r: ["https://evil.example/cb"], t: 1 })).toString("base64url");
    // The last character holds two bits that don't count: another one decodes to the same signature.
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const again = signature.slice(0, -1) + letters[letters.indexOf(signature.at(-1)!) + 1];
    expect(Buffer.from(again, "base64url").equals(Buffer.from(signature, "base64url"))).toBe(true);
    const other = idOf({ client_name: "Other", redirect_uris: LOCAL }).split(".")[1];
    for (const bad of [
      `kad_${forged}.${signature}`, `kad_${payload}.${other}`, `kad_${payload}.${again}`, `kad_${payload}.${signature}=`, `kad_${payload}=.${signature}`,
      `kad_${payload}`, `kad_${payload}.`, `kad_.${signature}`, `kad_${payload}.${signature}.${signature}`, `${id} `, `${id}\n`, `KAD_${id.slice(4)}`, id.slice(4), "kad_", "",
      `kad_${"a".repeat(2000)}.${signature}`,
    ]) {
      expect(readClientId(config, bad), bad.slice(0, 80)).toBeUndefined();
    }
  });

  it("has a key of its own: another secret, or another thing signed with the same one, doesn't work", () => {
    expect(readClientId(configOf({ KA_LINK_SECRET: "m".repeat(32) }), id)).toBeUndefined();
    expect(readClientId(config, `kad_${signLink(config.linkSecret, "ack", "x", 60)}`)).toBeUndefined();
  });

  it("is at most 2,000 characters", () => {
    const uris = (n: number) => [1, 2, 3].map((i) => `https://app.example.com/${i}${"a".repeat(n)}`);
    expect(idOf({ redirect_uris: uris(440) }).length).toBeLessThanOrEqual(2000);
    expect(() => idOf({ redirect_uris: uris(470) })).toThrow("too long together");
  });

  it("is stored as a hash, and the address of a document as it is", () => {
    expect(storedClientId(id)).toBe(`urn:keepalive:app:${createHash("sha256").update(id).digest("hex")}`);
    expect(storedClientId("https://claude.ai/app.json")).toBe("https://claude.ai/app.json");
  });

  it("is read without any request, and neither kind passes for the other", async () => {
    const none = vi.fn(async () => {
      throw new Error("must not be called");
    });
    const deps = (c = config) => ({ config: c, redis: { get: none, set: none }, fetchDocument: none, log: {} }) as unknown as Deps;
    expect(await getApp(deps(), id)).toEqual({ name: "Good", redirectUris: LOCAL });
    await expect(getApp(deps(), `${id}x`)).rejects.toMatchObject({ status: 400, code: "APP_NOT_REGISTERED" });
    for (const odd of [`urn:keepalive:app:${"a".repeat(64)}`, id.toUpperCase()]) {
      await expect(getApp(deps(), odd), odd).rejects.toMatchObject({ status: 400, code: "APP_ADDRESS_INVALID" });
    }
    await expect(getApp(deps(configOf({ KA_MCP_REGISTRATION: "" })), id)).rejects.toMatchObject({ status: 400, code: "APP_ADDRESS_INVALID" });
    expect(none).not.toHaveBeenCalled();
    // A document that calls itself by a registered id.
    expect(readDocument("https://evil.example/app.json", JSON.stringify({ client_id: id, client_name: "x", redirect_uris: LOCAL }))).toBeUndefined();
  });
});

describe("GET /oauth/authorize", () => {
  const PAGE = `${WEB}/app/connect`;

  it("goes to our page with the query unchanged, and nowhere else", async () => {
    const { app, query } = setup();
    const go = async (path: string) => {
      const res = await request(app).get(path).set("Host", "evil.test").redirects(0);
      expect(res.status, path).toBe(302);
      return res.headers.location;
    };
    expect(await go("/oauth/authorize")).toBe(PAGE);
    for (const q of [
      "?client_id=a&state=%2F+%20x&state=2", "?next=https://evil.example/&redirect_uri=//evil.example", "?a=%0d%0aSet-Cookie:%20x=1", "??a=1", "?%zz=%", `?state=${"s".repeat(9000)}`,
    ]) {
      expect(await go(`/oauth/authorize${q}`), q.slice(0, 60)).toBe(PAGE + q);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("a raw line break never becomes a header", async () => {
    const server = http.createServer(setup().app).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        let text = "";
        const socket = net.connect((server.address() as AddressInfo).port, "127.0.0.1", () => {
          socket.write("GET /oauth/authorize?a=1\r\nX-Injected: 1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        });
        socket.on("data", (d) => (text += d));
        socket.on("close", () => resolve(text));
        socket.on("error", reject);
      });
      // The address ends at the break. The rest is a header of the request.
      expect(answer).toContain(`\r\nLocation: ${PAGE}?a=1\r\n`);
      expect(answer).not.toMatch(/injected/i);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("the switches", () => {
  const metadata = async (env: Record<string, string>) => {
    const { app } = setup(env);
    return [
      (await request(app).get("/.well-known/oauth-authorization-server")).body, (await request(app).get("/.well-known/oauth-protected-resource/mcp")).body,
    ];
  };

  it("registration is announced and there only with its switch", async () => {
    expect((await metadata({}))[0]).toMatchObject({ authorization_endpoint: `${API}/oauth/authorize`, registration_endpoint: `${API}/oauth/register` });
    const [off] = await metadata({ KA_MCP_REGISTRATION: "" });
    expect(off.authorization_endpoint).toBe(`${WEB}/app/connect`);
    expect(off).not.toHaveProperty("registration_endpoint");
    const { app, post } = setup({ KA_MCP_REGISTRATION: "" });
    expect((await post({ redirect_uris: LOCAL })).status).toBe(404);
    expect((await request(app).get("/oauth/authorize?a=1")).status).toBe(404);
  });

  it("write is announced only with its switch", async () => {
    for (const [value, scopes] of [["", ["read"]], ["on", ["read", "write"]]] as const) {
      for (const document of await metadata({ KA_MCP_WRITE: value })) expect(document.scopes_supported).toEqual(scopes);
    }
  });
});
