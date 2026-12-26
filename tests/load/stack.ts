// The ka-m6-load stack: Docker, the shared limit, Postgres, Redis, the fleet and the alert receiver.
// Every Docker command goes through here and is refused for anything outside project ka-m6-load.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { freeMemoryMb, hostName, lockHolders, MIN_FREE_MB, redact, ROOT, sleepMs, sourceState, until } from "../chaos/stack.ts";
import { type CgSample, cpuMax, limitProblem, LIMITED, type Limits, parseSample, type StreamSample } from "./analyze.ts";

export const PROJECT = "ka-m6-load";
const GENERATED = join(import.meta.dirname, ".generated");
const ENV_FILE = join(GENERATED, "stack.env");
const HOSTS_FILE = join(GENERATED, "hosts.json");
const FILES = ["infra/compose/docker-compose.prod.yml", "tests/load/compose.override.yml", HOSTS_FILE];
const PORTS = [3901, 5934, 6940, 4700, 4800];
const SUBNETS = ["10.213.179.0/24", "10.213.180.0/24"];
const FLEET_IP = "10.213.179.10";
export const API = "http://127.0.0.1:3901";
export const ORIGIN = "https://load.example.org"; // KA_WEB_ORIGIN
const HOOKS = "http://127.0.0.1:4700";
const FLEET = "http://127.0.0.1:4800";

/** What the production services get together: 2 GB minus the system and Docker, as in the test of 24 December. */
export const MEMORY_BYTES = 1460 * 1024 * 1024;
export const CPU_MODES = { burst: 2, floor: 0.4 } as const;
export type CpuMode = keyof typeof CPU_MODES;
/** Everything together may use about 3.5 GB; MIN_FREE_MB must stay free besides. */
const STACK_MB = 3_500;

const OTHERS = ["probe-fra", "probe-iad", "probe-sin", "fleet", "hooksink", "cgstat"] as const;
export const SERVICES = [...LIMITED, ...OTHERS] as const;
export type Service = (typeof SERVICES)[number];

export const ENC_KEYS = "1:ZGV2LW9ubHktbG9hZC1rZXktMDEyMzQ1Njc4OWFiY2Q=";
const REDIS_PASSWORD = "dev-only-load-redis";
const DB_PASSWORD = "dev-only-load-postgres";
const probe = (region: string) => `dev-only-load-probe-${region}-0123456789abcdef`;
/** Everything the production file asks for. No real secret, and no .env file is read. */
const STACK_ENV: Record<string, string> = {
  KA_DOMAIN: "load.example.org", KA_IMAGE_TAG: "m6",
  POSTGRES_PASSWORD: DB_PASSWORD, KA_REDIS_PASSWORD: REDIS_PASSWORD,
  KA_API_DB_PASSWORD: "dev-only-load-api", KA_SCHEDULER_DB_PASSWORD: "dev-only-load-scheduler",
  KA_EVALUATOR_DB_PASSWORD: "dev-only-load-evaluator", KA_NOTIFIER_DB_PASSWORD: "dev-only-load-notifier",
  KA_JWT_SECRET: "dev-only-load-jwt-0123456789abcdef0123456789", KA_LINK_SECRET: "dev-only-load-link-0123456789abcdef0123456789",
  KA_ENC_KEYS: ENC_KEYS,
  KA_PROBES: ["fra", "iad", "sin"].map((r) => `${r}=http://probe-${r}:8081`).join(","),
  KA_PROBE_SECRETS: ["fra", "iad", "sin"].map((r) => `${r}=${probe(r)}`).join(","),
  KA_PROBE_CONCURRENCY: "5", KA_DETECTION: "shadow",
  KA_MAX_MONITORS_TOTAL: "100000", // the one cap that is raised
  // prod.env.example, "For a 2 GB server"
  KA_PG_SHARED_BUFFERS: "256MB", KA_PG_EFFECTIVE_CACHE_SIZE: "768MB", KA_PG_MAINTENANCE_WORK_MEM: "64MB", KA_PG_WORK_MEM: "4MB",
  KA_REDIS_MAXMEMORY: "128mb",
  // For services that are not started here.
  GRAFANA_OTLP_ENDPOINT: "http://unused.invalid", GRAFANA_OTLP_INSTANCE_ID: "unused", GRAFANA_OTLP_TOKEN: "unused",
  R2_ACCOUNT_ID: "unused", R2_ACCESS_KEY_ID: "unused", R2_SECRET_ACCESS_KEY: "unused", R2_BUCKET: "unused",
};

