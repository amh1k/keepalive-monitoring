// The ka-m6 stack: Docker, Postgres, Redis, the fleet, the alert receiver and API accounts.
// Every Docker command goes through here and is refused for anything outside project ka-m6.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import type { Check, Hook, LeaderLine } from "./types.ts";

export const PROJECT = "ka-m6";
export const ROOT = resolve(import.meta.dirname, "../..");
const GENERATED = join(import.meta.dirname, ".generated");
const HOSTS_FILE = join(GENERATED, "hosts.json");
const BUILD_FILE = join(GENERATED, "build.json");
const FILES = ["infra/compose/docker-compose.dev.yml", "tests/chaos/compose.override.yml", HOSTS_FILE];

export const API = "http://127.0.0.1:3900";
const HOOKS = "http://127.0.0.1:4699";
const FLEET = "http://127.0.0.1:4799";
const PORTS = [3900, 5933, 6939, 4699, 4799];
const SUBNETS = ["10.213.177.0/24", "10.213.178.0/24"];
const FLEET_IP = "10.213.177.10";
const ORIGIN = "http://localhost:5173"; // KA_WEB_ORIGIN of the dev compose file
export const MIN_FREE_MB = 1200;

export const SERVICES = [
  "db", "redis", "api", "scheduler-a", "scheduler-b", "evaluator-a", "evaluator-b",
  "probe-fra", "probe-iad", "probe-sin", "notifier", "hooksink", "fleet",
] as const;
export type Service = (typeof SERVICES)[number];

export const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const hostName = (n: number) => `h${String(n).padStart(4, "0")}`;

export async function until<T>(what: string, timeoutMs: number, fn: () => Promise<T | undefined | false>, everyMs = 500, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    if (signal?.aborted) throw new Error(String(signal.reason));
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await sleepMs(everyMs);
  }
}

// ---- Docker ----

const exec = promisify(execFile);

/** Only what docker needs: no KA_ or COMPOSE_ variable of the caller reaches the compose files. */
function dockerEnv(): NodeJS.ProcessEnv {
  const keep = Object.entries(process.env).filter(([k]) => k === "PATH" || k === "HOME" || k.startsWith("DOCKER_"));
  return Object.fromEntries(keep);
}

