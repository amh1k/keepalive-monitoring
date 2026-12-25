// End to end against the local stack (npm run dev:stack): scheduler -> probes -> ka:results ->
// evaluator -> TimescaleDB -> SSE, with both leaders killed along the way.
import { afterAll, describe, expect, it } from "vitest";
import { bodyOf, confirmationToken, sink } from "./hooks.js";
import { API_URL, apiJson, closeDb, closedRounds, compose, deleteUser, leader, liveEvents, sleep, type Round } from "./stack.js";

const INTERVAL_S = 30;
const up = (v: unknown) => v === "UP" || v === "VERDICT_UP";

async function waitFor<T>(what: string, timeoutMs: number, fn: () => Promise<T | undefined>, everyMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

/**
 * Whether the ping address has answered without a gap for `forMs`: the last success is recent and the newest gap ended
 * before that time. Both are what the scheduler itself judges by (services/scheduler, ingest.go).
 */
async function pingAddressHealthy(forMs: number): Promise<boolean> {
  const redis = async (...args: string[]) => (await compose("exec", "-T", "redis", "redis-cli", ...args)).trim();
  const okAt = Number(await redis("GET", "ka:hb:ingest_ok_at"));
  const newestGap = await redis("ZREVRANGE", "ka:hb:gaps", "0", "0"); // "<fromMs>-<toMs>", or nothing
  const gapEnd = newestGap ? Number(newestGap.split("-")[1]) : 0;
  return okAt > 0 && Date.now() - okAt < 25_000 && Date.now() - gapEnd > forMs;
}

describe.sequential("pipeline", () => {
  let monitorId = "";
  let userId = "";
  afterAll(async () => {
    if (userId) await deleteUser(userId);
    await closeDb();
  });

  it("registers and creates a monitor", async () => {
    const email = `e2e-${Date.now()}@example.com`;
    const { user } = await apiJson("/api/v2/auth/register", { method: "POST", json: { email, password: "e2e-password-123" } });
    userId = user.id;
    // A member only once the emailed link is clicked (30 s intervals are for members).
    await apiJson("/api/v2/auth/confirm-email", { method: "POST", json: { token: await confirmationToken(email) } });
    const { monitor } = await apiJson("/api/v2/monitors", {
      method: "POST",
      json: { type: "HTTP", name: "e2e target", target: "http://target/", intervalS: INTERVAL_S, regions: ["fra", "iad", "sin"] },
    });
    monitorId = monitor.id;
  });

  it("fast lane: a closed UP round within 15 s, with the phase waterfall", async () => {
    const t0 = Date.now();
    const round = await waitFor("the fast-lane round", 15_000, async () => (await closedRounds(monitorId))[0]);
    console.log(`fast lane: first closed round after ${Date.now() - t0} ms`);
    expect(up(round.verdict)).toBe(true);
    expect(round.reporting).toBe(3);

    const { monitor } = await apiJson(`/api/v2/monitors/${monitorId}`);
    expect(monitor.latest.map((l: any) => l.region).sort()).toEqual(["fra", "iad", "sin"]);
    for (const l of monitor.latest) {
      for (const k of ["dnsMs", "connectMs", "ttfbMs", "totalMs"]) expect(l[k], `${l.region} ${k}`).toEqual(expect.any(Number));
      expect(l.tlsMs).toBeNull();
    }
  });

  it("live: an SSE update with verdict UP and three region chips within 45 s", async () => {
    const live = await liveEvents(monitorId);
    try {
      const deadline = Date.now() + 45_000;
      for (;;) {
        const ev = await live.next(Math.max(1, deadline - Date.now()));
        if (ev.event !== "live" || ev.data.monitorId !== monitorId) continue;
        expect(up(ev.data.verdict)).toBe(true);
        expect(Object.keys(ev.data.regions).sort()).toEqual(["fra", "iad", "sin"]);
        break;
      }
    } finally {
      live.close();
    }
  });

  for (const kind of ["scheduler", "evaluator"] as const) {
    it(`failover: the other ${kind} takes over within 5 s`, async () => {
      const old = await waitFor(`a ${kind} leader`, 30_000, async () => (await leader(kind)) ?? undefined);
      await compose("kill", old);
      const t0 = Date.now();
      let next: string | null = null;
      while (Date.now() - t0 < 5_000) {
        next = await leader(kind);
        if (next && next !== old) break;
        await sleep(100);
      }
      const took = Date.now() - t0;
      console.log(`${kind} failover: ${old} -> ${next} in ${took} ms`);
      expect(next).not.toBeNull();
      expect(next).not.toBe(old);
      expect(took).toBeLessThan(5_000);

      await compose("start", old);
      const before = (await closedRounds(monitorId)).length;
      await waitFor("two more closed rounds", 3 * INTERVAL_S * 1000 + 30_000, async () =>
        (await closedRounds(monitorId)).length >= before + 2 ? true : undefined, 2_000);
    });
  }

  it("no lost results: every grid round after the fast lane is there, UP, with 3 reporting", async () => {
    const rounds: Round[] = (await closedRounds(monitorId)).slice(1);
    console.log(`rounds checked: ${rounds.length}`);
    expect(rounds.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < rounds.length; i++) {
      expect(Date.parse(rounds[i].scheduledAt) - Date.parse(rounds[i - 1].scheduledAt), `gap before ${rounds[i].scheduledAt}`)
        .toBe(INTERVAL_S * 1000);
    }
    for (const r of rounds) {
      expect(up(r.verdict), `${r.scheduledAt} verdict ${r.verdict}`).toBe(true);
      expect(r.reporting, `${r.scheduledAt} reporting`).toBe(3);
    }
  });

  it("a missed run alerts and a ping recovers", async () => {
    const path = `/webhook/cron-${Date.now()}`;
    const { monitor, pingUrl } = await apiJson("/api/v2/monitors", {
      method: "POST",
      json: { type: "HEARTBEAT", name: "e2e cron job", periodS: 60, graceS: 0 },
    });
    const { channel } = await apiJson("/api/v2/channels", {
      method: "POST",
      json: { type: "WEBHOOK", name: "Cron hook", config: { url: `http://hooksink:8090${path}` } },
    });
    await apiJson(`/api/v2/monitors/${monitor.id}/policies`, {
      method: "PUT",
      json: { policies: [{ channelId: channel.id, events: ["DOWN", "RECOVERED"] }] },
    });
    const hooks = async (event: string) => (await sink.requests(path)).filter((r) => r.headers["X-Keepalive-Event"]?.[0] === event);
    const runs = async (verdict: string) => (await closedRounds(monitor.id)).filter((r) => r.verdict === verdict);
    // Pinged as a job does it: no cookies and no Origin.
    const ping = async () => {
      const res = await fetch(`${API_URL}${new URL(pingUrl).pathname}`);
      expect(res.status).toBe(200);
    };

    // A miss right after an outage of our own is rightly UNKNOWN, and this file has just killed both leaders.
    await waitFor("two minutes without a gap at the ping address", 4 * 60_000, async () =>
      (await pingAddressHealthy(2 * 60_000)) ? true : undefined, 5_000);

    await ping();
    await waitFor("the run of the first ping", 15_000, async () => ((await runs("UP")).length === 1 ? true : undefined));
    expect(await sink.requests(path)).toHaveLength(0);

    await waitFor("one DOWN", 60_000 + 45_000, async () => ((await hooks("DOWN")).length >= 1 ? true : undefined));
    const down = bodyOf((await hooks("DOWN"))[0]!);
    expect(JSON.stringify(down)).toMatch(/No ping by \d\d:\d\d UTC/);
    expect(JSON.stringify(down)).toContain("HEARTBEAT_MISSED");
    // The next period is missed as well: the same incident, so no second message.
    await waitFor("a second missed run", 60_000 + 45_000, async () => ((await runs("DOWN")).length >= 2 ? true : undefined));

    await ping();
    await waitFor("one RECOVERED", 45_000, async () => ((await hooks("RECOVERED")).length >= 1 ? true : undefined));
    // Paused before the next deadline, which would open a new incident.
    await apiJson(`/api/v2/monitors/${monitor.id}/pause`, { method: "POST" });
    await sleep(10_000);
    expect(await hooks("DOWN")).toHaveLength(1);
    expect(await hooks("RECOVERED")).toHaveLength(1);
    expect(await runs("UNKNOWN")).toHaveLength(0);
  });
});
