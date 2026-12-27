import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";

const TOKEN = `ka_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE"}`;
const ORIGIN = "http://localhost:5173";
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const NAMES = ["list_monitors", "get_monitor", "list_incidents", "get_incident", "list_deploys"];

/** The app with a Redis that only counts, or none. `tokens` answers every query: the token lookup is the first. */
function setup(opts: { mcp?: string; tokens?: unknown[]; redis?: boolean } = {}) {
  const counts = new Map<string, number>();
  const lookup = vi.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => opts.tokens ?? [{ id: "t1", user_id: "u1" }]);
  const lines: unknown[] = [];
  const record = (...line: unknown[]) => void lines.push(line);
  const call = async (command: string, ...args: string[]) => {
    if (opts.redis === false) throw new Error("redis is down");
    if (command === "SCRIPT") return "sha";
    counts.set(args[2]!, (counts.get(args[2]!) ?? 0) + 1);
    return [counts.get(args[2]!), 60_000];
  };
  const app = createApp({
    config: loadConfig({
      NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
      KA_JWT_SECRET: "x".repeat(32), KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
      KA_WEB_ORIGIN: ORIGIN, KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: ORIGIN, KA_MCP: opts.mcp ?? "on", KA_API_URL: "https://api.example.org",
    }),
    prisma: { $queryRaw: lookup } as unknown as Deps["prisma"],
    redis: { call } as unknown as Deps["redis"],
    subscriber: { on() {} } as unknown as Deps["subscriber"],
    log: { info: record, warn: record, error: record },
  });
  const post = (authorization: string | undefined = `Bearer ${TOKEN}`) => {
    const r = request(app).post("/mcp").set("Accept", "application/json, text/event-stream");
    return authorization === "" ? r : r.set("Authorization", authorization);
  };
  return { app, lookup, counts, lines, post };
}