async function docker(args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
  try {
    return await exec("docker", args, { cwd: ROOT, env: dockerEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as Error & { stderr?: string };
    throw new Error(`docker ${args.slice(0, 12).join(" ")}: ${(err.stderr || err.message).trim().slice(-2000)}`);
  }
}

const composeArgs = (args: string[]) =>
  ["compose", "--env-file", "/dev/null", "-p", PROJECT, ...FILES.flatMap((f) => ["-f", f]), "--profile", "stack", "--profile", "tools", ...args];

type Resolved = {
  name: string;
  services: Record<string, { image?: string; container_name?: string; mem_limit?: string; ports?: { host_ip?: string; published?: string }[]; environment?: Record<string, string> }>;
  networks: Record<string, { name: string; external?: boolean }>;
  volumes: Record<string, { name: string; external?: boolean }>;
};

/** Refuses to go on when the compose files would touch anything outside this project. */
async function assertOwnProject(): Promise<Resolved> {
  const cfg = JSON.parse((await docker(composeArgs(["config", "--format", "json"]))).stdout) as Resolved;
  const wrong: string[] = [];
  if (cfg.name !== PROJECT) wrong.push(`project ${cfg.name}`);
  for (const [name, s] of Object.entries(cfg.services)) {
    if (s.container_name) wrong.push(`${name}: fixed container name ${s.container_name}`);
    if (/^keepalive-/.test(s.image ?? "") && !s.image!.endsWith(":m6")) wrong.push(`${name}: image ${s.image}`);
    if (!s.mem_limit) wrong.push(`${name}: no memory limit`);
    for (const p of s.ports ?? []) {
      if (p.host_ip !== "127.0.0.1" || !PORTS.includes(Number(p.published))) wrong.push(`${name}: port ${p.host_ip}:${p.published}`);
    }
  }
  for (const x of [...Object.values(cfg.networks), ...Object.values(cfg.volumes)]) {
    if (x.external || !x.name.startsWith(`${PROJECT}_`)) wrong.push(`network or volume ${x.name}`);
  }
  if (wrong.length) throw new Error(`refusing to run, this is not only ${PROJECT}: ${wrong.join("; ")}`);
  return cfg;
}

const compose = (args: string[], timeoutMs = 300_000) => docker(composeArgs(args), timeoutMs);

type Container = {
  Id: string; Image: string; RestartCount: number; Config: { Labels: Record<string, string> };
  State: { Status: string; Running: boolean; Paused: boolean; StartedAt: string; FinishedAt: string; ExitCode: number; OOMKilled: boolean };
};

async function inspect(ids: string[]): Promise<Container[]> {
  return ids.length ? (JSON.parse((await docker(["inspect", ...ids])).stdout) as Container[]) : [];
}

const ids = new Map<Service, string>();

/** Finds the project's containers and checks their labels. Their ids stay the same through kills and restarts. */
export async function findContainers(): Promise<Map<Service, Container>> {
  const { stdout } = await docker(["ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=${PROJECT}`,
    "--filter", "label=com.docker.compose.oneoff=False"]);
  const out = new Map<Service, Container>();
  for (const c of await inspect(stdout.split("\n").filter(Boolean))) {
    if (c.Config.Labels["com.docker.compose.project"] !== PROJECT) throw new Error(`container ${c.Id} is not in ${PROJECT}`);
    out.set(c.Config.Labels["com.docker.compose.service"] as Service, c);
  }
  ids.clear();
  for (const s of SERVICES) {
    const c = out.get(s);
    if (!c) throw new Error(`${PROJECT} has no container for ${s}: run "npm run chaos:up" first`);
    ids.set(s, c.Id);
  }
  return out;
}

/**
 * docker kill | stop | start | restart | pause | unpause for services of this project. Docker takes some 0.1 to
 * 1 s to carry a command out, so the exit times it recorded are returned as well.
 */
export async function container(op: "kill" | "stop" | "start" | "restart" | "pause" | "unpause", ...services: Service[]) {
  const targets = services.map((s) => {
    const id = ids.get(s);
    if (!id) throw new Error(`unknown container ${s}`);
    return id;
  });
  const at = Date.now();
  await docker([op, ...targets]);
  const doneAt = Date.now();
  if (op !== "kill" && op !== "stop" && op !== "restart") return { at, doneAt };
  const exited = (await inspect(targets)).map((c, i) => [services[i], c.State.FinishedAt]);
  return { at, doneAt, detail: { exitedAt: Object.fromEntries(exited) as Record<string, string> } };
}

export const states = async (): Promise<Record<string, Container["State"] & { restarts: number }>> =>
  Object.fromEntries([...(await findContainers())].map(([s, c]) => [s, { ...c.State, restarts: c.RestartCount }]));

/** Unpauses and starts whatever a fault or an interrupted run left behind. */
export async function healContainers(): Promise<string[]> {
  const found = await findContainers();
  const done: string[] = [];
  for (const s of SERVICES) {
    const st = found.get(s)!.State;
    if (st.Paused) await container("unpause", s);
    else if (!st.Running) await container("start", s);
    else continue;
    done.push(s);
  }
  return done;
}

const SECRETS: [RegExp, string][] = [
  [/(:\/\/[^:@/\s"]+:)[^@\s"]+@/g, "$1***@"],
  [/\bdev[-_](?:only|probe|api|scheduler|evaluator|notifier|link)[\w-]*/g, "***"],
];
export const redact = (s: string) => SECRETS.reduce((t, [re, to]) => t.replace(re, to), s);

function isProblem(line: string): boolean {
  const body = line.slice(line.indexOf(" ") + 1);
  if (body.startsWith("{")) return /"level":"(warn|error|fatal)"/i.test(body);
  return /\b(WARNING|ERROR|FATAL|PANIC)\b|\bpanic:|^\d+:[MSC] .* # /.test(body);
}

const containerLog = async (id: string, from: number, to: number): Promise<string[]> => {
  const { stdout, stderr } = await docker(["logs", "--timestamps", "--since", new Date(from).toISOString(), "--until", new Date(to).toISOString(), id]);
  return `${stdout}\n${stderr}`.split("\n").filter(Boolean).sort();
};

const LEADER_MESSAGES = new Set(["became leader", "stopped leading", "loaded monitors", "evaluator leading"]);

/** What the schedulers and evaluators logged about leading, with their own time stamps: finer than polling. */
export async function leaderLog(from: number, to: number): Promise<LeaderLine[]> {
  const out: LeaderLine[] = [];
  for (const [s, id] of ids) {
    if (!/^(scheduler|evaluator)-/.test(s)) continue;
    for (const line of await containerLog(id, from, to)) {
      const json = line.slice(line.indexOf(" ") + 1);
      if (!json.startsWith("{")) continue;
      const { time, msg } = JSON.parse(json) as { time: string; msg: string };
      if (LEADER_MESSAGES.has(msg)) out.push({ at: Date.parse(time), service: s, msg });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Each container's warnings and errors between two times, shortened and without passwords. */
export async function problemLogs(from: number, to: number, maxLines = 200): Promise<Record<string, { total: number; lines: string[] }>> {
  const out: Record<string, { total: number; lines: string[] }> = {};
  for (const [s, id] of ids) {
    const lines = (await containerLog(id, from, to)).filter(isProblem);
    if (lines.length) out[s] = { total: lines.length, lines: lines.slice(0, maxLines).map((l) => redact(l).slice(0, 500)) };
  }
  return out;
}

// ---- The machine ----

export function freeMemoryMb(): number {
  const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
  return m ? Math.round(Number(m[1]) / 1024) : Infinity;
}
export const load1 = () => loadavg()[0]!;
export function assertMemory(): void {
  const mb = freeMemoryMb();
  if (mb < MIN_FREE_MB) throw new Error(`only ${mb} MB of memory available, the chaos stack needs ${MIN_FREE_MB} MB to spare: stop something first`);
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = net.createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true)));
    s.listen(port, "127.0.0.1");
  });
}

const ipNum = (ip: string) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
function overlap(a: string, b: string): boolean {
  const range = (c: string) => {
    const [ip, bits] = c.split("/") as [string, string];
    const size = 2 ** (32 - Number(bits));
    const from = Math.floor(ipNum(ip) / size) * size;
    return [from, from + size - 1] as const;
  };
  const [x, y] = [range(a), range(b)];
  return x[0] <= y[1] && y[0] <= x[1];
}

async function assertRoomForStack(): Promise<void> {
  const own = (await docker(["ps", "-q", "--filter", `label=com.docker.compose.project=${PROJECT}`])).stdout.trim();
  if (!own) {
    for (const p of PORTS) if (!(await portFree(p))) throw new Error(`port ${p} is already in use`);
  }
  const nets = (await docker(["network", "ls", "-q"])).stdout.split("\n").filter(Boolean);
  type Net = { Name: string; Labels: Record<string, string> | null; IPAM: { Config: { Subnet?: string }[] | null } };
  for (const n of JSON.parse((await docker(["network", "inspect", ...nets])).stdout) as Net[]) {
    if (n.Labels?.["com.docker.compose.project"] === PROJECT) continue;
    for (const c of n.IPAM.Config ?? []) {
      const hit = c.Subnet?.includes(".") && SUBNETS.find((s) => overlap(s, c.Subnet!));
      if (hit) throw new Error(`subnet ${hit} is taken by the Docker network ${n.Name} (${c.Subnet})`);
    }
  }
}

async function git(...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })).stdout;
}
export async function sourceState() {
  const changed = (await git("status", "--porcelain", "--untracked-files=all")).split("\n").filter(Boolean);
  return { commit: (await git("rev-parse", "HEAD")).trim(), dirty: changed.length > 0, changed };
}

