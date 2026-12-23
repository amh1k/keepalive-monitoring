// Edge cases, end to end on the local stack (npm run dev:stack), as guests: limits, unsafe targets, a
// host that stops resolving, the break-it sequences that must NOT alert, isolation between guests, the
// public demo feed's fixed text, and the monitor lifecycle around an open incident. As a member: a port.
// No internet: every target is the chaos target, the nginx target or a reserved .invalid name.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Session, bodyOf, resetRateLimits, setChaos, sink, waitFor } from "./hooks.js";
import { closeDb, deleteUser, liveEvents, query, sleep } from "./stack.js";

const REGIONS = ["fra", "iad", "sin"];
const POLL_MS = 2000;

type Cell = { ok: boolean; errorClass: string | null; totalMs: number | null };
type DemoRound = { scheduledAt: string; verdict: string | null; regions: Record<string, Cell> };
type Demo = {
  sessionId: string;
  mode: string;
  modeSince: string;
  monitors: { chaos: string; sleepy: string; public: string };
  rounds: DemoRound[];
  incident: { id: string; status: string; openedAt: string; resolvedAt: string | null; summary: string | null } | null;
  feed: { id: string; event: "DOWN" | "RECOVERED"; status: string; summary: string }[];
  limits: { nextClickAt: string | null; clicksLeftThisHour: number };
};

const users: string[] = [];
let creating: Promise<unknown> = Promise.resolve();

/**
 * A guest whose calls survive the API's limits (1,200 per guest in 15 min, 5 new guests per IP an hour): every
 * request of this file comes from one IP, so a 429 RATE_LIMITED resets the counters and retries.
 */
class Guest extends Session {
  async call(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    for (let i = 0; ; i++) {
      const res = await super.call(path, init);
      if (res.status !== 429 || i >= 2) return res;
      const body = (await res.clone().json().catch(() => null)) as { error?: { code?: string } } | null;
      if (body?.error?.code !== "RATE_LIMITED") return res;
      await resetRateLimits();
    }
  }

  /** One at a time, each after a reset: one IP may start only 3 demo sessions a day (and 5 guests an hour). */
  static async create(): Promise<Guest> {
    const turn = creating.then(async () => {
      await resetRateLimits();
      const g = await Guest.guest();
      users.push(g.userId);
      return g;
    });
    creating = turn.catch(() => undefined);
    return turn;
  }

  demo = async () => (await this.json<{ demo: Demo }>("/api/v2/demo")).demo;

  /** Clicks a mode, waiting out the 5 s gap if needed. */
  async click(mode: string): Promise<Demo> {
    for (;;) {
      const res = await this.call("/api/v2/demo/chaos", { method: "POST", json: { mode } });
      if (res.status === 429) {
        const { error } = (await res.json()) as { error: { code: string; details?: { retryAfterMs?: number } } };
        if (error.code !== "CHAOS_TOO_FAST") throw new Error(`chaos ${mode}: 429 ${error.code}`);
        await sleep((error.details?.retryAfterMs ?? 1000) + 50);
        continue;
      }
      if (!res.ok) throw new Error(`chaos ${mode}: ${res.status} ${await res.text()}`);
      return ((await res.json()) as { demo: Demo }).demo;
    }
  }

  /** Closed demo rounds scheduled at or after `since`, oldest first. */
  async roundsSince(since: string): Promise<DemoRound[]> {
    const d = await this.demo();
    return d.rounds.filter((r) => r.verdict && Date.parse(r.scheduledAt) >= Date.parse(since)).reverse();
  }

  async errorOf(res: Response): Promise<{ status: number; code: string; details?: any }> {
    const body = (await res.json().catch(() => ({}))) as { error?: { code: string; details?: unknown } };
    return { status: res.status, code: body.error?.code ?? "", details: body.error?.details };
  }
}

