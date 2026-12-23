import { readdirSync } from "node:fs";
import request from "supertest";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "../../../src/app.js";
import { loadConfig } from "../../../src/config.js";
import { ASSETS } from "../../../src/status/assets.js";
import { PageMemory, type PublicPage, toPublicPage } from "../../../src/status/public.js";
import { renderStatusPage } from "../../../src/status/render.js";
import * as svc from "../../../src/status/service.js";

const NOW = "2026-12-22T14:05:00.000Z";
const DAY = 86_400_000;
const date = (daysAgo: number) => new Date(Date.parse(NOW) - daysAgo * DAY).toISOString().slice(0, 10);

type Service = PublicPage["services"][number];
const service = (over: Partial<Service> = {}): Service => ({
  name: "API", state: "working", since: null, availability: 100,
  days: Array.from({ length: 90 }, (_, i) => ({ date: date(89 - i), availability: 100 })),
  ...over,
});
const page = (over: Partial<PublicPage> = {}): PublicPage => ({
  title: "Acme", generatedAt: NOW, services: [service()], incidents: [], ...over,
});
/** The page's text as a reader gets it. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([,.])/g, "$1");
const headline = (p: Partial<PublicPage>) => text(/<p class="now[^]*?<\/p>/.exec(renderStatusPage(page(p)))![0]).trim();
const cells = (html: string) => [...html.matchAll(/<i class="c (\w+)" title="([^"]*)"><\/i>/g)].map((m) => [m[1], m[2]]);

describe("renderStatusPage", () => {
  it("escapes every text", () => {
    const evil = `<script>alert(1)</script>"'&<img src=x onerror=y>`;
    const html = renderStatusPage(page({
      title: evil,
      services: [service({ name: evil, state: "unavailable", since: NOW })],
      incidents: [{ service: evil, startedAt: NOW, endedAt: null, updates: [{ at: NOW, message: evil }] }],
    }));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain(`"'&<`);
    const escaped = "&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;&lt;img src=x onerror=y&gt;";
    // <title>, heading, headline, row, incident, update, and the attributes that name the service.
    expect(html.split(escaped).length - 1).toBeGreaterThanOrEqual(6);
    // Nothing inline: the policy forbids it.
    expect(html).not.toMatch(/ style=|<style| on[a-z]+=(?!y&gt;)/);
    expect([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0])).toEqual([`<script src="/s/_assets/${ASSETS.js}" defer>`]);
  });

  it("reports go to the abuse mailbox and name the page", () => {
    const html = renderStatusPage(page({ title: `A&B "x"?cc=evil@example.org` }));
    const link = /<!--email_off--><a href="(mailto:[^"]+)">Report this page<\/a><!--\/email_off-->/.exec(html)![1]!;
    const url = new URL(link);
    expect(url.pathname).toBe("abuse@kalive.dev");
    expect([...url.searchParams]).toEqual([["subject", `Status page report: A&B "x"?cc=evil@example.org`]]);
  });

  it("an update's link stays text", () => {
    const html = renderStatusPage(page({
      incidents: [{ service: "API", startedAt: NOW, endedAt: null, updates: [{ at: NOW, message: "See https://internal.test/x\nMore" }] }],
    }));
    expect(html).toContain("See https://internal.test/x\nMore");
    expect(html).not.toContain(`href="https://internal`);
  });

  it("says the state in one sentence", () => {
    const [ok, paused] = [service(), service({ name: "Old", state: "paused" })];
    const stale = service({ name: "Jobs", state: "no_data", since: "2026-12-20T03:00:00.000Z" });
    const down = service({ name: "Shop", state: "unavailable", since: "2026-12-22T14:02:00.000Z" });
    expect(headline({ services: [ok, ok] })).toBe("All services are working");
    expect(headline({ services: [down, ok] })).toBe("Shop is unavailable since 14:02 UTC");
    expect(headline({ services: [service({ ...down, since: "2026-12-20T23:59:00.000Z" })] })).toBe("Shop is unavailable since 20 Dec 2026, 23:59 UTC");
    expect(headline({ services: [down, down, stale] })).toBe("2 of 3 services are unavailable");
    expect(headline({ services: [stale] })).toBe("No recent data");
    expect(headline({ services: [stale, ok] })).toBe("No recent data for Jobs");
    expect(headline({ services: [stale, stale, ok] })).toBe("No recent data for 2 of 3 services");
    expect(headline({ services: [ok, paused] })).toBe("1 service is working, 1 is paused");
    expect(headline({ services: [ok, ok, paused, paused] })).toBe("2 services are working, 2 are paused");
    expect(headline({ services: [paused] })).toBe("All services are paused");
    expect(headline({ services: [] })).toBe("This page has no services yet");
  });

  it("draws 90 cells a service: solid, hatched, filled red and hollow", () => {
    const days = service().days;
    days[86] = { date: date(3), availability: 99 };
    days[87] = { date: date(2), availability: 98.99 };
    days[88] = { date: date(1), availability: null };
    const html = renderStatusPage(page({ services: [service({ days, availability: 99.97 })] }));
    const got = cells(html);
    expect(got).toHaveLength(90);
    expect(got[0]).toEqual(["ok", "24 Sep 2026: 100%"]);
    expect(got.slice(-4)).toEqual([
      ["part", "19 Dec 2026: 99.00%"], ["bad", "20 Dec 2026: 98.99%"], ["none", "21 Dec 2026: no data"], ["ok", "22 Dec 2026: 100%"],
    ]);
    // One picture for a screen reader, with no tab stop per day; the failed days are also a list.
    expect(html).toContain(`role="img" aria-label="Last 90 days: 87 days with no failed check, 2 days with failed checks, 1 day with no data"`);
    expect(html).not.toContain("tabindex");
    const list = text(/<details>[^]*?<\/details>/.exec(html)![0]);
    expect(list).toContain("2 days with failed checks");
    expect(list).toContain("19 Dec 2026: 99.00%");
    expect(text(html)).toContain("24 Sep 99.97% available over 89 days 22 Dec");
  });

  it("shows incidents, their updates and the render time", () => {
    const html = text(renderStatusPage(page({
      incidents: [
        { service: "API", startedAt: "2026-12-22T14:02:00.000Z", endedAt: null, updates: [] },
        {
          service: "Shop", startedAt: "2026-12-20T23:50:00.000Z", endedAt: "2026-12-21T01:20:00.000Z",
          updates: [{ at: "2026-12-21T00:10:00.000Z", message: "We found the cause." }],
        },
      ],
    })));
    expect(html).toContain("Started 22 Dec 2026, 14:02 UTC. Not ended yet.");
    expect(html).toContain("20 Dec 2026, 23:50 UTC to 21 Dec 2026, 01:20 UTC (1 h 30 min)");
    expect(html).toContain("21 Dec 2026, 00:10 UTC We found the cause.");
    expect(html).toContain("Updated 22 Dec 2026, 14:05 UTC");
    expect(text(renderStatusPage(page()))).toContain("No incidents in the last 30 days.");
    expect(html).toContain("This page was made by a Keepalive user");
  });
});

describe("toPublicPage", () => {
  const raw = (over: object = {}) => ({
    name: "API", paused: false, downSince: null, lastAt: Date.parse(NOW) - 60_000, freshMs: 300_000, days: [], ...over,
  });
  const convert = (services: object[], incidents: object[] = []) =>
    toPublicPage({ title: "Acme", now: Date.parse(NOW), services, incidents } as never);
  const only = (over: object) => convert([raw(over)]).services[0]!;

  it("one DOWN round is not \"unavailable\"", () => {
    expect(only({ days: [[date(0), 10, 1]] })).toMatchObject({ state: "working", since: null });
    expect(only({ downSince: Date.parse(NOW) - 180_000 })).toMatchObject({ state: "unavailable", since: "2026-12-22T14:02:00.000Z" });
  });

  it("old rounds mean no recent data", () => {
    const old = Date.parse(NOW) - 300_001;
    expect(only({ lastAt: old })).toMatchObject({ state: "no_data", since: new Date(old).toISOString() });
    expect(only({ lastAt: old + 1 }).state).toBe("working");
    expect(only({ lastAt: null })).toMatchObject({ state: "no_data", since: null });
    // A cron schedule whose next run isn't known yet.
    expect(only({ freshMs: null }).state).toBe("no_data");
    // The checker stopped during an incident: nobody knows whether it still lasts.
    expect(only({ lastAt: old, downSince: old }).state).toBe("no_data");
    expect(only({ lastAt: old, paused: true })).toMatchObject({ state: "paused", since: null });
  });

  it("90 days, gaps are hollow, today counts", () => {
    const s = only({ days: [[date(3), 1440, 0], [date(1), 199_999, 1], [date(0), 90, 10], [date(90), 1, 1]] });
    expect(s.days).toHaveLength(90);
    expect(s.days[0]!.date).toBe("2026-09-24");
    expect(s.days.filter((d) => d.availability !== null)).toEqual([
      { date: date(3), availability: 100 },
      { date: date(1), availability: 99.99 }, // never rounded up to 100
      { date: date(0), availability: 90 },
    ]);
    expect(s.days.at(-1)!.date).toBe("2026-12-22");
    expect(s.availability).toBe(99.99);
    expect(only({ days: [] }).availability).toBeNull();
    expect(only({ days: [[date(0), 0, 0]] }).days.at(-1)!.availability).toBeNull();
  });

  it("copies the allowed fields only", () => {
    const p = convert([raw({ id: "secret", target: "secret" })],
      [{ service: "API", startedAt: 0, endedAt: null, summary: "secret", updates: [{ at: 0, message: "Hi", actor: "secret" }] }]);
    expect(JSON.stringify(p)).not.toContain("secret");
    expect(Object.keys(p)).toEqual(["title", "generatedAt", "services", "incidents"]);
  });
});

describe("PageMemory", () => {
  afterEach(() => void vi.useRealTimers());
  const later = <T>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };

  it("holds a page and an unknown slug for 30 seconds", async () => {
    vi.useFakeTimers();
    const m = new PageMemory();
    for (const [slug, value] of [["a", Buffer.from("page")], ["b", null]] as const) {
      const load = vi.fn(async () => value);
      expect(await m.get(slug, load)).toBe(value);
      vi.advanceTimersByTime(29_999);
      expect(await m.get(slug, load)).toBe(value);
      expect(load).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await m.get(slug, load);
      expect(load).toHaveBeenCalledTimes(2);
    }
  });

  it("a render that started before a change is not stored after it", async () => {
    for (const change of [(m: PageMemory) => m.forget("a"), (m: PageMemory) => m.clear()]) {
      const m = new PageMemory();
      const old = later<Buffer | null>();
      const first = m.get("a", () => old.promise);
      change(m);
      // Asked after the change: a new render, not the running one.
      const second = later<Buffer | null>();
      const answer = m.get("a", () => second.promise);
      old.resolve(Buffer.from("old"));
      expect(String(await first)).toBe("old");
      second.resolve(Buffer.from("new"));
      expect(String(await answer)).toBe("new");
      expect(String(await m.get("a", async () => null))).toBe("new");
    }
  });

  it("errors are not stored, and a hanging render is given up", async () => {
    vi.useFakeTimers();
    const m = new PageMemory();
    await expect(m.get("a", async () => { throw new Error("down"); })).rejects.toThrow("down");
    const hangs = later<Buffer | null>();
    const waiting = expect(m.get("a", () => hangs.promise)).rejects.toThrow("too long");
    await vi.advanceTimersByTimeAsync(10_000);
    await waiting;
    hangs.resolve(Buffer.from("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await m.get("a", async () => null)).toBeNull();
  });

  it("is bounded, and invented slugs don't push pages out", async () => {
    const m = new PageMemory({ pages: 3, bytes: 25, unknown: 2 });
    const load = (size: number) => async () => (size ? Buffer.alloc(size) : null);
    await m.get("page", load(5));
    for (let i = 0; i < 50; i++) await m.get(`none-${i}`, load(0));
    expect(m.size).toEqual({ pages: 1, bytes: 5, unknown: 2 });
    for (const s of ["b", "c", "d"]) await m.get(s, load(5));
    expect(m.size).toEqual({ pages: 3, bytes: 15, unknown: 2 });
    await m.get("e", load(20));
    expect(m.size).toEqual({ pages: 2, bytes: 25, unknown: 2 });
    await m.get("huge", load(26));
    expect(m.size).toMatchObject({ pages: 0, bytes: 0 });
  });
});

const STATUS_URL = "https://status.example.org";
const CSP = "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const RAW = { title: "Acme", now: Date.parse(NOW), services: [], incidents: [] };

/** The app with a database that answers `rows` (or throws) and no Redis. */
function setup(query: () => Promise<unknown[]> = async () => [RAW], env: Record<string, string> = {}) {
  const $queryRaw = vi.fn((...sql: unknown[]) => (void sql, query()));
  const down = () => Promise.reject(new Error("redis is down"));
  const nothing = () => {};
  const deps = {
    config: loadConfig({
      NODE_ENV: "test", DATABASE_URL: "postgres://u:p@localhost/db", REDIS_URL: "redis://localhost:6379/0",
      KA_JWT_SECRET: "x".repeat(32), KA_ENC_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")}`,
      KA_WEB_ORIGIN: "http://localhost:5173", KA_LINK_SECRET: "l".repeat(32), KA_WEB_URL: "http://localhost:5173",
      KA_TRUST_PROXY: "1", KA_STATUS_URL: STATUS_URL, ...env,
    }),
    prisma: { $queryRaw } as unknown as Deps["prisma"],
    redis: { call: down, ping: down } as unknown as Deps["redis"],
    subscriber: { on: nothing } as unknown as Deps["subscriber"],
    log: { info: nothing, warn: nothing, error: nothing },
  } satisfies Deps;
  return { app: createApp(deps), deps, $queryRaw };
}
const answer = (res: request.Response) => {
  const { date: _date, ...headers } = res.headers;
  return { status: res.status, text: res.text, headers };
};

