// Helpers for the M4 alert tests: the hooksink receiver (D68) and API sessions with their own cookies.
import { createHmac } from "node:crypto";
import { API_URL, ORIGIN, compose, sleep } from "./stack.js";

export const HOOKS_URL = (process.env.KA_E2E_HOOKS_URL ?? "http://localhost:4599").replace(/\/+$/, "");

export type SinkRequest = {
  path: string; query: string; method: string; headers: Record<string, string[]>; body: string; at: string; status: number;
};

export const sink = {
  async requests(path: string): Promise<SinkRequest[]> {
    const res = await fetch(`${HOOKS_URL}/_requests?path=${encodeURIComponent(path)}`);
    if (!res.ok) throw new Error(`hooksink: ${res.status}`);
    return (await res.json()) as SinkRequest[];
  },
  async clear(): Promise<void> {
    await fetch(`${HOOKS_URL}/_requests`, { method: "DELETE" });
  },
  /** Makes `path` answer 500 (on) or 200 again (off). */
  async fail(path: string, on: boolean): Promise<void> {
    await fetch(`${HOOKS_URL}/_fail?path=${encodeURIComponent(path)}&on=${on ? 1 : 0}`, { method: "POST" });
  },
};

/** Recomputes a webhook signature (Global Constraints: sha256=HMAC(secret, timestamp + "." + body)). */
export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** An API client with its own cookie jar, so one test can be a guest and a member at once. */
export class Session {
  private jar = new Map<string, string>();
  userId = "";

  async call(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Origin", ORIGIN);
    if (this.jar.size) headers.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    let body = init.body;
    if (init.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(init.json);
    }
    const res = await fetch(`${API_URL}${path}`, { ...init, headers, body });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    return res;
  }

  async json<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
    const res = await this.call(path, init);
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  static async guest<T extends Session>(this: new () => T): Promise<T> {
    const s = new this();
    s.userId = (await s.json("/api/v2/auth/guest", { method: "POST" })).user.id;
    return s;
  }

  /** Signs up, then clicks the confirmation link the notifier mailed (captured by the hooksink). */
  static async member(): Promise<Session> {
    const s = new Session();
    const email = `e2e-alerts-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    s.userId = (await s.json("/api/v2/auth/register", { method: "POST", json: { email, password: "e2e-password-123" } })).user.id;
    const token = await confirmationToken(email);
    await s.json("/api/v2/auth/confirm-email", { method: "POST", json: { token } });
    return s;
  }
}

/** Sets a chaos session's mode straight in Redis (a member's own target uuid). */
export async function setChaos(id: string, mode: string | null): Promise<void> {
  if (mode === null) await compose("exec", "-T", "redis", "redis-cli", "DEL", `ka:chaos:${id}`);
  else await compose("exec", "-T", "redis", "redis-cli", "SET", `ka:chaos:${id}`, mode, "EX", "900");
}

/** Locally only: forgets the API's per-IP rate-limit counters (as tests/browser/global-setup.ts does). */
export async function resetRateLimits(): Promise<void> {
  await compose(
    "exec", "-T", "redis", "redis-cli", "EVAL",
    "for _,k in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', k) end", "0", "ka:rl:*",
  );
}

export async function waitFor<T>(what: string, timeoutMs: number, fn: () => Promise<T | undefined>, everyMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** The JSON body of a recorded request. */
export const bodyOf = (r: SinkRequest) => JSON.parse(r.body);

/** The token of the account confirmation mail sent to `email`, as Resend (the hooksink) received it. */
export async function confirmationToken(email: string, timeoutMs = 30_000): Promise<string> {
  return waitFor(`the confirmation mail to ${email}`, timeoutMs, async () => {
    for (const r of await sink.requests("/resend/emails")) {
      const b = JSON.parse(r.body) as { to?: string[]; text?: string };
      const m = b.to?.includes(email) ? /confirm-account\/([A-Za-z0-9_.-]+)/.exec(b.text ?? "") : null;
      if (m) return m[1];
    }
    return undefined;
  }, 500);
}
