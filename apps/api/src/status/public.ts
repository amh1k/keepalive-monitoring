import { type RequestHandler, type Response, Router } from "express";
import type { Deps } from "../app.js";
import { findAsset } from "./assets.js";
import { notFoundPage, renderStatusPage, unavailablePage } from "./render.js";
import { slugSchema } from "./schemas.js";

/** The only input of the renderer (D92): a field that isn't here can't reach a visitor. */
export type PublicPage = {
  title: string; generatedAt: string;
  services: {
    name: string; state: "working" | "unavailable" | "no_data" | "paused";
    /** When it became unavailable, or its last result when there is no recent data. */
    since: string | null;
    /** Percent over the days with data. */
    availability: number | null;
    /** Exactly 90, oldest first. */
    days: { date: string; availability: number | null }[];
  }[];
  /** 30 days, newest first, at most 50. */
  incidents: { service: string; startedAt: string; endedAt: string | null; updates: { at: string; message: string }[] }[];
};

const DAYS = 90;
const DAY_MS = 86_400_000;

/** What the query returns; times are Unix ms. */
type Raw = {
  title: string; now: number;
  services: {
    name: string; paused: boolean;
    /** First failure of the open incident. */
    downSince: number | null;
    /** The last round with an answer. */
    lastAt: number | null;
    /** How long that round counts as recent. */
    freshMs: number | null;
    /** UTC date, passed rounds, failed rounds. */
    days: [string, number, number][];
  }[];
  incidents: { service: string; startedAt: number; endedAt: number | null; updates: { at: number; message: string }[] }[];
};

const iso = (ms: number): string => new Date(ms).toISOString();
/** Two decimals, rounded down: 100 means that nothing failed. */
const share = (passed: number, failed: number): number | null =>
  passed + failed === 0 ? null : Math.floor((passed * 10_000) / (passed + failed)) / 100;

/** Builds the public page field by field. Exported for tests. */
export function toPublicPage(raw: Raw): PublicPage {
  const stateOf = (s: Raw["services"][number]): Pick<PublicPage["services"][number], "state" | "since"> => {
    if (s.paused) return { state: "paused", since: null };
    // Before the incident: when the checker has stopped, nobody knows whether that still lasts.
    if (s.lastAt === null || s.freshMs === null || raw.now - s.lastAt > s.freshMs) {
      return { state: "no_data", since: s.lastAt === null ? null : iso(s.lastAt) };
    }
    if (s.downSince !== null) return { state: "unavailable", since: iso(s.downSince) };
    return { state: "working", since: null };
  };
  return {
    title: raw.title,
    generatedAt: iso(raw.now),
    services: raw.services.map((s) => {
      const byDate = new Map(s.days.map(([date, passed, failed]) => [date, [passed, failed] as const]));
      let [passed, failed] = [0, 0];
      const days = Array.from({ length: DAYS }, (_, i) => {
        const date = iso(raw.now - (DAYS - 1 - i) * DAY_MS).slice(0, 10);
        const [p, f] = byDate.get(date) ?? [0, 0];
        passed += p;
        failed += f;
        return { date, availability: share(p, f) };
      });
      return { name: s.name, ...stateOf(s), availability: share(passed, failed), days };
    }),
    incidents: raw.incidents.map((i) => ({
      service: i.service, startedAt: iso(i.startedAt), endedAt: i.endedAt === null ? null : iso(i.endedAt),
      updates: i.updates.map((u) => ({ at: iso(u.at), message: u.message })),
    })),
  };
}

/**
 * One statement, so the page is one moment. Ids stay inside it. Null: unknown or unpublished, which the
 * query can't tell apart either.
 *
 * A round without an answer (UNKNOWN) moves monitor_state.last_round_at and keeps the old verdict, so the last
 * answer is looked up in rounds; uptime_1h knows it to the hour once the round is dropped after 30 days.
 * It is recent for 3 intervals, at least 5 minutes. A cron job has a round at every ping and every missed
 * deadline, so for it that is one period plus the grace time, and a little for the publishing.
 */