/** What the images were built from, plus the image each container runs. */
export async function buildInfo(): Promise<Record<string, unknown>> {
  let built: unknown = null;
  try {
    built = JSON.parse(readFileSync(BUILD_FILE, "utf8"));
  } catch {
    // never built by this harness
  }
  const images = Object.fromEntries([...(await findContainers())].map(([s, c]) => [s, c.Image]));
  return { ...(await sourceState()), imagesBuiltFrom: built, images };
}

// ---- Up and down ----

/** The probes and the API find the fleet's hosts in /etc/hosts: Docker's DNS is not part of what is tested. */
function writeHosts(n: number): void {
  mkdirSync(GENERATED, { recursive: true });
  const extra_hosts = Array.from({ length: n }, (_, i) => `${hostName(i + 1)}.fleet:${FLEET_IP}`);
  const services = Object.fromEntries(["api", "probe-fra", "probe-iad", "probe-sin"].map((s) => [s, { extra_hosts }]));
  writeFileSync(HOSTS_FILE, JSON.stringify({ services }, null, 1));
}
export const hostCount = (): number =>
  (JSON.parse(readFileSync(HOSTS_FILE, "utf8")) as { services: { api: { extra_hosts: string[] } } }).services.api.extra_hosts.length;

export async function up(opts: { hosts: number; build: boolean; log: (s: string) => void }): Promise<void> {
  assertMemory();
  writeHosts(opts.hosts);
  await assertOwnProject();
  await assertRoomForStack();
  if (opts.build) {
    const source = await sourceState();
    for (const s of ["api", "scheduler-a", "hooksink", "fleet"]) {
      assertMemory();
      opts.log(`building ${s}`);
      await compose(["build", s], 30 * 60_000);
    }
    writeFileSync(BUILD_FILE, JSON.stringify({ ...source, at: new Date().toISOString() }, null, 1));
  }
  opts.log("starting db and redis");
  await compose(["up", "-d", "--no-build", "--wait", "db", "redis"], 10 * 60_000);
  await compose(["run", "--rm", "--no-deps", "migrate"]);
  await compose(["run", "--rm", "--no-deps", "db-roles"]);
  opts.log("starting the services");
  await compose(["up", "-d", "--no-build", "--wait", ...SERVICES], 10 * 60_000);
  await healthy();
}