describe("the public route", () => {
  // express-rate-limit reports the missing Redis on the console.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  beforeAll(() => void quiet.mockClear());
  afterAll(() => void quiet.mockRestore());

  it("sends the page with the plan's cache header and nothing for a session", async () => {
    const { app } = setup();
    const res = await request(app).get("/s/acme").set("Origin", "http://localhost:5173").set("Cookie", "ka_at=x");
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=30, stale-while-revalidate=30, stale-if-error=86400",
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-robots-tag": "noindex", "x-frame-options": "DENY",
    });
    for (const h of ["set-cookie", "vary", "etag", "x-powered-by", "x-request-id", "access-control-allow-origin"]) expect(res.headers[h], h).toBeUndefined();
    const head = await request(app).head("/s/acme");
    expect([head.status, head.headers["content-length"], head.text]).toEqual([200, String(Buffer.byteLength(res.text)), undefined]);
  });

  it("malformed equals unknown, without a query", async () => {
    const unknown = answer(await request(setup(async () => []).app).get("/s/nobody"));
    expect(unknown.status).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("public, max-age=10");
    expect(unknown.headers["content-security-policy"]).toBe(CSP);
    const { app, $queryRaw } = setup();
    const paths = [
      "/s", "/s/", "/s/a/b", "/s/acme//", "/s//acme/", "/s/Acme/", "/s/status/", "/s//evil.test/", "/s/evil.test/", "/s/%2fevil.test/", "/s/ab", "/s/Acme", "/s/-acme", "/s/acme-", `/s/${"a".repeat(41)}`, "/s/%zz", "/s/ac%6De",
      "/s//acme", "/s/status", "/s/api/v2/regions", "/s/healthz", "/s/a/b?x=1", "/s/Acme?x=1", "/s/_assets", "/s/_assets/", "/s/_assets/nope.css",
      "/s/_assets/..%2f..%2fpackage.json", "/s/_assets/page.css", "/s/_assets/__proto__", "/s/acme'--", "/s/favicon.ico",
    ];
    for (const path of paths) expect(answer(await request(app).get(path)), path).toEqual(unknown);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it("a query string redirects", async () => {
    const { app, $queryRaw } = setup();
    for (const path of ["/s/acme?x=1", "/s/acme?&", "/s/acme?next=//evil.test"]) {
      const res = await request(app).get(path).set("Host", "evil.test").set("X-Forwarded-Host", "evil.test");
      expect([res.status, res.headers.location]).toEqual([301, `${STATUS_URL}/acme`]);
      expect(res.text).not.toContain("evil");
    }
    expect($queryRaw).not.toHaveBeenCalled();
    // Without a status address there is nowhere to send them.
    expect((await request(setup(undefined, { KA_STATUS_URL: "" }).app).get("/s/acme?x=1")).status).toBe(200);
  });

  it("a slash at the end redirects to the address without it, on every host", async () => {
    const { app, $queryRaw } = setup();
    for (const [query, kept] of [["", ""], ["?x=1&y=/", "?x=1&y=/"], ["?//evil.test/", "?//evil.test/"]] as const) {
      const res = await request(app).get(`/s/acme/${query}`).set("Host", "evil.test").set("X-Forwarded-Host", "evil.test");
      expect([res.status, res.headers["cache-control"]]).toEqual([301, "public, max-age=300"]);
      const to = (visited: string) => new URL(res.headers.location!, visited + query).href;
      // Caddy adds the /s, so a visitor of the status host never sees it.
      expect(to("https://status.example.org/acme/")).toBe(`https://status.example.org/acme${kept}`);
      expect(to("http://localhost:3000/s/acme/")).toBe(`http://localhost:3000/s/acme${kept}`);
    }
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it("every page links its files from the root of the pages", async () => {
    for (const [url, root] of [[STATUS_URL, ""], ["http://localhost:3000/s", "/s"], ["", "/s"]] as const) {
      const { app } = setup(undefined, { KA_STATUS_URL: url });
      const failing = setup(() => Promise.reject(new Error("down")), { KA_STATUS_URL: url }).app;
      for (const res of [await request(app).get("/s/acme"), await request(app).get("/s/a/b/c"), await request(failing).get("/s/acme")]) {
        expect(res.text).toContain(`<link rel="stylesheet" href="${root}/_assets/${ASSETS.css}">`);
      }
    }
  });

  it("the API's own host doesn't serve pages", async () => {
    const get = (env: Record<string, string>, host: string, path = "/s/acme") =>
      request(setup(undefined, { NODE_ENV: "production", ...env }).app).get(path).set("Host", host).set("X-Forwarded-Host", "status.example.org");
    for (const host of ["status.example.org", "STATUS.example.org", "status.example.org:443"]) expect((await get({}, host)).status, host).toBe(200);
    const other = answer(await get({}, "api-v2.example.org"));
    expect(other).toEqual(answer(await request(setup(async () => []).app).get("/s/nobody")));
    for (const path of [`/s/_assets/${ASSETS.css}`, "/s/acme?x=1"]) expect(answer(await get({}, "api-v2.example.org", path))).toEqual(other);
    // Switched off.
    expect((await get({ KA_STATUS_URL: "" }, "status.example.org")).status).toBe(404);
  });

  it("a database error is 503 and not stored", async () => {
    const query = vi.fn<() => Promise<unknown[]>>().mockRejectedValueOnce(new Error("connection to db:5432 refused")).mockResolvedValue([RAW]);
    const { app } = setup(query);
    const res = await request(app).get("/s/acme");
    expect([res.status, res.headers["cache-control"]]).toEqual([503, "no-store"]);
    expect(res.text).not.toContain("5432");
    expect((await request(app).get("/s/acme")).status).toBe(200);
  });

  it("one render for 50 parallel requests", async () => {
    const { app, $queryRaw } = setup(() => new Promise((r) => setTimeout(r, 50, [RAW])));
    const server = app.listen(0);
    try {
      const all = await Promise.all(Array.from({ length: 50 }, () => request(server).get("/s/acme")));
      expect(new Set(all.map((r) => r.status))).toEqual(new Set([200]));
      expect($queryRaw).toHaveBeenCalledTimes(1);
    } finally {
      server.close();
    }
  });

  it("other methods are 405", async () => {
    const { app } = setup();
    for (const method of ["post", "put", "delete", "options"] as const) {
      const res = await request(app)[method]("/s/acme");
      expect([res.status, res.headers.allow, res.headers["access-control-allow-origin"]]).toEqual([405, "GET, HEAD", undefined]);
    }
  });

  it("serves its files for a year under a hashed name", async () => {
    const { app } = setup();
    const html = (await request(app).get("/s/acme")).text;
    for (const name of [ASSETS.css, ASSETS.js]) {
      expect(html).toContain(`"/_assets/${name}"`);
      expect(name).toMatch(/^[a-z]+\.[0-9a-f]{12}\.(css|js)$/);
    }
    const css = await request(app).get(`/s/_assets/${ASSETS.css}?x=1`);
    expect(css.headers).toMatchObject({
      "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff",
    });
    const fonts = [...css.text.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!);
    expect(fonts).toHaveLength(2);
    let total = css.text.length;
    for (const f of fonts) {
      const font = await request(app).get(`/s/_assets/${f}`).buffer(true).parse((r, done) => {
        const parts: Buffer[] = [];
        r.on("data", (d: Buffer) => parts.push(d)).on("end", () => done(null, Buffer.concat(parts)));
      });
      expect([font.status, font.headers["content-type"]]).toEqual([200, "font/woff2"]);
      expect((font.body as Buffer).subarray(0, 4).toString()).toBe("wOF2");
      total += (font.body as Buffer).length;
    }
    expect(total).toBeLessThan(40_000);
    // The font licences ship with the fonts, but aren't served.
    expect(readdirSync(new URL("../../../assets/status/", import.meta.url)).filter((f) => f.endsWith("LICENSE.txt"))).toHaveLength(2);
  });

  it("a change to the page drops it from memory, also when the commit's answer is lost", async () => {
    const { app, deps, $queryRaw } = setup();
    await request(app).get("/s/acme");
    await request(app).get("/s/acme");
    expect($queryRaw).toHaveBeenCalledTimes(1);
    const tx = {
      $queryRaw: async () => [{ slug: "acme" }],
      status_pages: { deleteMany: async () => ({ count: 1 }) },
    };
    deps.redis.set = (async () => "OK") as never;
    deps.prisma.$transaction = (async (run: (t: unknown) => Promise<unknown>) => {
      await run(tx);
      throw new Error("connection lost after the commit");
    }) as never;
    await expect(svc.deletePage(deps, "u", "p")).rejects.toThrow("connection lost");
    await request(app).get("/s/acme");
    expect($queryRaw).toHaveBeenCalledTimes(2);
  });
});