/** Outbox rows of any kind for a user's channels: guests' own monitors must never get one. */
async function outboxRows(userId: string, monitorId?: string): Promise<number> {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM outbox o JOIN incidents i ON i.id = o.incident_id
     WHERE i.user_id = $1 ${monitorId ? "AND i.monitor_id = $2" : ""}`,
    monitorId ? [userId, monitorId] : [userId],
  );
  return rows[0].n;
}

/** The scheduler's jitter (services/scheduler Jitter): FNV-1a 64 of the id, mod the interval, in ms. */
function jitterMs(monitorId: string, intervalMs: number): number {
  let h = 0xcbf29ce484222325n;
  for (const b of Buffer.from(monitorId)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return Number(h % BigInt(intervalMs));
}

/** Waits until `now` is at least `afterMs` past the monitor's last regular slot and `beforeMs` from the next. */
async function awayFromRegularSlot(monitorId: string, intervalS: number, afterMs: number, beforeMs: number) {
  const iv = intervalS * 1000;
  const j = jitterMs(monitorId, iv);
  for (;;) {
    const sinceSlot = (((Date.now() - j) % iv) + iv) % iv;
    if (sinceSlot >= afterMs && iv - sinceSlot >= beforeMs) return;
    await sleep(sinceSlot < afterMs ? afterMs - sinceSlot : iv - sinceSlot + afterMs);
  }
}

const startedAt = new Date().toISOString();
/** Monitor names the guests typed; none may ever reach the public demo feed. */
const typedNames: string[] = [];

describe.sequential("edges", () => {
  beforeAll(async () => {
    await resetRateLimits();
  });

  afterAll(async () => {
    for (const id of users) await deleteUser(id).catch(() => {});
    await closeDb();
  });

  describe.concurrent("as guests", () => {
    it("guest limits: 3 own monitors besides the demo set, then 409; demo monitors are read-only", async ({ expect }) => {
      const g = await Guest.create();
      const demo = await g.demo();
      const demoIds = Object.values(demo.monitors);
      expect(demoIds.every(Boolean)).toBe(true);
      expect((await g.json("/api/v2/monitors")).monitors).toHaveLength(3);

      // Guests run at most every 60 s.
      const fast = await g.call("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "fast", target: "http://target/", intervalS: 30 } });
      expect(await g.errorOf(fast)).toMatchObject({ status: 400, code: "VALIDATION_FAILED" });

      for (let i = 1; i <= 3; i++) {
        await g.json("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: `own ${i}`, target: "http://target/", intervalS: 60 } });
      }
      const fourth = await g.call("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "own 4", target: "http://target/", intervalS: 60 } });
      expect(await g.errorOf(fourth)).toMatchObject({ status: 409, code: "LIMIT_REACHED" });
      expect((await g.json("/api/v2/monitors")).monitors).toHaveLength(6);

      for (const id of demoIds) {
        for (const [method, path, json] of [
          ["PATCH", `/api/v2/monitors/${id}`, { name: "mine now" }],
          ["POST", `/api/v2/monitors/${id}/pause`, undefined],
          ["POST", `/api/v2/monitors/${id}/resume`, undefined],
          ["DELETE", `/api/v2/monitors/${id}`, undefined],
        ] as const) {
          const res = await g.call(path, { method, json });
          expect(await g.errorOf(res), `${method} ${path}`).toMatchObject({ status: 403, code: "DEMO_MONITOR_READONLY" });
        }
        // Still readable, unchanged.
        expect((await g.json(`/api/v2/monitors/${id}`)).monitor.name).not.toBe("mine now");
      }
      // Guests can't add alerting either.
      const pol = await g.call(`/api/v2/monitors/${demo.monitors.chaos}/policies`, { method: "PUT", json: { policies: [] } });
      expect(await g.errorOf(pol)).toMatchObject({ status: 403, code: "GUEST_NOT_ALLOWED" });
      const ch = await g.call("/api/v2/channels", { method: "POST", json: { type: "WEBHOOK", name: "h", config: { url: "http://hooksink:8090/webhook" } } });
      expect(await g.errorOf(ch)).toMatchObject({ status: 403, code: "GUEST_NOT_ALLOWED" });
    });

    it("unsafe targets are refused with their error code, and nothing is created", async ({ expect }) => {
      const g = await Guest.create();
      const cases: [string, string][] = [
        ["http://127.0.0.1/", "UNSAFE_TARGET"],
        ["http://127.1/", "UNSAFE_TARGET"],
        ["http://2130706433/", "UNSAFE_TARGET"], // 127.0.0.1 as one decimal number
        ["http://0x7f000001/", "UNSAFE_TARGET"],
        ["http://0.0.0.0/", "UNSAFE_TARGET"],
        ["http://localhost/", "VALIDATION_FAILED"],
        ["http://LOCALHOST./", "VALIDATION_FAILED"],
        ["http://169.254.169.254/latest/meta-data/", "UNSAFE_TARGET"],
        ["http://metadata.google.internal/", "VALIDATION_FAILED"],
        ["http://[::1]/", "UNSAFE_TARGET"],
        ["http://[::ffff:127.0.0.1]/", "UNSAFE_TARGET"],
        ["http://[fe80::1]/", "UNSAFE_TARGET"],
        ["http://10.1.2.3/", "UNSAFE_TARGET"],
        ["http://192.168.1.1/", "UNSAFE_TARGET"],
        ["http://100.64.0.1/", "UNSAFE_TARGET"], // CGNAT
        ["http://db:5432/", "UNSAFE_TARGET"], // a compose service off the allowed subnet
        ["http://redis:6379/", "UNSAFE_TARGET"],
        ["http://ka-e2e-nx.invalid/", "UNSAFE_TARGET"], // can't be resolved, so can't be checked
        ["ftp://example.com/", "VALIDATION_FAILED"],
        ["file:///etc/passwd", "VALIDATION_FAILED"],
        ["javascript:alert(1)", "VALIDATION_FAILED"],
        ["http://user:pw@example.com/", "VALIDATION_FAILED"],
      ];
      for (const [target, code] of cases) {
        const res = await g.call("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "unsafe", target, intervalS: 60 } });
        expect(await g.errorOf(res), target).toMatchObject({ status: 400, code });
      }
      // An update to an unsafe target is refused the same way and leaves the monitor as it was.
      const { monitor } = await g.json("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "safe", target: "http://target/", intervalS: 60 } });
      const patch = await g.call(`/api/v2/monitors/${monitor.id}`, { method: "PATCH", json: { target: "http://169.254.169.254/" } });
      expect(await g.errorOf(patch)).toMatchObject({ status: 400, code: "UNSAFE_TARGET" });
      expect((await g.json(`/api/v2/monitors/${monitor.id}`)).monitor.target).toBe("http://target/");

      const { rows } = await query("SELECT target FROM monitors WHERE user_id = $1 AND NOT is_demo", [g.userId]);
      expect(rows.map((r) => r.target)).toEqual(["http://target/"]);
    });

    it("a host that stops resolving: DNS_NXDOMAIN from every region, an incident with the DNS diagnosis, no alert", async ({ expect }) => {
      const g = await Guest.create();
      // The API refuses names it can't resolve, so the name goes away after creation, as an expired
      // domain would: the row is changed underneath, then an ordinary PATCH makes the scheduler reload it.
      const name = `@everyone **typed-${randomUUID().slice(0, 8)}** [x](https://evil.example)`;
      typedNames.push(name);
      const { monitor } = await g.json("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "dns", target: "http://target/", intervalS: 60 } });
      await query("UPDATE monitors SET target = 'http://ka-e2e-gone.invalid/' WHERE id = $1", [monitor.id]);
      await g.json(`/api/v2/monitors/${monitor.id}`, { method: "PATCH", json: { name, failureThreshold: 1 } });

      const latest = await waitFor("DNS_NXDOMAIN from all regions", 100_000, async () => {
        const m = (await g.json(`/api/v2/monitors/${monitor.id}`)).monitor;
        const nx = m.latest.filter((l: any) => l.errorClass === "DNS_NXDOMAIN");
        return nx.length === 3 ? m : undefined;
      }, POLL_MS);
      expect(latest.state.verdict).toBe("DOWN");
      for (const l of latest.latest) {
        expect(l.ok).toBe(false);
        expect(l.errorDetail).toMatch(/no such host/);
        expect(l.connectMs).toBeNull(); // it never got as far as connecting
      }
      const inc = await waitFor("an incident", 60_000, async () =>
        (await g.json(`/api/v2/incidents?status=open&monitorId=${monitor.id}`)).incidents[0], POLL_MS);
      expect(inc.errorClass).toBe("DNS_NXDOMAIN");
      expect(inc.failingRegions.sort()).toEqual(REGIONS);
      expect(inc.summary).toBe("Down in all 3 regions with DNS_NXDOMAIN. DNS lookups fail, so clients can't find the server.");
      // A guest's own monitor has no policy (D55): an incident, but no alert row anywhere.
      const detail = (await g.json(`/api/v2/incidents/${inc.id}`)).incident;
      expect(detail.alerts).toEqual([]);
      expect(detail.timeline[0].kind).toBe("OPENED");
      expect(await outboxRows(g.userId, monitor.id)).toBe(0);
    });

    it("down_region in each region in turn: DEGRADED, never an incident or a feed row", async ({ expect }) => {
      const g = await Guest.create();
      const first = await g.click("down_region:fra");
      for (const r of REGIONS) {
        const d = r === "fra" ? first : await g.click(`down_region:${r}`);
        const rounds = await waitFor(`2 DEGRADED rounds with ${r} failing`, 45_000, async () => {
          const rs = (await g.roundsSince(d.modeSince)).filter((x) => x.regions[r] && !x.regions[r].ok);
          return rs.length >= 2 ? rs : undefined;
        }, POLL_MS);
        for (const x of rounds) {
          expect(x.verdict).toBe("DEGRADED");
          expect(x.regions[r]!.errorClass).toBe("HTTP_5XX");
          expect(REGIONS.filter((o) => o !== r).every((o) => x.regions[o]?.ok)).toBe(true);
        }
      }
      await sleep(10_000);
      const d = await g.demo();
      expect(d.incident).toBeNull();
      expect(d.feed).toEqual([]);
      expect((await g.json(`/api/v2/incidents?monitorId=${d.monitors.chaos}`)).incidents).toEqual([]);
      expect(await outboxRows(g.userId)).toBe(0);
    });

    it("flaky:30 over 6 rounds: at most one region fails per round, never an incident", async ({ expect }) => {
      const g = await Guest.create();
      const d = await g.click("flaky:30");
      const rounds = await waitFor("6 rounds", 90_000, async () => {
        const rs = await g.roundsSince(d.modeSince);
        return rs.length >= 6 ? rs : undefined;
      }, POLL_MS);
      for (const x of rounds) {
        const failing = REGIONS.filter((r) => x.regions[r] && !x.regions[r].ok);
        expect(failing.length, JSON.stringify(x)).toBeLessThanOrEqual(1);
        expect(x.verdict).toBe(failing.length ? "DEGRADED" : "UP");
      }
      const after = await g.demo();
      expect(after.incident).toBeNull();
      expect(after.feed).toEqual([]);
    });

    it("down_all then healthy before the second bad round: no incident and no alert", async ({ expect }) => {
      const g = await Guest.create();
      const { monitors } = await g.demo();
      // Keep the demo monitor's next regular 60 s round out of the 5 s window between the clicks.
      await awayFromRegularSlot(monitors.chaos, 60, 8_000, 25_000);
      const down = await g.click("down_all");
      const healthy = await g.click("healthy");
      expect(Date.parse(healthy.modeSince) - Date.parse(down.modeSince)).toBeLessThan(10_000); // before the first follow-up
      const rounds = await waitFor("3 UP rounds after healthy", 45_000, async () => {
        const rs = (await g.roundsSince(healthy.modeSince)).filter((x) => x.verdict === "UP");
        return rs.length >= 3 ? rs : undefined;
      }, POLL_MS);
      expect(rounds.length).toBeGreaterThanOrEqual(3);
      const all = await g.roundsSince(down.modeSince);
      expect(all.filter((x) => x.verdict === "DOWN").length).toBeLessThanOrEqual(1);
      const d = await g.demo();
      expect(d.incident).toBeNull();
      expect(d.feed).toEqual([]);
      expect(await outboxRows(g.userId)).toBe(0);
    });

    it("an incident's life: one DOWN, ack twice, TLS breaks while down, healthy resolves with one RECOVERED", async ({ expect }) => {
      const g = await Guest.create();
      const down = await g.click("down_all");
      const inc = await waitFor("an open incident", 45_000, async () => {
        const d = await g.demo();
        return d.incident && !d.incident.resolvedAt ? d.incident : undefined;
      }, POLL_MS);
      expect(Date.parse(inc.openedAt)).toBeGreaterThanOrEqual(Date.parse(down.modeSince));
      expect(inc.summary).toBe(
        "Down in all 3 regions with HTTP_5XX. The server answers, but with 5xx errors: the application is failing.",
      );
      await waitFor("the DOWN feed row delivered", 30_000, async () =>
        (await g.demo()).feed.some((f) => f.event === "DOWN" && f.status === "DELIVERED") ? true : undefined, POLL_MS);

      // Acknowledge in the app, twice: the second is harmless and writes nothing (D63).
      const a1 = (await g.json(`/api/v2/incidents/${inc.id}/ack`, { method: "POST" })).incident;
      const a2 = (await g.json(`/api/v2/incidents/${inc.id}/ack`, { method: "POST" })).incident;
      expect(a1.status).toBe("ACKNOWLEDGED");
      expect(a2.status).toBe("ACKNOWLEDGED");
      expect(a2.acknowledgedAt).toBe(a1.acknowledgedAt);
      const acks = (await g.json(`/api/v2/incidents/${inc.id}`)).incident.timeline.filter((e: any) => e.kind === "ACKNOWLEDGED");
      expect(acks).toHaveLength(1);
      expect(acks[0].actor).toBe("user");

      // The certificate breaks while it is still down: the same incident, no second DOWN.
      const tls = await g.click("tls_expired");
      expect((await g.json(`/api/v2/monitors/${tls.monitors.chaos}`)).monitor.target).toBe(`https://chaos:8443/t/${tls.sessionId}`);
      await waitFor("a round with TLS_EXPIRED everywhere", 45_000, async () =>
        (await g.roundsSince(tls.modeSince)).some((x) => REGIONS.every((r) => x.regions[r]?.errorClass === "TLS_EXPIRED"))
          ? true : undefined, POLL_MS);
      await sleep(10_000);
      let d = await g.demo();
      expect(d.incident?.id).toBe(inc.id);
      expect(d.incident?.resolvedAt).toBeNull();
      expect(d.feed.filter((f) => f.event === "DOWN")).toHaveLength(1);
      const open = (await g.json(`/api/v2/incidents?status=open&monitorId=${d.monitors.chaos}`)).incidents;
      expect(open.map((i: any) => i.id)).toEqual([inc.id]);
      // The summary is written once, when the incident opens (spec 4.3).
      expect(open[0].summary).toBe(inc.summary);

      // Restore: an acknowledged incident still resolves on its own, with exactly one RECOVERED.
      const healthy = await g.click("healthy");
      expect((await g.json(`/api/v2/monitors/${healthy.monitors.chaos}`)).monitor.target).toBe(`http://chaos:8080/t/${healthy.sessionId}`);
      await waitFor("resolved and RECOVERED delivered", 60_000, async () => {
        d = await g.demo();
        return d.incident?.resolvedAt && d.feed.some((f) => f.event === "RECOVERED" && f.status === "DELIVERED") ? true : undefined;
      }, POLL_MS);
      await sleep(10_000);
      d = await g.demo();
      expect(d.feed.filter((f) => f.event === "RECOVERED")).toHaveLength(1);
      expect(d.feed.filter((f) => f.event === "DOWN")).toHaveLength(1);
      expect(d.feed.find((f) => f.event === "RECOVERED")!.summary).toMatch(/^Recovered after .+\. It was failing with HTTP_5XX\.$/);
      const done = (await g.json(`/api/v2/incidents/${inc.id}`)).incident;
      expect(done.status).toBe("RESOLVED");
      expect(done.acknowledgedAt).toBe(a1.acknowledgedAt);
      expect(done.timeline.map((e: any) => e.kind)).toEqual(expect.arrayContaining(["OPENED", "ACKNOWLEDGED", "RESOLVED"]));
      expect(done.alerts.map((a: any) => a.event).sort()).toEqual(["DOWN", "RECOVERED"]);
    });

    it("tls_expired from healthy: TLS_EXPIRED everywhere, the certificate's date, and the TLS diagnosis", async ({ expect }) => {
      const g = await Guest.create();
      const d = await g.click("tls_expired");
      const inc = await waitFor("an incident", 45_000, async () => {
        const x = await g.demo();
        return x.incident && !x.incident.resolvedAt ? x.incident : undefined;
      }, POLL_MS);
      expect(inc.summary).toBe("Down in all 3 regions with TLS_EXPIRED. The TLS certificate has expired, so browsers refuse the site.");
      const { monitor } = await g.json(`/api/v2/monitors/${d.monitors.chaos}`);
      expect(monitor.latest.map((l: any) => l.errorClass)).toEqual(["TLS_EXPIRED", "TLS_EXPIRED", "TLS_EXPIRED"]);
      const feed = await waitFor("the DOWN feed row", 30_000, async () =>
        (await g.demo()).feed.find((f) => f.event === "DOWN"), POLL_MS);
      expect(feed.summary).toBe(inc.summary);
    });

    it("clicks: one per 5 s (429 CHAOS_TOO_FAST, mode unchanged), unknown modes and session ids refused", async ({ expect }) => {
      const g = await Guest.create();
      const first = await g.click("down_region:fra");
      expect(first.mode).toBe("down_region:fra");
      expect(first.limits.clicksLeftThisHour).toBe(29);
      expect(Date.parse(first.limits.nextClickAt!)).toBeGreaterThan(Date.now());
      const res = await g.call("/api/v2/demo/chaos", { method: "POST", json: { mode: "down_all" } });
      const err = await g.errorOf(res);
      expect(err).toMatchObject({ status: 429, code: "CHAOS_TOO_FAST" });
      expect(err.details.retryAfterMs).toBeGreaterThan(0);
      expect(err.details.retryAfterMs).toBeLessThanOrEqual(5000);
      const after = await g.demo();
      expect(after.mode).toBe("down_region:fra");
      expect(after.modeSince).toBe(first.modeSince);
      expect(after.limits.clicksLeftThisHour).toBe(29);
      const { rows } = await query("SELECT mode FROM chaos_truth WHERE session_id = $1 ORDER BY at", [first.sessionId]);
      expect(rows.map((r) => r.mode)).toEqual(["healthy", "down_region:fra"]);

      for (const json of [{ mode: "sleepy" }, { mode: "slow:99" }, { mode: "down_region:xyz" }, {}, { mode: "healthy", sessionId: randomUUID() }]) {
        const bad = await g.call("/api/v2/demo/chaos", { method: "POST", json });
        expect(await g.errorOf(bad), JSON.stringify(json)).toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
      }
      // No Origin header: refused before anything else (CSRF, spec 11).
      const noOrigin = await fetch(`${process.env.KA_E2E_API_URL ?? "http://localhost:3000"}/api/v2/demo/chaos`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "healthy" }),
      });
      expect(noOrigin.status).toBe(403);
      expect((await g.demo()).mode).toBe("down_region:fra");
    });

    it("isolation: guest A's outage never reaches guest B, and B can't read or change A's things", async ({ expect }) => {
      const [a, b] = await Promise.all([Guest.create(), Guest.create()]);
      const bBefore = await b.demo();
      const aDown = await a.click("down_all");
      expect(aDown.sessionId).not.toBe(bBefore.sessionId);
      const inc = await waitFor("A's incident", 45_000, async () => (await a.demo()).incident ?? undefined, POLL_MS);

      const bNow = await b.demo();
      expect(bNow.mode).toBe("healthy");
      expect(bNow.incident).toBeNull();
      expect(bNow.feed).toEqual([]);
      expect(bNow.rounds.filter((r) => r.verdict && r.verdict !== "UP")).toEqual([]);
      expect((await b.json("/api/v2/incidents")).incidents).toEqual([]);

      const aIds = Object.values(aDown.monitors);
      for (const [method, path] of [
        ["GET", `/api/v2/incidents/${inc.id}`],
        ["POST", `/api/v2/incidents/${inc.id}/ack`],
        ...aIds.flatMap((id) => [
          ["GET", `/api/v2/monitors/${id}`], ["GET", `/api/v2/monitors/${id}/rounds`], ["GET", `/api/v2/monitors/${id}/checks`],
          ["PATCH", `/api/v2/monitors/${id}`], ["DELETE", `/api/v2/monitors/${id}`], ["GET", `/api/v2/live?monitors=${id}`],
        ]),
      ] as const) {
        const res = await b.call(path, { method, json: method === "PATCH" ? { name: "B was here" } : undefined });
        expect(await b.errorOf(res), `${method} ${path}`).toMatchObject({ status: 404, code: "NOT_FOUND" });
      }
      // B's own and A's monitors together on one stream: refused as a whole.
      const mixed = await b.call(`/api/v2/live?monitors=${bNow.monitors.chaos},${aDown.monitors.chaos}`);
      expect(mixed.status).toBe(404);
      expect((await a.json(`/api/v2/incidents/${inc.id}`)).incident.status).toBe("OPEN");
      await a.click("healthy");
    });

    it("live: the guest's SSE stream delivers each round of the demo monitor", async ({ expect }) => {
      const g = await Guest.create();
      const { monitors } = await g.demo();
      const live = await liveEvents(monitors.chaos, (p, init) => g.call(p, init));
      try {
        await g.click("down_region:iad");
        const deadline = Date.now() + 30_000;
        for (;;) {
          const ev = await live.next(Math.max(1, deadline - Date.now()));
          if (ev.event !== "live" || ev.data.monitorId !== monitors.chaos) continue;
          // Proto3 JSON leaves out a false `ok`, so a failing chip has no `ok` at all.
          if (!ev.data.regions?.iad || ev.data.regions.iad.ok === true) continue;
          expect(ev.data.verdict).toMatch(/DEGRADED/);
          expect(Object.keys(ev.data.regions).sort()).toEqual(REGIONS);
          break;
        }
      } finally {
        live.close();
      }
    });

    describe.sequential("a guest's own monitor around an open incident", () => {
      let g: Guest;
      const target = randomUUID();
      let monitorId = "";
      let incidentId = "";
      const deadTarget = randomUUID();
      let deadMonitor = "";
      let deadIncident = "";

      const openIncident = async (id: string) =>
        waitFor("an open incident", 100_000, async () =>
          (await g.json(`/api/v2/incidents?status=open&monitorId=${id}`)).incidents[0]?.id as string | undefined, POLL_MS);
      const closed = async (id: string) =>
        (await query<{ n: number }>("SELECT count(*)::int AS n FROM rounds WHERE monitor_id = $1 AND closed_at IS NOT NULL", [id])).rows[0]!.n;

      beforeAll(async () => {
        g = await Guest.create();
        await setChaos(target, "down_all");
        await setChaos(deadTarget, "down_all");
        const make = async (t: string, name: string) =>
          (await g.json("/api/v2/monitors", {
            method: "POST",
            json: { type: "HTTP", name, target: `http://chaos:8080/t/${t}`, intervalS: 60, failureThreshold: 1, recoveryThreshold: 1 },
          })).monitor.id as string;
        monitorId = await make(target, "paused while down");
        deadMonitor = await make(deadTarget, "deleted while down");
        [incidentId, deadIncident] = await Promise.all([openIncident(monitorId), openIncident(deadMonitor)]);
      });

      afterAll(async () => {
        await setChaos(target, null);
        await setChaos(deadTarget, null);
      });

      it("pause while DOWN: no rounds, the incident stays open; resume once fixed: it resolves", async ({ expect }) => {
        expect(await outboxRows(g.userId, monitorId)).toBe(0);
        const paused = (await g.json(`/api/v2/monitors/${monitorId}/pause`, { method: "POST" })).monitor;
        expect(paused.pausedAt).not.toBeNull();
        await sleep(5_000); // a round already sent may still close
        const before = await closed(monitorId);
        await sleep(70_000); // more than one interval
        expect(await closed(monitorId)).toBe(before);
        const inc = (await g.json(`/api/v2/incidents/${incidentId}`)).incident;
        expect(inc.status).toBe("OPEN");

        await setChaos(target, null);
        expect((await g.json(`/api/v2/monitors/${monitorId}/resume`, { method: "POST" })).monitor.pausedAt).toBeNull();
        const resolved = await waitFor("the incident resolves", 100_000, async () => {
          const i = (await g.json(`/api/v2/incidents/${incidentId}`)).incident;
          return i.status === "RESOLVED" ? i : undefined;
        }, POLL_MS);
        expect(resolved.resolvedAt).not.toBeNull();
        expect((await g.json(`/api/v2/incidents?monitorId=${monitorId}`)).incidents).toHaveLength(1);
        expect(await outboxRows(g.userId, monitorId)).toBe(0);
      });

      it("delete while DOWN: 204, no more rounds, and its incident is deleted with it", async ({ expect }) => {
        const res = await g.call(`/api/v2/monitors/${deadMonitor}`, { method: "DELETE" });
        expect(res.status).toBe(204);
        expect((await g.call(`/api/v2/monitors/${deadMonitor}`)).status).toBe(404);
        expect((await g.call(`/api/v2/incidents/${deadIncident}`)).status).toBe(404);
        const open = (await g.json("/api/v2/incidents?status=open")).incidents.map((i: any) => i.id);
        expect(open).not.toContain(deadIncident);
        await sleep(5_000);
        const before = await closed(deadMonitor);
        await sleep(65_000);
        expect(await closed(deadMonitor)).toBe(before);
        // The evaluator never opens a new one for the deleted monitor.
        const { rows } = await query("SELECT count(*)::int AS n FROM incidents WHERE monitor_id = $1", [deadMonitor]);
        expect(rows[0].n).toBe(0);
      });
    });
  });

  // The stack's API has KA_PORT_CHECKS=on. The chaos target listens on 8080 and 8443 only.
  it("a closed port opens an incident", async () => {
    await resetRateLimits();
    const m = await Session.member();
    users.push(m.userId);
    const path = `/webhook/port-${randomUUID()}`;
    const { channel } = await m.json("/api/v2/channels", {
      method: "POST", json: { type: "WEBHOOK", name: "Hook", config: { url: `http://hooksink:8090${path}` } },
    });
    const { monitor } = await m.json("/api/v2/monitors", {
      method: "POST",
      json: { type: "TCP", name: "port", target: "CHAOS:8080", intervalS: 30, regions: REGIONS, failureThreshold: 1, recoveryThreshold: 1 },
    });
    expect(monitor.target).toBe("chaos:8080");
    await m.json(`/api/v2/monitors/${monitor.id}/policies`, {
      method: "PUT", json: { policies: [{ channelId: channel.id, events: ["DOWN", "RECOVERED"] }] },
    });
    const current = async () => (await m.json(`/api/v2/monitors/${monitor.id}`)).monitor;
    const up = await waitFor("UP from every region", 100_000, async () => {
      const x = await current();
      return x.state?.verdict === "UP" && x.latest.filter((l: any) => l.ok).length === 3 ? x : undefined;
    }, POLL_MS);
    for (const l of up.latest) {
      expect(l.dnsMs).not.toBeNull();
      expect(l.connectMs).not.toBeNull();
      expect([l.tlsMs, l.ttfbMs, l.statusCode]).toEqual([null, null, null]);
    }

    await m.json(`/api/v2/monitors/${monitor.id}`, { method: "PATCH", json: { target: "chaos:8081" } });
    const inc = await waitFor("an incident", 100_000, async () =>
      (await m.json(`/api/v2/incidents?status=open&monitorId=${monitor.id}`)).incidents[0], POLL_MS);
    expect(inc.errorClass).toBe("TCP_REFUSED");
    expect(inc.summary).toMatch(/TCP_REFUSED\. The server refuses connections: nothing is listening on that port\.$/);
    const alerts = async (event: string) =>
      (await sink.requests(path)).filter((r) => r.headers["X-Keepalive-Event"]?.[0] === event);
    await waitFor("the DOWN alert", 30_000, async () => ((await alerts("DOWN")).length > 0 ? true : undefined));
    await sleep(35_000); // one more closed round: no second alert
    expect(await alerts("DOWN")).toHaveLength(1);
    expect(await alerts("RECOVERED")).toHaveLength(0);

    await m.json(`/api/v2/monitors/${monitor.id}`, { method: "PATCH", json: { target: "chaos:8080" } });
    await waitFor("the incident resolves", 100_000, async () =>
      (await m.json(`/api/v2/incidents/${inc.id}`)).incident.status === "RESOLVED" ? true : undefined, POLL_MS);
    await waitFor("the RECOVERED alert", 30_000, async () => ((await alerts("RECOVERED")).length > 0 ? true : undefined));
    await sleep(35_000);
    expect(await alerts("RECOVERED")).toHaveLength(1);
    expect(await alerts("DOWN")).toHaveLength(1);
    expect((await m.json(`/api/v2/incidents?monitorId=${monitor.id}`)).incidents).toHaveLength(1);
  });

  it("the public demo feed: fixed text, the demo host, no links, never a typed name", async () => {
    const reqs = (await sink.requests("/discord")).filter((r) => r.at >= startedAt);
    expect(reqs.length).toBeGreaterThanOrEqual(3); // the life cycle's DOWN and RECOVERED, the TLS DOWN, isolation's DOWN
    for (const r of reqs) {
      const b = bodyOf(r);
      expect(b.allowed_mentions).toEqual({ parse: [] });
      expect(b.content).toBeUndefined();
      expect(b.embeds).toHaveLength(1);
      const [e] = b.embeds;
      expect(e.title).toMatch(/^(DOWN|RECOVERED) · Demo target$/);
      expect(e.url).toBeUndefined();
      expect(e.description).not.toMatch(/\/ack\/|\/incidents\/|localhost:5173/);
      for (const f of e.fields) expect(["Host", "Regions failing"]).toContain(f.name);
      expect(e.fields.find((f: any) => f.name === "Host")?.value).toBe("chaos"); // the host of KA_DEMO_TARGET_URL
      for (const n of typedNames) expect(r.body).not.toContain(n.match(/typed-[0-9a-f]+/)![0]);
    }
    expect(typedNames.length).toBeGreaterThan(0);
  });
});