/** Waits until every container runs, the APIs answer and both locks are held. */
export async function healthy(): Promise<void> {
  for (const [s, st] of Object.entries(await states())) {
    if ((SERVICES as readonly string[]).includes(s) && (!st.Running || st.Paused)) throw new Error(`${s} is ${st.Status}`);
  }
  const ok = (url: string) => fetch(url, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok);
  await until("the API", 60_000, () => ok(`${API}/healthz`));
  await until("the fleet", 10_000, () => ok(`${FLEET}/healthz`));
  await until("the alert receiver", 10_000, () => ok(`${HOOKS}/healthz`));
  await until("a scheduler and an evaluator holding their locks", 30_000, async () => {
    const h = await lockHolders(pool);
    return h.scheduler !== null && h.evaluator !== null;
  });
}

export async function stop(): Promise<void> {
  await assertOwnProject();
  await healContainers().catch(() => []); // a paused container can't be stopped
  await compose(["stop"]);
}

/** Removes the project's containers, networks and volumes, and nothing without its label. */
export async function down(log: (s: string) => void): Promise<void> {
  await assertOwnProject();
  const label = `label=com.docker.compose.project=${PROJECT}`;
  for (const [kind, list] of [["container", ["ps", "-a"]], ["network", ["network", "ls"]], ["volume", ["volume", "ls"]]] as const) {
    const format = kind === "container" ? "{{.Names}}" : "{{.Name}}";
    const names = (await docker([...list, "--filter", label, "--format", format])).stdout.split("\n").filter(Boolean);
    const foreign = names.filter((n) => !n.startsWith(`${PROJECT}-`) && !n.startsWith(`${PROJECT}_`));
    if (foreign.length) throw new Error(`refusing to remove ${foreign.join(", ")}`);
    log(`${kind}s: ${names.join(", ") || "none"}`);
  }
  await compose(["down", "--volumes"]);
}