// ---- Docker ----

const exec = promisify(execFile);

/** Only what docker needs: no KA_ or COMPOSE_ variable of the caller reaches the compose files. */
const dockerEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "PATH" || k === "HOME" || k.startsWith("DOCKER_")));

async function docker(args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
  try {
    return await exec("docker", args, { cwd: ROOT, env: dockerEnv(), timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  } catch (e) {
    const err = e as Error & { stderr?: string };
    throw new Error(redact(`docker ${args.slice(0, 14).join(" ")}: ${(err.stderr || err.message).trim().slice(-2000)}`));
  }
}
const compose = (args: string[], timeoutMs = 300_000) =>
  docker(["compose", "--env-file", ENV_FILE, "-p", PROJECT, ...FILES.flatMap((f) => ["-f", f]), "--profile", "tools", ...args], timeoutMs);

type Resolved = {
  name: string;
  services: Record<string, {
    image?: string; container_name?: string; mem_limit?: string; cgroup_parent?: string; privileged?: boolean; pid?: string; ipc?: string;
    cap_add?: string[]; network_mode?: string; ports?: { host_ip?: string; published?: string }[]; volumes?: { type: string; source?: string; read_only?: boolean }[];
  }>;
  networks: Record<string, { name: string; external?: boolean }>;
  volumes?: Record<string, { name: string; external?: boolean }>;
};

function writeFiles(hosts: number): void {
  mkdirSync(GENERATED, { recursive: true });
  writeFileSync(ENV_FILE, Object.entries(STACK_ENV).map(([k, v]) => `${k}=${v}\n`).join(""));
  const extra_hosts = Array.from({ length: hosts }, (_, i) => `${hostName(i + 1)}.fleet:${FLEET_IP}`);
  const services = Object.fromEntries(["probe-fra", "probe-iad", "probe-sin"].map((s) => [s, { extra_hosts }]));
  writeFileSync(HOSTS_FILE, JSON.stringify({ services }, null, 1));
}

/** Refuses to go on when the compose files would touch anything outside this project, or a service has no limit. */
async function assertOwnProject(): Promise<Resolved> {
  const cfg = JSON.parse((await compose(["config", "--format", "json"])).stdout) as Resolved;
  const wrong: string[] = [];
  if (cfg.name !== PROJECT) wrong.push(`project ${cfg.name}`);
  for (const [name, s] of Object.entries(cfg.services)) {
    const shared = (LIMITED as readonly string[]).includes(name) || name === "burn";
    if (s.container_name) wrong.push(`${name}: fixed container name ${s.container_name}`);
    if (/keepalive-/.test(s.image ?? "") && !/^keepalive-[a-z]+:m6$/.test(s.image!)) wrong.push(`${name}: image ${s.image}`);
    if (shared ? s.cgroup_parent !== `/${PROJECT}` : !s.mem_limit || s.cgroup_parent) wrong.push(`${name}: not under the right limit`);
    if (s.privileged || s.pid || s.ipc || s.cap_add?.length || s.network_mode === "host") wrong.push(`${name}: more rights than it needs`);
    for (const v of s.volumes ?? []) if (v.type === "bind" && !v.source?.startsWith(`${ROOT}/`)) wrong.push(`${name}: mounts ${v.source}`);
    for (const p of s.ports ?? []) {
      if (p.host_ip !== "127.0.0.1" || !PORTS.includes(Number(p.published))) wrong.push(`${name}: port ${p.host_ip}:${p.published}`);
    }
  }
  for (const s of SERVICES) if (!cfg.services[s]) wrong.push(`${s} is missing`);
  for (const x of [...Object.values(cfg.networks), ...Object.values(cfg.volumes ?? {})]) {
    if (x.external || !x.name.startsWith(`${PROJECT}_`)) wrong.push(`network or volume ${x.name}`);
  }
  if (wrong.length) throw new Error(`refusing to run, this is not only ${PROJECT}: ${wrong.join("; ")}`);
  return cfg;
}

type Container = {
  Id: string; Image: string; RestartCount: number; Config: { Labels: Record<string, string> };
  State: { Status: string; Running: boolean; StartedAt: string; OOMKilled: boolean };
};
const ids = new Map<Service, string>();

export async function findContainers(): Promise<Map<Service, Container>> {
  const { stdout } = await docker(["ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--filter", "label=com.docker.compose.oneoff=False"]);
  const list = stdout.split("\n").filter(Boolean);
  const out = new Map<Service, Container>();
  for (const c of list.length ? (JSON.parse((await docker(["inspect", ...list])).stdout) as Container[]) : []) {
    if (c.Config.Labels["com.docker.compose.project"] !== PROJECT) throw new Error(`container ${c.Id} is not in ${PROJECT}`);
    out.set(c.Config.Labels["com.docker.compose.service"] as Service, c);
  }
  ids.clear();
  for (const s of SERVICES) {
    if (!out.has(s)) throw new Error(`${PROJECT} has no container for ${s}: run "npm run load:up" first`);
    ids.set(s, out.get(s)!.Id);
  }
  return out;
}
const idOf = (s: Service): string => {
  const id = ids.get(s);
  if (!id) throw new Error(`unknown container ${s}`);
  return id;
};
export async function container(op: "stop" | "start", ...services: Service[]): Promise<void> {
  await docker([op, ...services.map(idOf)]);
}
/** The first 12 characters of each container id, as cgstat.sh prints them. */
export const shortIds = (): Record<string, string> => Object.fromEntries([...ids].map(([s, id]) => [id.slice(0, 12), s]));
export const restarts = async (): Promise<number> => [...(await findContainers()).values()].reduce((n, c) => n + c.RestartCount, 0);

/** Warnings and errors of every container between two times: how often each message came, and the first lines. */
export async function problemLogs(from: number, to: number, maxLines = 30): Promise<Record<string, { total: number; messages: Record<string, number>; lines: string[] }>> {
  const out: Record<string, { total: number; messages: Record<string, number>; lines: string[] }> = {};
  for (const [s, id] of ids) {
    if (s === "cgstat") continue;
    const { stdout, stderr } = await docker(["logs", "--timestamps", "--since", new Date(from).toISOString(), "--until", new Date(to).toISOString(), id]);
    const lines = `${stdout}\n${stderr}`.split("\n").filter((l) => {
      const body = l.slice(l.indexOf(" ") + 1);
      return body.startsWith("{") ? /"level":"(warn|error|fatal)"/i.test(body) : /\b(WARNING|ERROR|FATAL|PANIC)\b|\bpanic:|^\d+:[MSC] .* # /.test(body);
    }).sort();
    const messages: Record<string, number> = {};
    for (const l of lines) {
      const msg = redact(/"msg":"([^"]*)"/.exec(l)?.[1] ?? l.slice(l.indexOf(" ") + 1).replace(/[\d:.-]{8,}/g, "").slice(0, 80));
      messages[msg] = (messages[msg] ?? 0) + 1;
    }
    if (lines.length) out[s] = { total: lines.length, messages, lines: lines.slice(0, maxLines).map((l) => redact(l).slice(0, 400)) };
  }
  return out;
}

// ---- The shared limit ----

export async function setLimits(cpus: number | null): Promise<void> {
  const cpu = cpuMax(cpus);
  try {
    await compose(["run", "--rm", "--no-deps", "-e", `MEMORY=${MEMORY_BYTES}`, "-e", `CPU=${cpu}`, "limits"]);
  } catch (e) {
    throw new Error(`the shared limit could not be set, so nothing may be measured: ${e instanceof Error ? e.message : e}`);
  }
  await assertLimits({ memoryBytes: MEMORY_BYTES, cpus });
}
/** The counters now, read by the sampler container and not by the one that set the limits. */
async function cgroupNow(): Promise<CgSample> {
  const { stdout } = await docker(["exec", idOf("cgstat"), "sh", "/cgstat.sh", "once"]);
  const s = parseSample(`${new Date().toISOString()} ${stdout.trim()}`);
  if (!s) throw new Error(`the shared cgroup /${PROJECT} can't be read`);
  return s;
}
/** The limits are set, and the eight services are in the cgroup they apply to. */
export async function assertLimits(want: Limits): Promise<void> {
  await findContainers();
  const now = await cgroupNow();
  const problem = limitProblem(now, want);
  if (problem) throw new Error(`the shared limit is not in force: ${problem}`);
  const outside = LIMITED.filter((s) => !now.groups[idOf(s).slice(0, 12)]);
  if (outside.length) throw new Error(`outside the shared limit: ${outside.join(", ")}`);
}
/** Runs four busy loops inside the limit and returns the CPUs used together. */
export async function burnTest(cpus: number): Promise<number> {
  const burning = compose(["run", "--rm", "--no-deps", "burn"]);
  burning.catch(() => {}); // awaited below
  const usage = (s: CgSample) => Number(s.groups["."]!["usage_usec"]);
  await sleepMs(2_500);
  const a = await cgroupNow();
  await sleepMs(2_000);
  const b = await cgroupNow();
  await burning;
  const used = Math.round((usage(b) - usage(a)) / (b.at - a.at) / 10) / 100;
  if (used < cpus * 0.7) throw new Error(`the CPU limit could not be tested: only ${used} CPUs used`);
  if (used > cpus * 1.15) throw new Error(`the CPU limit does not hold: ${used} CPUs used, ${cpus} allowed`);
  return used;
}
export async function cgroupSamples(from: number, to: number): Promise<CgSample[]> {
  const { stdout } = await docker(["logs", "--timestamps", "--since", new Date(from).toISOString(), "--until", new Date(to).toISOString(), idOf("cgstat")]);
  return stdout.split("\n").flatMap((l) => parseSample(l) ?? []);
}

// ---- The machine ----

export function assertMemory(mb = MIN_FREE_MB): void {
  const free = freeMemoryMb();
  if (free < mb) throw new Error(`only ${free} MB of memory available, ${mb} MB needed: stop something first`);
}
const running = async (project: string) =>
  (await docker(["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`])).stdout.split("\n").filter(Boolean).length;
/** Two campaigns at once would measure each other. */
export async function assertAlone(): Promise<void> {
  if (await running("ka-m6")) throw new Error("the chaos stack ka-m6 is running: its campaign and this one would disturb each other");
}

const portFree = (port: number) => new Promise<boolean>((res) => {
  const s = net.createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true)));
  s.listen(port, "127.0.0.1");
});
async function assertRoom(): Promise<void> {
  if (await running(PROJECT)) return;
  assertMemory(MIN_FREE_MB + STACK_MB);
  for (const p of PORTS) if (!(await portFree(p))) throw new Error(`port ${p} is already in use`);
  for (const image of ["keepalive-api", "keepalive-go", "keepalive-hooksink", "keepalive-fleet"]) {
    await docker(["image", "inspect", `${image}:m6`]).catch(() => { throw new Error(`no image ${image}:m6: "npm run chaos:up" builds it`); });
  }
}

// ---- Up and down ----

/** The compose files as they would run, checked. Starts nothing. Without a number the hosts stay as they are. */
export async function check(hosts?: number): Promise<Resolved> {
  if (hosts || !existsSync(HOSTS_FILE)) writeFiles(hosts ?? 1);
  return assertOwnProject();
}
export const hostCount = (): number =>
  existsSync(HOSTS_FILE)
    ? (JSON.parse(readFileSync(HOSTS_FILE, "utf8")) as { services: Record<string, { extra_hosts: string[] }> }).services["probe-fra"]!.extra_hosts.length
    : 0;

export async function up(hosts: number, log: (s: string) => void): Promise<void> {
  await assertAlone();
  await check(hosts);
  await assertRoom();
  log("starting db, redis and the sampler");
  await compose(["up", "-d", "--no-build", "--pull", "never", "--wait", "db", "redis", "cgstat"], 10 * 60_000);
  // Now the shared cgroup exists. The rest starts inside its memory limit; the CPU limit comes with each run.
  await compose(["run", "--rm", "--no-deps", "-e", `MEMORY=${MEMORY_BYTES}`, "-e", "CPU=max 100000", "limits"]);
  await compose(["run", "--rm", "--no-deps", "migrate"]);
  await compose(["run", "--rm", "--no-deps", "db-roles"]);
  await query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  log("starting the services");
  await compose(["up", "-d", "--no-build", "--pull", "never", "--wait", ...SERVICES], 10 * 60_000);
  await healthy();
  await setLimits(CPU_MODES.floor);
  log(`the CPU limit of ${CPU_MODES.floor} holds: ${await burnTest(CPU_MODES.floor)} CPUs used by four busy loops`);
  await setLimits(null);
  log(`up: ${LIMITED.length} services share ${MEMORY_BYTES / 1024 / 1024} MB`);
}

export async function healthy(): Promise<void> {
  for (const [s, c] of await findContainers()) {
    if ((SERVICES as readonly string[]).includes(s) && !c.State.Running) throw new Error(`${s} is ${c.State.Status}`);
  }
  const ok = (url: string) => fetch(url, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok);
  await until("the API", 120_000, () => ok(`${API}/healthz`));
  await until("the fleet", 10_000, () => ok(`${FLEET}/healthz`));
  await until("the alert receiver", 10_000, () => ok(`${HOOKS}/healthz`));
  await until("a scheduler and an evaluator holding their locks", 60_000, async () => {
    const h = await lockHolders(pool);
    return h.scheduler !== null && h.evaluator !== null;
  });
}

export async function stop(): Promise<void> {
  await check();
  await compose(["stop"]);
}
/** Removes the project's containers, networks and volumes, and nothing without its label. */
export async function down(log: (s: string) => void): Promise<void> {
  await check();
  const label = `label=com.docker.compose.project=${PROJECT}`;
  for (const [kind, list] of [["containers", ["ps", "-a"]], ["networks", ["network", "ls"]], ["volumes", ["volume", "ls"]]] as const) {
    const names = (await docker([...list, "--filter", label, "--format", kind === "containers" ? "{{.Names}}" : "{{.Name}}"])).stdout.split("\n").filter(Boolean);
    const foreign = names.filter((n) => !n.startsWith(`${PROJECT}-`) && !n.startsWith(`${PROJECT}_`));
    if (foreign.length) throw new Error(`refusing to remove ${foreign.join(", ")}`);
    log(`${kind}: ${names.join(", ") || "none"}`);
  }
  await compose(["down", "--volumes"]);
}

export async function buildInfo(): Promise<Record<string, unknown>> {
  const images = Object.fromEntries([...(await findContainers())].map(([s, c]) => [s, c.Image]));
  return { ...(await sourceState()), images };
}

// ---- Postgres and Redis ----

export const pool = new pg.Pool({
  connectionString: `postgres://postgres:${DB_PASSWORD}@127.0.0.1:5934/keepalive?sslmode=disable`,
  max: 2, connectionTimeoutMillis: 10_000, application_name: "load",
});
pool.on("error", () => {});
export const query = async <T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T[]> => (await pool.query<T>(sql, params)).rows;

type RedisClient = {
  call(command: string, ...args: (string | number)[]): Promise<any>;
  /** Command names in lower case: ioredis takes them as method names. */
  pipeline(commands: (string | number)[][]): { exec(): Promise<[Error | null, any][] | null> };
  on(event: "error", fn: () => void): void; disconnect(): void;
};
let client: RedisClient | null = null;
/** The API's own Redis client, so that no package is added. */
export function redis(): RedisClient {
  if (!client) {
    const { Redis } = createRequire(join(ROOT, "apps/api/package.json"))("ioredis") as { Redis: new (o: object) => RedisClient };
    client = new Redis({ host: "127.0.0.1", port: 6940, password: REDIS_PASSWORD, maxRetriesPerRequest: 1, commandTimeout: 5_000 });
    client.on("error", () => {});
  }
  return client;
}
export async function close(): Promise<void> {
  client?.disconnect();
  await pool.end();
}
const info = (text: string, key: string) => Number(new RegExp(`^${key}:(\\d+)`, "m").exec(text)?.[1] ?? NaN);
export const redisMemory = async () => {
  const text = String(await redis().call("INFO", "memory"));
  return { used: info(text, "used_memory"), max: info(text, "maxmemory"), rss: info(text, "used_memory_rss") };
};
export const publishMonitors = async (monitorIds: string[]): Promise<void> => {
  // A few at a time, as if users changed them: the scheduler reads each one from Postgres.
  for (let i = 0; i < monitorIds.length; i += 20) {
    await redis().pipeline(monitorIds.slice(i, i + 20).map((id) => ["publish", "ka:events:monitor", JSON.stringify({ monitorId: id, op: "OP_UPDATED" })])).exec();
    await sleepMs(100);
  }
};
/** 20 visitors on few accounts would hit the limits made for one person: each phase starts with fresh ones. */
export const resetRateLimits = () =>
  redis().call("EVAL", "for _,k in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', k) end", 0, "ka:rl:*");

const idMs = (id: unknown) => Number(String(id).split("-")[0]);
/** The results stream as the evaluator measures it (streamstats.go), and Redis' memory. */
export async function readStream(): Promise<StreamSample> {
  const at = Date.now();
  try {
    const replies = (await redis().pipeline([
      ["xinfo", "GROUPS", "ka:results"], ["xrevrange", "ka:results", "+", "-", "COUNT", 1], ["xpending", "ka:results", "evaluators"],
      ["xlen", "ka:results"], ["info", "memory"],
    ]).exec())!;
    for (const [err] of replies) if (err) throw err;
    const [groups, newest, pending, entries, memory] = replies.map(([, v]) => v);
    const group = (groups as unknown[][]).find((g) => g[g.indexOf("name") + 1] === "evaluators")!;
    const behind = Number(pending[0]) > 0 ? idMs(pending[1]) : idMs(group[group.indexOf("last-delivered-id") + 1]);
    return {
      at, lagS: newest.length ? Math.max(0, idMs(newest[0][0]) - behind) / 1000 : 0, pending: Number(pending[0]),
      entries: Number(entries), usedBytes: info(String(memory), "used_memory"),
    };
  } catch {
    return { at, lagS: null, pending: null, entries: null, usedBytes: null };
  }
}

// ---- Fleet and alert receiver ----

async function http(url: string, method = "GET"): Promise<Response> {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status}`);
  return res;
}
export const fleet = {
  mode: (hosts: string[] | "*", mode: string) => http(`${FLEET}/mode?${new URLSearchParams({ hosts: hosts === "*" ? "*" : hosts.join(","), mode })}`, "POST"),
  /** Its log isn't used here and would only grow. */
  forget: () => http(`${FLEET}/log`, "DELETE"),
};
export type Arrival = { key: string; event: string; at: number; status: number };
export const sink = {
  clear: () => http(`${HOOKS}/_requests`, "DELETE"),
  async all(): Promise<Arrival[]> {
    const list = (await (await http(`${HOOKS}/_requests`)).json()) as { headers: Record<string, string[]>; at: string; status: number }[];
    return list.map((r) => ({
      key: r.headers["X-Keepalive-Idempotency-Key"]?.[0] ?? "", event: r.headers["X-Keepalive-Event"]?.[0] ?? "", at: Date.parse(r.at), status: r.status,
    }));
  },
};
