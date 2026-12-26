// Accounts, monitors and history, written with SQL the way the API and the pipeline store them.
import { createRequire } from "node:module";
import { join } from "node:path";
import { AAD_CHANNEL_CONFIG, AAD_CHANNEL_SECRET, encrypt, parseKeyRing } from "../../apps/api/src/lib/secrets.ts";
import { jitterMs } from "../chaos/analyze.ts";
import { hostName, ROOT } from "../chaos/stack.ts";
import { intervalOf, type LoadMonitor, type Mix, MONITORS_PER_ACCOUNT } from "./analyze.ts";
import { ENC_KEYS, pool, publishMonitors, query } from "./stack.ts";

export const PASSWORD = "load-password-123";
export const emailOf = (account: number) => `load-${String(account).padStart(4, "0")}@example.com`;
/** Marks every made-up result; real ones carry the probe's version. */
export const SYNTHETIC = "synthetic";

async function ensureAccounts(n: number): Promise<void> {
  const have = Number((await query("SELECT count(*) AS n FROM users WHERE email LIKE 'load-%@example.com'"))[0].n);
  if (have >= n) return;
  // The API's own bcrypt and cost, once: every account has the same password.
  const bcrypt = createRequire(join(ROOT, "apps/api/package.json"))("bcrypt") as { hash(s: string, cost: number): Promise<string> };
  const hash = await bcrypt.hash(PASSWORD, 12);
  const ring = parseKeyRing(ENC_KEYS);
  for (let a = have + 1; a <= n; a++) {
    const [user] = await query<{ id: string }>("INSERT INTO users (email, email_verified_at, password_hash) VALUES ($1, now(), $2) RETURNING id", [emailOf(a), hash]);
    const config = encrypt(ring, Buffer.from(JSON.stringify({ url: `http://hooksink:8090/webhook/${a}` })), AAD_CHANNEL_CONFIG);
    const secret = encrypt(ring, Buffer.from(`dev-only-load-signing-${a}`), AAD_CHANNEL_SECRET);
    await query(
      "INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id, signing_secret_enc) VALUES ($1, 'WEBHOOK', 'Load', $2, $3, $4)",
      [user!.id, config.data, config.keyId, secret.data]);
  }
}

/** Exactly the first n monitors run, with this mix of intervals. Returns them. */
export async function setMonitors(n: number, mix: Mix): Promise<LoadMonitor[]> {
  await ensureAccounts(Math.ceil(n / MONITORS_PER_ACCOUNT));
  const all = Array.from({ length: n }, (_, i) => i + 1);
  const names = all.map(hostName);
  const intervals = all.map((i) => intervalOf(i, mix));
  const created = await query<{ id: string }>(`
    INSERT INTO monitors (user_id, type, name, target, interval_s)
    SELECT u.id, 'HTTP', w.name, 'http://' || w.name || '.fleet:8080/', w.interval_s
    FROM unnest($1::text[], $2::int[], $3::text[]) AS w(name, interval_s, email) JOIN users u ON u.email = w.email
    WHERE NOT EXISTS (SELECT 1 FROM monitors m WHERE m.name = w.name)
    RETURNING id`, [names, intervals, all.map((i) => emailOf(Math.ceil(i / MONITORS_PER_ACCOUNT)))]);
  await query(`
    INSERT INTO notification_policies (monitor_id, channel_id, user_id, events)
    SELECT m.id, c.id, m.user_id, '{DOWN,RECOVERED}' FROM monitors m JOIN notification_channels c ON c.user_id = m.user_id
    ON CONFLICT DO NOTHING`);
  const changed = await query<{ id: string }>(`
    UPDATE monitors m SET interval_s = coalesce(w.interval_s, m.interval_s), paused_at = CASE WHEN w.name IS NULL THEN now() END
    FROM monitors x LEFT JOIN unnest($1::text[], $2::int[]) AS w(name, interval_s) ON w.name = x.name
    WHERE x.id = m.id AND ((w.name IS NULL) <> (m.paused_at IS NOT NULL) OR w.interval_s <> m.interval_s)
    RETURNING m.id`, [names, intervals]);
  await publishMonitors([...created, ...changed].map((r) => r.id));
  const rows = await query<{ id: string; name: string; user_id: string; interval_s: number }>(
    "SELECT id, name, user_id, interval_s FROM monitors WHERE paused_at IS NULL AND deleted_at IS NULL ORDER BY name");
  if (rows.length !== n) throw new Error(`${rows.length} monitors run instead of ${n}`);
  return rows.map((r) => ({ id: r.id, host: r.name, userId: r.user_id, intervalS: r.interval_s, jitterMs: jitterMs(r.id, r.interval_s) }));
}