// ---- Postgres ----

const PG = { connectionString: "postgres://postgres:postgres@127.0.0.1:5933/keepalive?sslmode=disable", connectionTimeoutMillis: 2_000 };
export const pool = new pg.Pool({ ...PG, max: 3, application_name: "chaos" });
pool.on("error", () => {}); // Postgres is restarted on purpose; the next query connects again
export const query = async <T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await pool.query<T>(sql, params)).rows;

const LOCKS = { 7201001: "scheduler", 7201002: "evaluator" } as const; // pkg/leader
export type Holders = { scheduler: string | null; evaluator: string | null };

/** Who holds each leader lock: "<application_name>/<pid>", so a restarted process is a new holder. */
export async function lockHolders(db: { query: pg.Pool["query"] }): Promise<Holders> {
  const { rows } = await db.query<{ key: string; holder: string }>(
    `SELECT l.objid::text AS key, a.application_name || '/' || a.pid AS holder
     FROM pg_locks l JOIN pg_stat_activity a USING (pid)
     WHERE l.locktype = 'advisory' AND l.classid = 0 AND l.objid IN (7201001, 7201002) AND l.granted`);
  const out: Holders = { scheduler: null, evaluator: null };
  for (const r of rows) out[LOCKS[Number(r.key) as keyof typeof LOCKS]] = r.holder;
  return out;
}

/**
 * A connection of its own for polling, opened again after every failure. The short timeouts matter: while
 * Postgres restarts, Docker's port proxy accepts connections that nothing answers.
 */
export class LockPoller {
  private client: pg.Client | null = null;
  async read(): Promise<Holders | null> {
    try {
      if (!this.client) {
        const c = new pg.Client({ ...PG, connectionTimeoutMillis: 400, query_timeout: 1_000, application_name: "chaos-locks" });
        c.on("error", () => (this.client = null));
        await c.connect();
        this.client = c;
      }
      return await lockHolders(this.client as unknown as pg.Pool);
    } catch {
      void this.client?.end().catch(() => {});
      this.client = null;
      return null;
    }
  }
  async close(): Promise<void> {
    await this.client?.end().catch(() => {});
  }
}

// ---- Redis: just enough of its protocol, so that no package is needed ----

type Reply = string | number | null | Error | Reply[];

function parseReply(b: Buffer, at: number): { value: Reply; next: number } | null {
  const eol = b.indexOf("\r\n", at);
  if (eol < 0) return null;
  const line = b.toString("latin1", at + 1, eol);
  const next = eol + 2;
  switch (b[at]) {
    case 0x2b: return { value: line, next }; // +
    case 0x2d: return { value: new Error(line), next }; // -
    case 0x3a: return { value: Number(line), next }; // :
    case 0x24: { // $
      const n = Number(line);
      if (n < 0) return { value: null, next };
      return b.length < next + n + 2 ? null : { value: b.toString("latin1", next, next + n), next: next + n + 2 };
    }
    case 0x2a: { // *
      const n = Number(line);
      if (n < 0) return { value: null, next };
      const items: Reply[] = [];
      let pos = next;
      for (let i = 0; i < n; i++) {
        const r = parseReply(b, pos);
        if (!r) return null;
        items.push(r.value);
        pos = r.next;
      }
      return { value: items, next: pos };
    }
    default: throw new Error("unexpected reply from Redis");
  }
}

/** Runs commands on a fresh connection and returns their replies. */
export function redis(...commands: string[][]): Promise<Reply[]> {
  return new Promise((res, rej) => {
    const sock = net.connect(6939, "127.0.0.1");
    let buf: Buffer = Buffer.alloc(0);
    const out: Reply[] = [];
    let pos = 0;
    const fail = (e: Error) => (sock.destroy(), rej(e));
    sock.setTimeout(2_000, () => fail(new Error("Redis did not answer")));
    sock.on("error", fail);
    sock.on("close", () => rej(new Error("Redis closed the connection")));
    sock.on("connect", () => {
      for (const c of commands) sock.write(`*${c.length}\r\n${c.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`);
    });
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      try {
        for (let r = parseReply(buf, pos); r; r = pos < buf.length ? parseReply(buf, pos) : null) {
          out.push(r.value);
          pos = r.next;
        }
      } catch (e) {
        return fail(e as Error);
      }
      if (out.length < commands.length) return;
      res(out);
      sock.destroy();
    });
  });
}