export async function loadPublicPage(deps: Deps, slug: string): Promise<PublicPage | null> {
  const rows = await deps.prisma.$queryRaw<Raw[]>`
    WITH page AS (
      SELECT id, user_id, title FROM status_pages WHERE slug = ${slug} AND published
    ), shown AS MATERIALIZED (
      SELECT m.id, pm.position, pm.display_name, m.paused_at,
             CASE WHEN m.type = 'HEARTBEAT' THEN hb.period + hb.grace + greatest(300, least(3600, hb.period / 10))
                  ELSE greatest(300, 3 * m.interval_s) END AS fresh_s,
             coalesce(
               (SELECT r.scheduled_at FROM rounds r
                WHERE r.monitor_id = m.id AND r.verdict IN ('UP', 'DEGRADED', 'DOWN')
                ORDER BY r.scheduled_at DESC LIMIT 1),
               (SELECT max(u.bucket) FROM uptime_1h u
                WHERE u.monitor_id = m.id AND u.bucket > now() - INTERVAL '90 days' AND u.up + u.degraded + u.down > 0)
             ) AS last_at
      FROM page p
      JOIN status_page_monitors pm ON pm.status_page_id = p.id AND pm.user_id = p.user_id
      JOIN monitors m ON m.id = pm.monitor_id AND m.user_id = pm.user_id AND m.deleted_at IS NULL
      LEFT JOIN LATERAL (
        -- A cron expression has no fixed period: the time from its last round to the next run.
        SELECT coalesce(h.period_s, greatest(0, extract(epoch FROM h.next_due_at - s.last_round_at))) AS period, h.grace_s AS grace
        FROM heartbeats h LEFT JOIN monitor_state s ON s.monitor_id = h.monitor_id
        WHERE h.monitor_id = m.id
      ) hb ON true
    ), day AS MATERIALIZED (
      SELECT monitor_id, (bucket AT TIME ZONE 'UTC')::date AS date, sum(up + degraded) AS passed, sum(down) AS failed
      FROM uptime_1h
      WHERE monitor_id = ANY (ARRAY(SELECT id FROM shown))
        AND bucket >= date_trunc('day', now(), 'UTC') - INTERVAL '89 days'
      GROUP BY 1, 2
    ), recent AS MATERIALIZED (
      SELECT i.id, v.display_name, i.first_failure_at, i.resolved_at
      FROM shown v JOIN incidents i ON i.monitor_id = v.id
      WHERE i.resolved_at IS NULL OR i.resolved_at > now() - INTERVAL '30 days'
      ORDER BY i.first_failure_at DESC, i.id LIMIT 50
    )
    SELECT p.title, floor(extract(epoch FROM now()) * 1000)::float8 AS now,
      (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'name', v.display_name,
          'paused', v.paused_at IS NOT NULL,
          'downSince', (SELECT floor(extract(epoch FROM i.first_failure_at) * 1000) FROM incidents i
                        WHERE i.monitor_id = v.id AND i.status <> 'RESOLVED'),
          'lastAt', floor(extract(epoch FROM v.last_at) * 1000),
          'freshMs', floor(v.fresh_s * 1000),
          'days', (SELECT coalesce(jsonb_agg(jsonb_build_array(d.date, d.passed, d.failed)), '[]'::jsonb)
                   FROM day d WHERE d.monitor_id = v.id)
        ) ORDER BY v.position), '[]'::jsonb) FROM shown v) AS services,
      (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'service', r.display_name,
          'startedAt', floor(extract(epoch FROM r.first_failure_at) * 1000),
          'endedAt', floor(extract(epoch FROM r.resolved_at) * 1000),
          'updates', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                          'at', floor(extract(epoch FROM e.at) * 1000), 'message', e.data->>'body') ORDER BY e.at, e.id), '[]'::jsonb)
                      FROM incident_events e
                      WHERE e.incident_id = r.id AND e.kind = 'STATUS_UPDATE' AND e.is_public AND e.data->>'body' IS NOT NULL)
        ) ORDER BY r.first_failure_at DESC, r.id), '[]'::jsonb) FROM recent r) AS incidents
    FROM page p`;
  return rows[0] ? toPublicPage(rows[0]) : null;
}

const KEEP_MS = 30_000;
/** Without this, one hanging query would hold up every later visitor of its page. */
const RENDER_TIMEOUT_MS = 10_000;

type Limits = { pages: number; bytes: number; unknown: number };

/** Rendered pages for 30 seconds, one render at a time per slug. */
export class PageMemory {
  readonly #limits: Limits;
  // Two maps, so that slugs someone invents can't push out real pages. Both hold the oldest first.
  readonly #pages = new Map<string, { html: Buffer; until: number }>();
  readonly #unknown = new Map<string, number>();
  readonly #running = new Map<string, Promise<Buffer | null>>();
  #bytes = 0;

  constructor(limits: Limits = { pages: 500, bytes: 32 * 1024 * 1024, unknown: 2000 }) {
    this.#limits = limits;
  }

