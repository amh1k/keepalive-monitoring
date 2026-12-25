import { Router } from "express";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";

/** How the demo runs of the last 90 days were judged. Only totals: no ids, and nothing about one visitor. */
export type Accuracy = {
  /** The oldest measured moment in the 90 days. */
  since: string | null;
  /** Demo sessions the judged outages (found and missed) come from. */
  sessions: number;
  /** False below the minimum sample; every time is then null. */
  enough: boolean;
  /** `excluded` covers the last 30 days only: older clicks are deleted. */
  outages: { found: number; missed: number; excluded: number; medianMs: number | null; slowestMs: number | null };
  recovery: { count: number; medianMs: number | null };
  heldBack: number; falseAlerts: number;
};

const MIN_OUTAGES = 20;
const MIN_SESSIONS = 5;

type Row = {
  since: Date | null; sessions: number; found: number; missed: number; excluded: number;
  medianMs: number | null; slowestMs: number | null; recoveries: number; recoveryMedianMs: number | null;
  heldBack: number; falseAlerts: number;
};

/** Exported for tests. */
export function toAccuracy(r: Row): Accuracy {
  const enough = r.found + r.missed >= MIN_OUTAGES && r.sessions >= MIN_SESSIONS;
  const ms = (v: number | null) => (enough && v !== null ? Math.round(v) : null);
  return {
    since: r.since?.toISOString() ?? null,
    sessions: r.sessions,
    enough,
    outages: { found: r.found, missed: r.missed, excluded: r.excluded, medianMs: ms(r.medianMs), slowestMs: ms(r.slowestMs) },
    recovery: { count: r.recoveries, medianMs: ms(r.recoveryMedianMs) },
    heldBack: r.heldBack,
    falseAlerts: r.falseAlerts,
  };
}

const QUERY_TIMEOUT_MS = 5000;

/**
 * The evaluator's rows (accuracy.go), counted, plus the outages that have none. Those are worked out from the clicks
 * as it does: outage modes in a row are one outage. It ends with the next other mode, or with the session.
 *
 * Clicks are kept until 30 days after their session ended, so the last 30 days are complete. An outage that ended
 * less than 5 minutes ago may still get its row and is left out until then.
 */
export async function loadAccuracy(deps: Deps): Promise<Accuracy> {
  const { prisma } = deps;
  const [, rows] = await prisma.$transaction([
    prisma.$executeRaw`SELECT set_config('statement_timeout', ${String(QUERY_TIMEOUT_MS)}, true)`,
    prisma.$queryRaw<Row[]>`
      WITH measured AS MATERIALIZED (
        SELECT kind, session_id, truth_at, delay_ms FROM accuracy_measurements
        WHERE measured_at > now() - INTERVAL '90 days'
      ), click AS (
        SELECT session_id, at, mode IN ('down_all', 'tls_expired') AS outage,
               lag(mode IN ('down_all', 'tls_expired')) OVER (PARTITION BY session_id ORDER BY at) AS outage_before
        FROM chaos_truth
      ), period AS (
        SELECT session_id, outage, at AS began, lead(at) OVER (PARTITION BY session_id ORDER BY at) AS next_began
        FROM click WHERE outage IS DISTINCT FROM outage_before
      ), unjudged AS (
        SELECT count(*)::int AS n
        FROM period p JOIN chaos_sessions s ON s.id = p.session_id
        WHERE p.outage AND p.began > now() - INTERVAL '30 days'
          AND least(p.next_began, s.expires_at) < now() - INTERVAL '5 minutes'
          AND NOT EXISTS (
            SELECT 1 FROM measured m
            WHERE m.session_id = p.session_id AND m.truth_at = p.began AND m.kind IN ('DETECTION', 'MISSED_OUTAGE')
          )
      )
      SELECT min(truth_at) AS since,
             (count(DISTINCT session_id) FILTER (WHERE kind IN ('DETECTION', 'MISSED_OUTAGE')))::int AS sessions,
             (count(*) FILTER (WHERE kind = 'DETECTION'))::int AS found,
             (count(*) FILTER (WHERE kind = 'MISSED_OUTAGE'))::int AS missed,
             (SELECT n FROM unjudged) AS excluded,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY delay_ms) FILTER (WHERE kind = 'DETECTION') AS "medianMs",
             max(delay_ms) FILTER (WHERE kind = 'DETECTION') AS "slowestMs",
             (count(*) FILTER (WHERE kind = 'RECOVERY'))::int AS recoveries,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY delay_ms) FILTER (WHERE kind = 'RECOVERY') AS "recoveryMedianMs",
             (count(*) FILTER (WHERE kind = 'HELD_BACK'))::int AS "heldBack",
             (count(*) FILTER (WHERE kind = 'FALSE_ALERT'))::int AS "falseAlerts"
      FROM measured`,
  ]);
  return toAccuracy(rows[0]!);
}

/**
 * Remembers what `load` returned for `keepMs`, and runs it once for everyone who asks meanwhile. An error reaches
 * those who waited for it and isn't kept. After `waitMs` they get a 503. Exported for tests.
 */
export function remembered<T>(load: () => Promise<T>, keepMs: number, waitMs: number): () => Promise<T> {
  let kept: { value: T; until: number } | undefined;
  let running: Promise<T> | undefined;
  return () => {
    if (kept && kept.until > Date.now()) return Promise.resolve(kept.value);
    if (running) return running;
    const until = Date.now() + keepMs;
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(503, "UNAVAILABLE", "This took too long, try again shortly")), waitMs);
    });
    running = Promise.race([load(), late])
      .then((value) => {
        kept = { value, until };
        return value;
      })
      .finally(() => {
        clearTimeout(timer);
        running = undefined;
      });
    return running;
  };
}

/** GET /api/v2/accuracy, for anyone. */
export function accuracyRouter(deps: Deps): Router {
  const r = Router();
  // Longer than the query may take: also covers waiting for a connection.
  const accuracy = remembered(() => loadAccuracy(deps), 60_000, 8000);
  r.get("/", async (_req, res) => {
    // A cached answer goes to many visitors: no request id, and no rate limit of one address (it has a hash of it).
    for (const h of ["X-Request-Id", "RateLimit", "RateLimit-Policy"]) res.removeHeader(h);
    res.setHeader("Cache-Control", "no-store");
    const body = await accuracy();
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json(body);
  });
  return r;
}