/** Request limits and the daily mail caps: 20 confirmation mails a day would end a campaign after 10 runs. */
export const resetRateLimits = () =>
  redis(["EVAL", "for _,p in ipairs(ARGV) do for _,k in ipairs(redis.call('KEYS', p)) do redis.call('DEL', k) end end", "0", "ka:rl:*", "ka:email:*"]);

/** The results stream as the evaluator measures it (services/evaluator streamstats.go). */
export async function readBacklog(): Promise<{ lagS: number; pending: number; entries: number }> {
  const [groups, newest, pending, entries] = await redis(
    ["XINFO", "GROUPS", "ka:results"], ["XREVRANGE", "ka:results", "+", "-", "COUNT", "1"],
    ["XPENDING", "ka:results", "evaluators"], ["XLEN", "ka:results"],
  );
  for (const r of [groups, newest, pending, entries]) if (r instanceof Error) throw r;
  const ms = (id: Reply) => Number(String(id).split("-")[0]);
  const group = (groups as Reply[][]).find((g) => g[g.indexOf("name") + 1] === "evaluators");
  if (!group) throw new Error("no consumer group");
  const p = pending as Reply[];
  const last = newest as Reply[][];
  const behind = Number(p[0]) > 0 ? ms(p[1]!) : ms(group[group.indexOf("last-delivered-id") + 1]!);
  return { lagS: last.length ? Math.max(0, ms(last[0]![0]!) - behind) / 1000 : 0, pending: Number(p[0]), entries: entries as number };
}

// ---- Fleet and alert receiver ----

async function http(url: string, method = "GET"): Promise<Response> {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status}`);
  return res;
}

export const fleet = {
  /** Changes hosts ("*" = all) and returns when it took effect. */
  async mode(hosts: string[] | "*", mode: string): Promise<number> {
    const q = new URLSearchParams({ hosts: hosts === "*" ? "*" : hosts.join(","), mode });
    return Date.parse(((await (await http(`${FLEET}/mode?${q}`, "POST")).json()) as { at: string }).at);
  },
  clear: () => http(`${FLEET}/log`, "DELETE"),
  async log(): Promise<Check[]> {
    const { checks, lost } = (await (await http(`${FLEET}/log`)).json()) as { checks: (Omit<Check, "at"> & { at: string })[]; lost: number };
    if (lost) throw new Error(`the fleet's log overflowed: ${lost} checks not recorded`);
    return checks.map((c) => ({ ...c, at: Date.parse(c.at) }));
  },
  now: async () => Date.parse(((await (await http(`${FLEET}/time`)).json()) as { now: string }).now),
};

type SinkRequest = { path: string; headers: Record<string, string[]>; body: string; at: string; status: number; abandoned?: boolean };
export const sink = {
  /** Forgets the requests and every failure and delay. */
  clear: () => http(`${HOOKS}/_requests`, "DELETE"),
  all: async () => (await (await http(`${HOOKS}/_requests`)).json()) as SinkRequest[],
  async hooks(prefix: string): Promise<Hook[]> {
    return (await sink.all()).filter((r) => r.path.startsWith(prefix)).map((r) => ({
      path: r.path, at: Date.parse(r.at), status: r.status, abandoned: r.abandoned ?? false,
      event: r.headers["X-Keepalive-Event"]?.[0] ?? "", key: r.headers["X-Keepalive-Idempotency-Key"]?.[0] ?? "",
    }));
  },
  fail: (paths: string[], on: boolean) =>
    Promise.all(paths.map((p) => http(`${HOOKS}/_fail?${new URLSearchParams({ path: p, on: on ? "1" : "0" })}`, "POST"))),
  delay: (paths: string[], ms: number) =>
    Promise.all(paths.map((p) => http(`${HOOKS}/_delay?${new URLSearchParams({ path: p, ms: String(ms) })}`, "POST"))),
};

