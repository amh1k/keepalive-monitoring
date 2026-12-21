// Helpers for the end-to-end test against the running local stack (npm run dev:stack).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";

export const API_URL = (process.env.KA_E2E_API_URL ?? "http://localhost:3000").replace(/\/+$/, "");
export const ORIGIN = "http://localhost:5173";
const DB_URL = process.env.KA_E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable";
const COMPOSE_FILE = "infra/compose/docker-compose.dev.yml";

export const LOCK_KEYS = { scheduler: 7201001, evaluator: 7201002 } as const;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const jar = new Map<string, string>();

function storeCookies(res: Response) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

function cookieHeader(): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** fetch against the API with a cookie jar and the web app's Origin. */
export async function api(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (jar.size) headers.set("Cookie", cookieHeader());
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  const res = await fetch(`${API_URL}${path}`, { ...init, headers, body });
  storeCookies(res);
  return res;
}

export async function apiJson<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const res = await api(path, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const pool = new pg.Pool({ connectionString: DB_URL, max: 2 });
export const closeDb = () => pool.end();
/** A query as the database owner, for assertions. */
export const query = <T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) => pool.query<T>(sql, params);

/** Deletes a user the test signed up; the rest cascades except rounds and check_results. */
export async function deleteUser(userId: string): Promise<void> {
  const mine = "SELECT id FROM monitors WHERE user_id = $1";
  await pool.query(`DELETE FROM check_results WHERE monitor_id IN (${mine})`, [userId]);
  await pool.query(`DELETE FROM rounds WHERE monitor_id IN (${mine})`, [userId]);
  await pool.query("DELETE FROM users WHERE id = $1", [userId]);
}

/** The application_name (= compose service) of the session holding a leader lock, or null. */
export async function leader(kind: keyof typeof LOCK_KEYS): Promise<string | null> {
  const { rows } = await pool.query<{ application_name: string }>(
    `SELECT a.application_name FROM pg_locks l JOIN pg_stat_activity a USING (pid)
     WHERE l.locktype = 'advisory' AND l.objid = $1 AND l.granted`,
    [LOCK_KEYS[kind]],
  );
  return rows[0]?.application_name ?? null;
}

/**
 * The repo root: the nearest directory, from the cwd up, holding the compose file. Avoids
 * import.meta, which Playwright cannot load (it compiles this file as CommonJS).
 */
function repoRoot(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, COMPOSE_FILE))) return dir;
    if (dirname(dir) === dir) throw new Error(`${COMPOSE_FILE} not found above ${process.cwd()}`);
  }
}

/** Runs `docker compose -f infra/compose/docker-compose.dev.yml …` from the repo root. */
export async function compose(...args: string[]): Promise<string> {
  // KA_E2E_COMPOSE_FILES: extra compose files (comma-separated), e.g. port overrides for a second stack;
  // COMPOSE_PROJECT_NAME picks the project as usual.
  const extra = (process.env.KA_E2E_COMPOSE_FILES ?? "").split(",").filter(Boolean).flatMap((f) => ["-f", f]);
  const { stdout } = await promisify(execFile)("docker", ["compose", "-f", COMPOSE_FILE, ...extra, ...args], {
    cwd: repoRoot(),
  });
  return stdout;
}

export type Round = {
  scheduledAt: string; verdict: string; reporting: number; failures: number; closedAt: string; closeReason: string;
};

/** Closed rounds, oldest first. */
export async function closedRounds(monitorId: string): Promise<Round[]> {
  const { rounds } = await apiJson<{ rounds: Round[] }>(`/api/v2/monitors/${monitorId}/rounds?limit=500`);
  return rounds.sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
}

export type LiveEvents = { next(timeoutMs: number): Promise<{ event: string; data: any }>; close(): void };

/** Opens the SSE stream for one monitor (as `call`, default the shared jar); next() resolves with the following event. */
export async function liveEvents(
  monitorId: string,
  call: (path: string, init: RequestInit) => Promise<Response> = api,
): Promise<LiveEvents> {
  const ac = new AbortController();
  const res = await call(`/api/v2/live?monitors=${monitorId}`, { signal: ac.signal });
  if (res.status !== 200 || !res.body) throw new Error(`live: ${res.status}`);
  const queue: { event: string; data: any }[] = [];
  const waiters: (() => void)[] = [];
  let failure: unknown;
  (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        queue.push({ event, data: JSON.parse(data.join("\n")) });
        waiters.splice(0).forEach((w) => w());
      }
    }
  })().catch((e) => {
    failure = e;
    waiters.splice(0).forEach((w) => w());
  });
  return {
    async next(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (!queue.length) {
        if (failure && !ac.signal.aborted) throw failure;
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`no SSE event within ${timeoutMs} ms`);
        await new Promise<void>((r) => {
          const t = setTimeout(r, left);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
      return queue.shift()!;
    },
    close: () => ac.abort(),
  };
}
