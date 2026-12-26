// Signed-in people with the web app open: the requests of apps/web (api/queries.ts, live/live.ts and the pages),
// with the time a person looks at each page. Every answer's time is kept.
import { setTimeout as sleep } from "node:timers/promises";
import { type ApiCall, prng } from "./analyze.ts";
import { emailOf, PASSWORD } from "./seed.ts";
import { API, ORIGIN } from "./stack.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 60_000; // SAFETY_NET in the web app
const THINK_MS = [20_000, 60_000] as const;

export type LiveUpdate = { monitorId?: string; verdict?: string };
type Page = { load(): Promise<unknown>; monitors?: string[]; reloadOnLive?: boolean };

/** One browser: its cookies, its address and its requests. */
export class Browser {
  private jar = new Map<string, string>();
  private refreshing: Promise<{ status: number }> | null = null;
  readonly calls: ApiCall[];
  private readonly address: string;
  constructor(address: string, calls: ApiCall[] = []) {
    this.address = address;
    this.calls = calls;
  }

  private headers(): Record<string, string> {
    return {
      Origin: ORIGIN, "Content-Type": "application/json", "X-Forwarded-For": this.address,
      Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
    };
  }

  /** Returns the status (0 without an answer) and the body; `route` is the name it is counted under. */
  async request<T = any>(route: string, path: string, method = "GET", body?: unknown, retry = true): Promise<{ status: number; body: T | null; error?: string }> {
    const at = Date.now();
    const began = performance.now();
    let status = 0;
    let parsed: T | null = null;
    let error: string | undefined;
    try {
      const res = await fetch(`${API}/api/v2${path}`, {
        method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      for (const c of res.headers.getSetCookie()) {
        const pair = c.split(";")[0]!;
        this.jar.set(pair.slice(0, pair.indexOf("=")).trim(), pair.slice(pair.indexOf("=") + 1).trim());
      }
      const text = await res.text();
      status = res.status;
      parsed = text ? (JSON.parse(text) as T) : null;
    } catch (e) {
      status = 0;
      error = e instanceof Error ? e.message : String(e);
    }
    this.calls.push({ at, route: `${method} ${route}`, status, ms: performance.now() - began });
    if (status === 401 && retry && !path.startsWith("/auth/")) {
      // One refresh for all requests that wait for it: a refresh token used twice ends the session.
      this.refreshing ??= this.request("/auth/refresh", "/auth/refresh", "POST").finally(() => { this.refreshing = null; });
      const { status: s } = await this.refreshing;
      if (s >= 200 && s < 300) return this.request(route, path, method, body, false);
    }
    return { status, body: parsed, error };
  }

  login = (account: number, password = PASSWORD) => this.request("/auth/login", "/auth/login", "POST", { email: emailOf(account), password });

  /** Opens the live stream; the time until "ready" counts as a request. Returns when the stream ends. */
  async live(ids: string[], signal: AbortSignal, onReady: () => void, onLive: (u: LiveUpdate) => void): Promise<void> {
    const at = Date.now();
    const began = performance.now();
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), REQUEST_TIMEOUT_MS);
    let ready = false;
    const record = (status: number) => this.calls.push({ at, route: "GET /live until ready", status, ms: performance.now() - began });
    try {
      const res = await fetch(`${API}/api/v2/live?monitors=${ids.join(",")}`, { headers: this.headers(), signal: AbortSignal.any([signal, giveUp.signal]) });
      if (!res.ok || !res.body) {
        ready = true;
        record(res.status);
        await res.body?.cancel();
        return;
      }
      let rest = "";
      const decoder = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const events = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
        rest = events.pop()!;
        for (const e of events) {
          if (e.startsWith("event: ready")) {
            if (!ready) record(200);
            ready = true;
            clearTimeout(timer);
            onReady();
          } else if (e.startsWith("event: live")) onLive(JSON.parse(e.slice(e.indexOf("data: ") + 6)) as LiveUpdate);
        }
      }
    } catch {
      // closed by us, cut off, or never ready
    } finally {
      clearTimeout(timer);
      if (!ready && !signal.aborted) record(0);
    }
  }
}

class Visitor {
  private readonly web: Browser;
  private readonly random: () => number;
  private readonly account: number;
  private readonly signal: AbortSignal;
  private monitors: { id: string; intervalS: number }[] = [];
  private incidents: { id: string; monitorId: string }[] = [];
  private verdicts = new Map<string, string>();
  loginStatus = 0;

  constructor(n: number, accounts: number, calls: ApiCall[], signal: AbortSignal) {
    this.web = new Browser(`203.0.113.${n + 1}`, calls);
    this.account = (n % accounts) + 1;
    this.random = prng(1000 + n);
    this.signal = signal;
  }

  private pick = <T>(xs: T[]): T | undefined => xs[Math.floor(this.random() * xs.length)];
  private openIncidents = () => this.web.request("/incidents open", "/incidents?status=open");

