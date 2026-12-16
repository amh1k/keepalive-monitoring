// Backup and restore check (M3-PLAN Task 9, D44). Needs Docker and the dev database (npm run infra:up).
// The containers join network KA_TEST_DOCKER_NETWORK, else `${COMPOSE_PROJECT_NAME ?? "keepalive-dev"}_default`.
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT, exec } from "./helpers";

const DB_URL = process.env.KA_TEST_DATABASE_URL;
const REQUIRE_DB = process.env.KA_REQUIRE_DB === "1";
if (!DB_URL && REQUIRE_DB) throw new Error("KA_REQUIRE_DB=1 but KA_TEST_DATABASE_URL is not set");

const IMAGE = "keepalive-backup:test";
const NETWORK = process.env.KA_TEST_DOCKER_NETWORK || `${process.env.COMPOSE_PROJECT_NAME || "keepalive-dev"}_default`;
const TABLES = ["users", "monitors", "rounds", "check_results", "monitor_state"];
const OLD = Array.from({ length: 15 }, (_, i) => `keepalive-20250101T0000${String(i).padStart(2, "0")}Z.dump`);
const BACKUP_NAME = /^keepalive-[0-9]{8}T[0-9]{6}Z\.dump$/;

type Run = { code: number; stdout: string; stderr: string };

async function run(cmd: string, args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await exec(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** A temp backup root with pg/ holding the 15 old dumps. */
function seededRemote(): string {
  const dir = mkdtempSync(join(tmpdir(), "ka-backup-"));
  mkdirSync(join(dir, "pg"));
  for (const name of OLD) writeFileSync(join(dir, "pg", name), "old");
  return dir;
}

function runBackup(remote: string, metricsPort: number, password: string): Promise<Run> {
  return run("docker", [
    "run", "--rm", "--network", NETWORK,
    "--add-host", "host.docker.internal:host-gateway",
    "--user", `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    "-e", "HOME=/tmp",
    "-v", `${remote}:/backups`,
    "-e", "PGHOST=db", "-e", "PGUSER=postgres", "-e", `PGPASSWORD=${password}`, "-e", "PGDATABASE=keepalive",
    "-e", "KA_BACKUP_REMOTE=/backups",
    "-e", `KA_METRICS_URL=http://host.docker.internal:${metricsPort}/v1/metrics`,
    IMAGE,
  ]);
}

describe.skipIf(!DB_URL)("backup", () => {
  const metrics: string[] = [];
  let server: Server;
  let port: number;
  const dirs: string[] = [];
  let remote: string;
  let newDump: string;

  beforeAll(async () => {
    await exec("docker", ["build", "-t", IMAGE, "-f", join(ROOT, "infra/docker/backup.Dockerfile"), ROOT]);
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/v1/metrics") metrics.push(body);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("backs up, prunes to 14 and reports success", async () => {
    remote = seededRemote();
    dirs.push(remote);
    const res = await runBackup(remote, port, "postgres");
    expect(res.code, res.stderr).toBe(0);

    const files = readdirSync(join(remote, "pg")).sort();
    expect(files).toHaveLength(14);
    newDump = files.find((f) => !OLD.includes(f))!;
    expect(newDump).toMatch(BACKUP_NAME);
    expect(files.filter((f) => OLD.includes(f))).toEqual(OLD.slice(2));

    const line = JSON.parse(res.stdout.trim().split("\n").pop()!) as { msg: string; file: string; bytes: number };
    expect(line.file).toBe(newDump);
    expect(line.bytes).toBeGreaterThan(0);

    expect(metrics).toHaveLength(1);
    const body = JSON.parse(metrics[0]);
    const rm = body.resourceMetrics[0];
    expect(rm.resource.attributes).toContainEqual({ key: "service.name", value: { stringValue: "backup" } });
    const metric = rm.scopeMetrics[0].metrics.find(
      (m: { name: string }) => m.name === "backup_last_success_timestamp_seconds",
    );
    const value = Number(metric.gauge.dataPoints[0].asDouble);
    expect(Math.abs(value - Date.now() / 1000)).toBeLessThan(60);
  });

  it("restores what it backed up", async () => {
    expect(newDump).toBeTruthy();
    const res = await run("bash", [join(ROOT, "infra/backup/restore-check.sh"), join(remote, "pg", newDump)]);
    expect(res.code, res.stderr).toBe(0);
    const restored = Object.fromEntries(
      res.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/) as [string, string]),
    );

    const sql = TABLES.map((t) => `SELECT '${t}', count(*) FROM ${t}`).join(" UNION ALL ");
    const live = await run("docker", [
      "run", "--rm", "--network", NETWORK, "-e", "PGPASSWORD=postgres", "--entrypoint", "psql", IMAGE,
      "-h", "db", "-U", "postgres", "-d", "keepalive", "-At", "-F", " ", "-c", sql,
    ]);
    expect(live.code, live.stderr).toBe(0);
    const expected = Object.fromEntries(live.stdout.trim().split("\n").map((l) => l.split(" ") as [string, string]));
    expect(restored).toEqual(expected);
  });

  it("a failed dump changes nothing", async () => {
    const dir = seededRemote();
    dirs.push(dir);
    const before = metrics.length;
    const res = await runBackup(dir, port, "wrong-password");
    expect(res.code).not.toBe(0);
    expect(readdirSync(join(dir, "pg")).sort()).toEqual(OLD);
    expect(metrics).toHaveLength(before);
  });
});
