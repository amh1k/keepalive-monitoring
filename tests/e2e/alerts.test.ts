// M4 "done when", end to end on the local stack (npm run dev:stack): the chaos target, the fast lane,
// the evaluator's outbox, the notifier and the hooksink standing in for Discord, Resend and webhooks.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Session, bodyOf, setChaos, sink, waitFor, webhookSignature } from "./hooks.js";
import { closeDb, compose, deleteUser, query, sleep } from "./stack.js";

type Demo = {
  sessionId: string;
  mode: string;
  modeSince: string;
  monitors: { chaos: string; sleepy: string; public: string };
  rounds: { scheduledAt: string; verdict: string | null; regions: Record<string, { ok: boolean; errorClass: string | null }> }[];
  incident: { id: string; status: string; summary: string | null; resolvedAt: string | null } | null;
  feed: { event: string; status: string }[];
  limits: { nextClickAt: string | null };
  deploy: { service: string; version: string } | null;
  detection: { normalChecks: number; slowdown: { deploy: { service: string; version: string } | null } | null };
};

const discord = async (event: string) =>
  (await sink.requests("/discord")).filter((r) => JSON.stringify(bodyOf(r)).includes(`${event} · Demo target`));

describe.sequential("alerts", () => {
  const users: string[] = [];
  let guest: Session;
  let demo: Demo;

  const getDemo = async () => (demo = (await guest.json<{ demo: Demo }>("/api/v2/demo")).demo);
  /** Clicks a mode, waiting out the 5 s gap if needed. */
  const click = async (mode: string, deploy = false) => {
    for (;;) {
      const res = await guest.call("/api/v2/demo/chaos", { method: "POST", json: { mode, deploy } });
      if (res.status === 429) {
        await sleep(1000);
        continue;
      }
      if (!res.ok) throw new Error(`chaos ${mode}: ${res.status} ${await res.text()}`);
      demo = ((await res.json()) as { demo: Demo }).demo;
      return demo;
    }
  };
  const roundsSince = async (since: string) => {
    await getDemo();
    return demo.rounds.filter((r) => Date.parse(r.scheduledAt) >= Date.parse(since) && r.verdict);
  };

  beforeAll(async () => {
    await sink.clear();
    guest = await Session.guest();
    users.push(guest.userId);
    await getDemo();
  });

  afterAll(async () => {
    for (const id of users) await deleteUser(id).catch(() => {});
    await closeDb();
  });

  it("down_region: DEGRADED and no alert", async () => {
    const { modeSince } = await click("down_region:sin");
    const rounds = await waitFor("3 DEGRADED rounds with sin failing", 30_000, async () => {
      const r = (await roundsSince(modeSince)).filter((x) => x.verdict === "DEGRADED" && x.regions.sin && !x.regions.sin.ok);
      return r.length >= 3 ? r : undefined;
    });
    expect(rounds.length).toBeGreaterThanOrEqual(3);
    await sleep(30_000);
    await getDemo();
    expect(demo.incident).toBeNull();
    const { rows } = await query("SELECT count(*)::int AS n FROM outbox o JOIN notification_channels c ON c.id = o.channel_id WHERE c.user_id = $1", [guest.userId]);
    expect(rows[0].n).toBe(0);
    expect(await sink.requests("/discord")).toHaveLength(0);
  });

  it("down_all: exactly one alert per channel", async () => {
    await sleep(5_000);
    await click("down_all");
    const inc = await waitFor("an open incident", 45_000, async () => {
      await getDemo();
      return demo.incident && demo.incident.status !== "RESOLVED" ? demo.incident : undefined;
    });
    expect(inc.summary).toMatch(/^Down in all 3 regions with HTTP_5XX/);
    await waitFor("one DOWN on Discord", 30_000, async () => ((await discord("DOWN")).length >= 1 ? true : undefined));
    await sleep(30_000);
    expect(await discord("DOWN")).toHaveLength(1);
    const { rows } = await query(
      `SELECT o.idempotency_key, count(d.*) FILTER (WHERE d.delivered)::int AS ok
       FROM outbox o LEFT JOIN alert_deliveries d ON d.idempotency_key = o.idempotency_key
       WHERE o.incident_id = $1 AND o.event_type = 'DOWN' GROUP BY 1`,
      [inc.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(1);
  });

  it("restore: exactly one RECOVERED", async () => {
    const id = demo.incident!.id;
    await click("healthy");
    await waitFor("the incident resolves", 45_000, async () => {
      await getDemo();
      return demo.incident?.id === id && demo.incident.resolvedAt ? true : undefined;
    });
    await waitFor("one RECOVERED on Discord", 30_000, async () => ((await discord("RECOVERED")).length >= 1 ? true : undefined));
    await sleep(30_000);
    expect(await discord("RECOVERED")).toHaveLength(1);
  });

  it("member channels each get one alert", async () => {
    const member = await Session.member();
    users.push(member.userId);
    const target = randomUUID();
    const { monitor } = await member.json("/api/v2/monitors", {
      method: "POST",
      json: { type: "HTTP", name: "Member target", target: `http://chaos:8080/t/${target}`, intervalS: 60, regions: ["fra", "iad", "sin"] },
    });
    const hook = await member.json("/api/v2/channels", {
      method: "POST",
      json: { type: "WEBHOOK", name: "Hook", config: { url: "http://hooksink:8090/webhook" } },
    });
    const secret = hook.signingSecret as string;
    const email = await member.json("/api/v2/channels", {
      method: "POST",
      json: { type: "EMAIL", name: "Mail", config: { to: "oncall@example.com" } },
    });
    // The verification email arrives at the fake Resend; its link carries the token.
    const verifyMail = await waitFor("the verification email", 30_000, async () => {
      const r = (await sink.requests("/resend/emails")).find((x) => /verify-email\//.test(x.body));
      return r;
    });
    const token = /verify-email\/([A-Za-z0-9_.-]+)/.exec(verifyMail.body)![1];
    expect((await member.json("/api/v2/channels/verify", { method: "POST", json: { token } })).channel.verified).toBe(true);
    await member.json(`/api/v2/monitors/${monitor.id}/policies`, {
      method: "PUT",
      json: { policies: [{ channelId: hook.channel.id, events: ["DOWN", "RECOVERED"] }, { channelId: email.channel.id, events: ["DOWN", "RECOVERED"] }] },
    });

    const downMails = async () => (await sink.requests("/resend/emails")).filter((r) => bodyOf(r).subject === "[DOWN] Member target");
    const hooks = async (event: string) => (await sink.requests("/webhook")).filter((r) => r.headers["X-Keepalive-Event"]?.[0] === event);

    // A 60 s monitor needs two DOWN rounds to open the incident: up to two intervals.
    await setChaos(target, "down_all");
    await waitFor("one DOWN on each channel", 150_000, async () =>
      (await hooks("DOWN")).length >= 1 && (await downMails()).length >= 1 ? true : undefined,
    );
    await sleep(10_000);
    const [wh] = await hooks("DOWN");
    expect(await hooks("DOWN")).toHaveLength(1);
    expect(wh.headers["X-Keepalive-Signature"]?.[0]).toBe(webhookSignature(secret, wh.headers["X-Keepalive-Timestamp"]![0]!, wh.body));
    expect(wh.headers["X-Keepalive-Idempotency-Key"]?.[0]).toMatch(/^inc:.+:DOWN:0:/);
    const mails = await downMails();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.headers["Idempotency-Key"]?.[0]).toMatch(/^inc:.+:DOWN:0:/);

    await setChaos(target, null);
    await waitFor("one RECOVERED on each channel", 150_000, async () =>
      (await hooks("RECOVERED")).length >= 1 &&
      (await sink.requests("/resend/emails")).some((r) => bodyOf(r).subject === "[RECOVERED] Member target")
        ? true
        : undefined,
    );
    await sleep(10_000);
    expect(await hooks("RECOVERED")).toHaveLength(1);
  });

  it("tls_expired gives TLS_EXPIRED and a diagnosis", async () => {
    await sleep(5_000);
    const { modeSince } = await click("tls_expired");
    await waitFor("a round with TLS_EXPIRED everywhere", 45_000, async () => {
      const r = await roundsSince(modeSince);
      return r.some((x) => ["fra", "iad", "sin"].every((g) => x.regions[g]?.errorClass === "TLS_EXPIRED")) ? true : undefined;
    });
    const inc = await waitFor("the incident's diagnosis", 45_000, async () => {
      await getDemo();
      return demo.incident && !demo.incident.resolvedAt && demo.incident.summary?.includes("certificate has expired") ? demo.incident : undefined;
    });
    expect(inc.summary).toContain("TLS_EXPIRED");
    await sleep(5_000);
    await click("healthy");
    const { rows } = await query("SELECT target FROM monitors WHERE id = $1", [demo.monitors.chaos]);
    expect(rows[0].target).toBe(`http://chaos:8080/t/${demo.sessionId}`);
    await waitFor("the TLS incident resolves", 60_000, async () => {
      await getDemo();
      return demo.incident?.resolvedAt ? true : undefined;
    });
  });

  it("the notifier recovers from a crash", async () => {
    await sink.clear();
    await sink.fail("/discord", true);
    await sleep(5_000);
    await click("down_all");
    const inc = await waitFor("a DOWN row that is waiting to retry", 60_000, async () => {
      await getDemo();
      if (!demo.incident || demo.incident.resolvedAt) return undefined;
      const { rows } = await query(
        `SELECT o.status, o.attempts FROM outbox o JOIN notification_channels c ON c.id = o.channel_id
         WHERE o.incident_id = $1 AND o.event_type = 'DOWN' AND c.is_demo_feed`,
        [demo.incident.id],
      );
      return rows[0]?.status === "PENDING" && rows[0].attempts >= 1 ? demo.incident : undefined;
    });
    await sink.fail("/discord", false);
    await compose("restart", "notifier");
    // The first retry waits 5 s after the failed attempt; then exactly one delivery.
    await waitFor("the DOWN delivered after the restart", 60_000, async () => {
      const ok = (await sink.requests("/discord")).filter((r) => r.status === 200 && r.body.includes("DOWN · Demo target"));
      return ok.length >= 1 ? true : undefined;
    });
    await sleep(10_000);
    expect((await sink.requests("/discord")).filter((r) => r.status === 200 && r.body.includes("DOWN · Demo target"))).toHaveLength(1);
    const { rows } = await query(
      "SELECT count(*) FILTER (WHERE delivered)::int AS ok FROM alert_deliveries d JOIN outbox o ON o.idempotency_key = d.idempotency_key WHERE o.incident_id = $1 AND o.event_type = 'DOWN'",
      [inc.id],
    );
    expect(rows[0].ok).toBe(1);
    await sleep(5_000);
    await click("healthy");
  });

  it("a slow deploy is found in the demo", async () => {
    await sleep(5_000);
    await click("healthy");
    // The slowdown is judged against normal checks, and the tests before this one mostly failed theirs.
    await waitFor("5 normal checks in two cities", 180_000, async () => ((await getDemo()).detection.normalChecks >= 5 ? true : undefined));
    const { modeSince, deploy } = await click("slow:1500", true);
    expect(deploy?.service).toBe("demo-shop");
    type Row = { group: string; region: string; detectedAt: string; beforeMs: number; afterMs: number; deploy: { service: string; version: string } | null };
    const rows = await waitFor("the slowdown in two cities", 120_000, async () => {
      const { regressions } = await guest.json<{ regressions: Row[] }>(`/api/v2/monitors/${demo.monitors.chaos}/regressions?hours=1`);
      const now = regressions.filter((r) => Date.parse(r.detectedAt) >= Date.parse(modeSince));
      return new Set(now.map((r) => r.region)).size >= 2 ? now : undefined;
    });
    expect(new Set(rows.map((r) => r.group)).size).toBe(1);
    for (const r of rows) {
      expect(r.deploy).toMatchObject({ service: "demo-shop", version: deploy!.version });
      expect(r.afterMs - r.beforeMs).toBeGreaterThan(1000);
    }
    expect((await getDemo()).detection.slowdown?.deploy).toEqual({ service: "demo-shop", version: deploy!.version });
    expect(demo.incident === null || demo.incident.resolvedAt !== null).toBe(true);
    await sleep(5_000);
    await click("healthy");
  });
});