export type History = { synthetic: true; monitors: number; days: number; from: string; to: string; results: number; rounds: number; seconds: number };

/** What was seeded, kept as the database's comment so that it goes when the volume goes. */
export async function history(): Promise<History | null> {
  const [r] = await query<{ c: string | null }>("SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = 'keepalive'");
  return r?.c?.startsWith("{") ? (JSON.parse(r.c) as History) : null;
}

/** Closed UP rounds every 60 s with three made-up results each, up to two minutes ago, and the aggregates over them. */
export async function seedHistory(monitors: number, days: number, log: (s: string) => void): Promise<History> {
  const old = await history();
  if (old) {
    log(`history is there already: ${old.results} results of ${old.monitors} monitors`);
    return old;
  }
  if (Number((await query("SELECT count(*) AS n FROM (SELECT 1 FROM check_results LIMIT 1) x"))[0].n)) {
    throw new Error("the database holds results but no finished history: npm run load:down, then up and seed again");
  }
  const began = Date.now();
  const list = await setMonitors(monitors, "mixed");
  const ids = list.map((m) => m.id);
  const jitters = list.map((m) => jitterMs(m.id, 60));
  const to = Math.floor((began - 120_000) / 60_000) * 60_000;
  const from = to - days * 86_400_000;
  const db = await pool.connect();
  let results = 0;
  let rounds = 0;
  try {
    await db.query("SELECT setseed(0.42)");
    for (let t = from; t < to; t += 3_600_000) {
      const range = [ids, new Date(t), new Date(Math.min(to, t + 3_600_000))]; // every slot lies inside it
      rounds += (await db.query(`
        INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at, verdict, reporting, failures, closed_at, close_reason)
        SELECT slot, m.id, '{fra,iad,sin}', 2, slot + late, slot + late + interval '40 seconds', 'UP', 3, 0, slot + late + interval '900 ms', 'ALL_REPORTED'
        FROM unnest($1::uuid[], $4::int[]) AS m(id, jitter)
        CROSS JOIN LATERAL (
          SELECT g + make_interval(secs => m.jitter / 1000.0) AS slot, random() * interval '20 seconds' AS late -- sent up to one tick after the slot
          FROM generate_series($2::timestamptz, $3::timestamptz - interval '1 minute', interval '1 minute') g) s`, [...range, jitters])).rowCount ?? 0;
      results += (await db.query(`
        INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, probe_version, started_at, received_at, ok, status_code,
                                   dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, resolved_ip, tls_not_after)
        SELECT slot, id, region, 'PROBE', probe, '${SYNTHETIC}', dispatched_at + interval '80 ms', dispatched_at + interval '800 ms', true, 200,
               dns, con, tls, ttfb, dns + con + tls + ttfb + 2, '10.213.179.10', '2027-03-01'
        FROM (
          SELECT r.scheduled_at AS slot, r.monitor_id AS id, r.dispatched_at, p.region, p.probe,
                 exp(random_normal(1.5, 0.6))::int AS dns, (base * exp(random_normal(0, 0.15)))::int AS con,
                 (base * 1.2 * exp(random_normal(0, 0.15)))::int AS tls, (base + 60 * exp(random_normal(0, 0.5)))::int AS ttfb
          FROM rounds r CROSS JOIN (VALUES ('fra', 'aws:eu-central-1', 20), ('iad', 'aws:us-east-1', 90), ('sin', 'aws:ap-southeast-1', 160)) AS p(region, probe, base)
          WHERE r.monitor_id = ANY($1::uuid[]) AND r.scheduled_at >= $2 AND r.scheduled_at < $3) x`, range)).rowCount ?? 0;
      if ((t - from) % (12 * 3_600_000) === 0) log(`history: ${Math.round((t - from) / 3_600_000)} of ${days * 24} h`);
    }
    log("history: refreshing the aggregates");
    for (const view of ["latency_1m", "latency_1h", "uptime_1h"]) {
      await db.query(`CALL refresh_continuous_aggregate('${view}', '${new Date(from - 3_600_000).toISOString()}', '${new Date(to - 3_600_000).toISOString()}')`);
    }
    await db.query("ANALYZE");
  } finally {
    db.release();
  }
  const h: History = {
    synthetic: true, monitors, days, from: new Date(from).toISOString(), to: new Date(to).toISOString(), results, rounds, seconds: Math.round((Date.now() - began) / 1000),
  };
  await query(`COMMENT ON DATABASE keepalive IS '${JSON.stringify(h)}'`);
  return h;
}