  get size(): Limits {
    return { pages: this.#pages.size, bytes: this.#bytes, unknown: this.#unknown.size };
  }

  async get(slug: string, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const page = this.#pages.get(slug);
    if (page && page.until > Date.now()) return page.html;
    if ((this.#unknown.get(slug) ?? 0) > Date.now()) return null;
    const running = this.#running.get(slug);
    if (running) return running;

    const until = Date.now() + KEEP_MS;
    const run: Promise<Buffer | null> = withTimeout(load()).then(
      (html) => {
        // After a change it is no longer the running one: it may have read what was there before.
        if (this.#running.get(slug) === run) {
          this.#running.delete(slug);
          this.#store(slug, html, until);
        }
        return html;
      },
      (err: unknown) => {
        if (this.#running.get(slug) === run) this.#running.delete(slug);
        throw err;
      },
    );
    this.#running.set(slug, run);
    return run;
  }

  /** Call it after the commit of a change to this page. */
  forget(slug: string): void {
    this.#running.delete(slug);
    this.#drop(slug);
  }

  clear(): void {
    this.#running.clear();
    this.#pages.clear();
    this.#unknown.clear();
    this.#bytes = 0;
  }

  #drop(slug: string): void {
    this.#bytes -= this.#pages.get(slug)?.html.length ?? 0;
    this.#pages.delete(slug);
    this.#unknown.delete(slug);
  }

  #store(slug: string, html: Buffer | null, until: number): void {
    this.#drop(slug);
    if (html === null) {
      this.#unknown.set(slug, until);
      if (this.#unknown.size > this.#limits.unknown) this.#unknown.delete(this.#unknown.keys().next().value!);
      return;
    }
    this.#pages.set(slug, { html, until });
    this.#bytes += html.length;
    while (this.#pages.size > this.#limits.pages || this.#bytes > this.#limits.bytes) this.#drop(this.#pages.keys().next().value!);
  }
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the status page took too long")), RENDER_TIMEOUT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const memories = new WeakMap<Deps, PageMemory>();
/** The memory of this app. */
export function pageMemory(deps: Deps): PageMemory {
  let m = memories.get(deps);
  if (!m) memories.set(deps, (m = new PageMemory()));
  return m;
}

/**
 * For the routes that change what pages show without knowing which: public updates, and monitors that are
 * paused, resumed or deleted. Such a change clears the whole memory just before its answer is sent.
 */
export function clearsPages(deps: Deps): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      const end = res.end.bind(res) as (...args: unknown[]) => Response;
      res.end = ((...args: unknown[]) => {
        if (res.statusCode < 400) pageMemory(deps).clear();
        return end(...args);
      }) as typeof res.end;
    }
    next();
  };
}

// No s-maxage: it would switch off both stale rules at Cloudflare (D91).
const PAGE_CACHE = "public, max-age=30, stale-while-revalidate=30, stale-if-error=86400";
const NOT_FOUND_CACHE = "public, max-age=10";
const REDIRECT_CACHE = "public, max-age=300";
const ASSET_CACHE = "public, max-age=31536000, immutable";
const CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const HTML = "text/html; charset=utf-8";

// Not res.send(): it would add an ETag and answer 304.
function answer(res: Response, status: number, cache: string, body: Buffer | string, type = HTML): void {
  res.statusCode = status;
  res.setHeader("Cache-Control", cache);
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

/**
 * /s/<slug> and /s/_assets/<file>, for visitors without an account (D90). Mounted before CORS, cookies and the
 * rate limit. Everything that isn't a published page gets one and the same 404.
 */
export function publicStatusRouter(deps: Deps): Router {
  const r = Router();
  const { statusUrl, nodeEnv } = deps.config;
  // In production only the status host serves pages, so there is no uncached copy on the API's address.
  const onlyHost = nodeEnv !== "production" ? null : statusUrl ? new URL(statusUrl).hostname : "";
  // Caddy adds the /s on the status host, so there the pages are at the top. In development they are at /s.
  const root = statusUrl ? new URL(statusUrl).pathname.replace(/\/+$/, "") : "/s";
  const [notFoundHtml, unavailableHtml] = [notFoundPage(root), unavailablePage(root)];
  const notFound = (res: Response) => answer(res, 404, NOT_FOUND_CACHE, notFoundHtml);

  r.use(async (req, res) => {
    // A cached answer goes to many visitors; one request's id means nothing to them.
    res.removeHeader("X-Request-Id");
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Robots-Tag", "noindex");

    // Not req.hostname: that believes X-Forwarded-Host.
    if (onlyHost !== null && (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "") !== onlyHost) return notFound(res);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return answer(res, 405, "no-store", "Method not allowed", "text/plain; charset=utf-8");
    }

    const [, first, file, ...rest] = req.path.split("/");
    if (first === "_assets" && file && !rest.length) {
      const asset = findAsset(file);
      return asset ? answer(res, 200, ASSET_CACHE, asset.body, asset.type) : notFound(res);
    }
    const slug = slugSchema.safeParse(first);
    if (!slug.success || file || rest.length) return notFound(res);
    if (file === "") {
      // Relative, so it is right with and without the /s that Caddy adds. The slug's shape keeps it on this host.
      const query = req.originalUrl.indexOf("?");
      res.setHeader("Location", `../${slug.data}${query < 0 ? "" : req.originalUrl.slice(query)}`);
      return answer(res, 301, REDIRECT_CACHE, "Moved", "text/plain; charset=utf-8");
    }
    if (req.originalUrl.includes("?") && statusUrl) {
      // Any query string would be its own entry in the cache. Built from our address, never from the request.
      res.setHeader("Location", `${statusUrl}/${slug.data}`);
      return answer(res, 301, REDIRECT_CACHE, "Moved", "text/plain; charset=utf-8");
    }

    try {
      const html = await pageMemory(deps).get(slug.data, async () => {
        const page = await loadPublicPage(deps, slug.data);
        return page && Buffer.from(renderStatusPage(page, root));
      });
      if (html) answer(res, 200, PAGE_CACHE, html);
      else notFound(res);
    } catch (err) {
      // 503 for every failure: the cache then keeps serving the last page.
      req.log?.error("status page not rendered", { err: String(err) });
      answer(res, 503, "no-store", unavailableHtml);
    }
  });
  return r;
}