describe("the MCP endpoint", () => {
  // express-rate-limit reports the missing Redis on the console.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  afterAll(() => quiet.mockRestore());

  it("is a 404 unless KA_MCP is on, and reads no token then", async () => {
    for (const mcp of ["", "true"]) {
      const { app, post, lookup } = setup({ mcp });
      const res = await post().send(LIST);
      expect([res.status, res.body.error.code]).toEqual([404, "NOT_FOUND"]);
      expect((await request(app).get("/mcp")).status).toBe(404);
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it("answers one JSON object, without an Origin, cookies or CORS headers", async () => {
    const { post, lines } = setup();
    const res = await post().send(LIST);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["mcp-session-id"]).toBeUndefined();
    expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-") || h === "set-cookie")).toEqual([]);
    expect(res.body).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(res.body.result.tools.map((t: { name: string }) => t.name)).toEqual(NAMES);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it("every tool says that it only reads, and what it takes and returns", async () => {
    const { tools } = (await setup().post().send(LIST)).body.result;
    for (const t of tools) {
      expect(t.annotations, t.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(t.title, t.name).toBeTruthy();
      expect(t.description.length, t.name).toBeGreaterThan(40);
      expect([t.inputSchema.type, t.inputSchema.additionalProperties], t.name).toEqual(["object", false]);
      expect(t.outputSchema.type, t.name).toBe("object");
    }
    const [list, one] = tools;
    expect(list.outputSchema.properties.monitors.items.properties.lastCheckAt.description).toMatch(/null.*2 days/);
    expect(one.outputSchema.properties.recentRounds.items.properties.regions.description).toMatch(/null.*2 days/);
  });

  it("GET, DELETE and the rest are 405, before any token is read", async () => {
    const { app, lookup } = setup();
    for (const method of ["get", "delete", "put", "options"] as const) {
      const res = await request(app)[method]("/mcp").set("Authorization", `Bearer ${TOKEN}`);
      expect([method, res.status, res.headers.allow]).toEqual([method, 405, "POST"]);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses an Origin that isn't the web app's", async () => {
    const { post, lookup } = setup();
    for (const origin of ["https://evil.test", "null", `${ORIGIN}.evil.test`]) {
      const res = await post().set("Origin", origin).send(LIST);
      expect([res.status, res.body.error.code], origin).toEqual([403, "BAD_ORIGIN"]);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect((await post().set("Origin", ORIGIN).send(LIST)).status).toBe(200);
  });

  it("asks for the read scope, and a 401 says where to sign in", async () => {
    const known = setup();
    await known.post().send(LIST);
    expect(known.lookup.mock.calls[0]).toContain("read");
    const { post, lookup } = setup({ tokens: [] });
    const signIn = 'Bearer resource_metadata="https://api.example.org/.well-known/oauth-protected-resource/mcp", scope="read"';
    for (const header of [`Bearer ${TOKEN}`, "", "Bearer x", `Basic ${TOKEN}`]) {
      const res = await post(header).send(LIST);
      expect([res.status, res.headers["www-authenticate"], res.body], header).toEqual([
        401, header === "" ? signIn : `${signIn}, error="invalid_token"`, { error: { code: "TOKEN_INVALID", message: "The API token is missing, wrong or revoked" } },
      ]);
    }
    expect(lookup).toHaveBeenCalledTimes(1); // only for the one that could be ours
    const cookie = await request(known.app).post("/mcp").set("Cookie", `ka_at=${TOKEN}`).send(LIST);
    expect(cookie.status).toBe(401);
  });

  it("a sign-in that starts isn't counted: many users share the addresses of claude.ai", async () => {
    const { post, counts } = setup({ tokens: [] });
    expect((await post("").send(LIST)).status).toBe(401);
    expect([...counts]).toEqual([]);
    await post("Bearer x").send(LIST);
    expect([...counts.values()]).toEqual([1]);
    // An access token whose hour is over: the 401 is how its app learns to renew.
    expect((await post(`Bearer kao_${"o".repeat(43)}`).send(LIST)).status).toBe(401);
    expect([...counts.values()]).toEqual([1]);
  });

  it("300 requests per user, however many tokens; 60 unknown ones per address; without Redis all pass", async () => {
    const { post, counts, lookup } = setup();
    expect((await post().send(LIST)).status).toBe(200);
    const [key] = [...counts.keys()];
    expect(key).toBe("ka:rl:mcp:u1");
    counts.set(key!, 299);
    lookup.mockResolvedValue([{ id: "t2", user_id: "u1" }]);
    const other = `Bearer ka_${"b".repeat(43)}`;
    expect((await post(other).send(LIST)).status).toBe(200);
    const over = await post(other).send(LIST);
    expect([over.status, over.body.error.code]).toEqual([429, "RATE_LIMITED"]);
    lookup.mockResolvedValue([{ id: "t3", user_id: "u2" }]);
    expect((await post(other).send(LIST)).status).toBe(200);

    const unknown = setup({ tokens: [] });
    expect((await unknown.post().send(LIST)).status).toBe(401);
    const [address] = [...unknown.counts.keys()];
    expect(address).toMatch(/^ka:rl:mcp-unknown:/);
    unknown.counts.set(address!, 60);
    expect((await unknown.post().send(LIST)).status).toBe(429);

    expect((await setup({ redis: false }).post().send(LIST)).status).toBe(200);
  });

  it("one message per request: a batch would pass the limit as one", async () => {
    const { post } = setup();
    const res = await post().send([LIST, { ...LIST, id: 2 }]);
    expect([res.status, res.body.error.code]).toEqual([400, -32600]);
  });

  it("a wrong body is an error, never a crash", async () => {
    const { post } = setup();
    for (const [body, type, status] of [
      ["{", "application/json", 400], ["", "application/json", 400], ["{}", "application/json", 400], ["1", "application/json", 400],
      [JSON.stringify(LIST), "text/plain", 415], [`"${"a".repeat(70_000)}"`, "application/json", 413],
    ] as const) {
      const res = await post().set("Content-Type", type).send(body);
      expect(res.status, `${type} ${body.slice(0, 20)}`).toBe(status);
      expect(res.body.error, body.slice(0, 20)).toBeTruthy();
    }
  });

  it("an unknown method and a subscription are refused, a notification is taken", async () => {
    const { post } = setup();
    expect((await post().send({ ...LIST, method: "nope" })).body.error.code).toBe(-32601);
    // It would hold a stream open.
    const listen = await post().send({ ...LIST, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true } } });
    expect([listen.status, listen.body.id, listen.body.error.code]).toEqual([404, 1, -32601]);
    const note = await post().send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect([note.status, note.text]).toEqual([202, ""]);
  });

  it("an error of ours reaches the assistant without its text", async () => {
    const { post, lookup, lines } = setup();
    lookup.mockResolvedValueOnce([{ id: "t1", user_id: "u1" }]).mockRejectedValue(new Error("password=hunter2 at 10.0.0.5"));
    const res = await post().send({ ...LIST, method: "tools/call", params: { name: "list_monitors", arguments: {} } });
    expect([res.status, res.body.result]).toEqual([200, { isError: true, content: [{ type: "text", text: "Something went wrong" }] }]);
    expect(JSON.stringify(lines)).toContain("hunter2"); // the log has it
  });
});