  private dashboard(): Page {
    const list = async () => {
      const r = await this.web.request<{ monitors: { id: string; intervalS: number }[] }>("/monitors", "/monitors");
      if (r.body?.monitors) this.monitors = r.body.monitors;
    };
    const load = () => Promise.all([list(), this.web.request("/monitors/history", "/monitors/history?rounds=40")]);
    return { load, monitors: this.monitors.map((m) => m.id) };
  }
  private monitor(): Page | null {
    const m = this.pick(this.monitors);
    if (!m) return null;
    const minutes = m.intervalS >= 300 ? 180 : 60;
    const day = this.random() < 0.5; // half of them also look at the last day
    const extra = () => [
      this.web.request("/incidents of a monitor", `/incidents?status=open&monitorId=${m.id}`),
      this.web.request("/channels", "/channels"), this.web.request("/monitors/:id/policies", `/monitors/${m.id}/policies`),
      ...(day ? [this.web.request("/monitors/:id/latency 24 h", `/monitors/${m.id}/latency?hours=24`)] : []),
    ];
    let first = true;
    return {
      monitors: [m.id],
      load: () => {
        const once = first ? extra() : [];
        first = false;
        return Promise.all([
          this.web.request("/monitors/:id", `/monitors/${m.id}`),
          this.web.request("/monitors/:id/checks", `/monitors/${m.id}/checks?minutes=${minutes}`),
          this.web.request("/monitors/:id/rounds", `/monitors/${m.id}/rounds?limit=120`), ...once,
        ]);
      },
    };
  }
  private incidentList(): Page {
    return {
      load: async () => {
        const [r] = await Promise.all([
          this.web.request<{ incidents: { id: string; monitorId: string }[] }>("/incidents all", "/incidents?status=all"), this.web.request("/monitors", "/monitors"),
        ]);
        if (r.body?.incidents) this.incidents = r.body.incidents;
      },
    };
  }
  private incident(): Page | null {
    const i = this.pick(this.incidents);
    if (!i) return null;
    const load = () => Promise.all([
      this.web.request("/incidents/:id", `/incidents/${i.id}`), this.web.request("/monitors/:id/rounds", `/monitors/${i.monitorId}/rounds?limit=200`),
    ]);
    return { load, monitors: [i.monitorId], reloadOnLive: true };
  }

  /** Opens a page, keeps it up to date the way the app does, and leaves after a while. */
  private async view(page: Page, ms: number): Promise<void> {
    const leave = AbortSignal.any([this.signal, AbortSignal.timeout(Math.round(ms))]);
    const until = Date.now() + ms;
    const open: Promise<unknown>[] = [];
    let loading: Promise<unknown> | null = null;
    // A page that is still loading isn't loaded a second time.
    const load = (fn: () => Promise<unknown>) => {
      if (!loading) open.push((loading = fn().finally(() => { loading = null; })));
      return loading;
    };
    await load(page.load);
    const stream = async () => {
      while (page.monitors?.length && !leave.aborted) {
        await this.web.live(page.monitors, leave, () => void load(page.load), (u) => {
          const old = this.verdicts.get(u.monitorId ?? "");
          this.verdicts.set(u.monitorId ?? "", u.verdict ?? "");
          if (old !== undefined && old !== u.verdict) open.push(this.openIncidents());
          if (page.reloadOnLive) void load(page.load);
        });
        await sleep(3_000, undefined, { signal: leave }).catch(() => {}); // EventSource's wait before it connects again
      }
    };
    const poll = async () => {
      while (Date.now() + POLL_MS < until && !leave.aborted) {
        await sleep(POLL_MS, undefined, { signal: leave }).catch(() => {});
        if (!leave.aborted) void load(page.load);
      }
    };
    await Promise.all([stream(), poll(), sleep(Math.max(0, until - Date.now()), undefined, { signal: leave }).catch(() => {})]);
    await Promise.all(open); // answers that are still under way count as well
  }

  async browse(): Promise<void> {
    while (!this.signal.aborted) {
      this.loginStatus = (await this.web.login(this.account)).status;
      if (this.loginStatus < 300 && this.loginStatus > 0) break;
      await sleep(5_000, undefined, { signal: this.signal }).catch(() => {});
    }
    if (this.signal.aborted) return;
    await Promise.all([this.web.request("/auth/me", "/auth/me"), this.web.request("/regions", "/regions"), this.dashboard().load()]);
    const shell = (async () => {
      while (!this.signal.aborted) {
        await this.openIncidents();
        await sleep(POLL_MS, undefined, { signal: this.signal }).catch(() => {});
      }
    })();
    const pages = [() => this.dashboard(), () => this.monitor(), () => this.dashboard(), () => this.incidentList(), () => this.incident(), () => this.monitor()];
    for (let i = 0; !this.signal.aborted; i++) {
      const page = pages[i % pages.length]!();
      if (page) await this.view(page, THINK_MS[0] + this.random() * (THINK_MS[1] - THINK_MS[0]));
      else await sleep(1_000, undefined, { signal: this.signal }).catch(() => {});
    }
    await shell;
  }
}

export type Crowd = { calls: ApiCall[]; signedIn(): number; leave(): Promise<void> };
/** Lets `count` visitors in, one every 2 s; they stay until leave(). */
export function enter(count: number, accounts: number): Crowd {
  const calls: ApiCall[] = [];
  const ctl = new AbortController();
  const visitors = Array.from({ length: count }, (_, n) => new Visitor(n, accounts, calls, ctl.signal));
  const visits = visitors.map(async (v, n) => {
    await sleep(n * 2_000, undefined, { signal: ctl.signal }).catch(() => {});
    await v.browse();
  });
  const all = Promise.all(visits);
  all.catch(() => {}); // awaited in leave
  return {
    calls,
    signedIn: () => visitors.filter((v) => v.loginStatus >= 200 && v.loginStatus < 300).length,
    leave: async () => {
      ctl.abort();
      await all;
    },
  };
}