/** Each container clock minus this process's clock, from the fastest of ten round trips. */
export async function clockOffsets(): Promise<Record<string, { offsetMs: number; roundTripMs: number }>> {
  const clocks: Record<string, () => Promise<number>> = {
    db: async () => Number((await query<{ t: string }>("SELECT extract(epoch FROM clock_timestamp()) * 1000 AS t"))[0]!.t),
    redis: async () => {
      const [t] = await redis(["TIME"]);
      return Number((t as string[])[0]) * 1000 + Number((t as string[])[1]) / 1000;
    },
    fleet: fleet.now,
  };
  const out: Record<string, { offsetMs: number; roundTripMs: number }> = {};
  const wall = () => performance.timeOrigin + performance.now();
  for (const [name, read] of Object.entries(clocks)) {
    let best = { offsetMs: 0, roundTripMs: Infinity };
    for (let i = 0; i < 10; i++) {
      // performance.now doesn't follow wall clock corrections; Date.now does.
      const drift = Date.now() - wall();
      const from = wall();
      const t = await read();
      const to = wall();
      if (to - from < best.roundTripMs) best = { offsetMs: t - (from + to) / 2 - drift, roundTripMs: to - from };
    }
    out[name] = { offsetMs: Math.round(best.offsetMs * 10) / 10, roundTripMs: Math.round(best.roundTripMs * 10) / 10 };
  }
  return out;
}

// ---- API accounts ----

/** A confirmed account with its own cookies, made the way a user does it. */
export class Account {
  private jar = new Map<string, string>();

  async json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      method, signal: AbortSignal.timeout(15_000), body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0]!;
      this.jar.set(pair.slice(0, pair.indexOf("=")).trim(), pair.slice(pair.indexOf("=") + 1).trim());
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  static async create(name: string): Promise<Account> {
    const a = new Account();
    const email = `${name}@example.com`;
    await a.json("POST", "/api/v2/auth/register", { email, password: "chaos-password-123" });
    const token = await until(`the confirmation mail to ${email}`, 30_000, async () => {
      for (const r of await sink.all()) {
        if (r.path !== "/resend/emails") continue;
        const mail = JSON.parse(r.body) as { to?: string[]; text?: string };
        const found = mail.to?.includes(email) ? /confirm-account\/([A-Za-z0-9_.-]+)/.exec(mail.text ?? "") : null;
        if (found) return found[1];
      }
      return undefined;
    });
    await a.json("POST", "/api/v2/auth/confirm-email", { token });
    return a;
  }

  /** A monitor with a webhook channel of its own that gets its DOWN and RECOVERED alerts. */
  async monitor(host: string, intervalS: number, path: string): Promise<string> {
    const { monitor } = await this.json("POST", "/api/v2/monitors", {
      type: "HTTP", name: host, target: `http://${host}.fleet:8080/`, intervalS, regions: ["fra", "iad", "sin"],
    });
    const { channel } = await this.json("POST", "/api/v2/channels", {
      type: "WEBHOOK", name: host, config: { url: `http://hooksink:8090${path}` },
    });
    await this.json("PUT", `/api/v2/monitors/${monitor.id}/policies`, { policies: [{ channelId: channel.id, events: ["DOWN", "RECOVERED"] }] });
    return monitor.id;
  }
}

/** Pauses every monitor. Finished runs keep their rows, but nothing checks them any more. */
export async function pauseMonitors(): Promise<number> {
  const rows = await query<{ id: string }>("UPDATE monitors SET paused_at = now() WHERE paused_at IS NULL AND deleted_at IS NULL RETURNING id");
  if (rows.length) await redis(...rows.map((r) => ["PUBLISH", "ka:events:monitor", JSON.stringify({ monitorId: r.id, op: "OP_UPDATED" })]));
  return rows.length;
}
