// End to end against the local stack (npm run dev:stack): scheduler -> probes -> ka:results ->
// evaluator -> TimescaleDB -> SSE, with both leaders killed along the way.
import { afterAll, describe, expect, it } from "vitest";
import { confirmationToken } from "./hooks.js";
import { apiJson, closeDb, closedRounds, compose, deleteUser, leader, liveEvents, sleep, type Round } from "./stack.js";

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
});
