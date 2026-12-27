import { beforeAll, describe, expect, it } from "vitest";
import { composeConfig, dbUser, type ComposeConfig } from "./helpers";

const ONE_SHOT = ["migrate", "db-roles", "backup"];
let cfg: ComposeConfig;

beforeAll(async () => {
  cfg = await composeConfig();
});

describe("production compose", () => {
  it("redis keeps its data and never evicts", () => {
    const redis = cfg.services.redis;
    const cmd = (redis.command ?? []).join(" ");
    for (const flag of ["--appendonly yes", "--appendfsync everysec", "--maxmemory 768mb", "--maxmemory-policy noeviction"]) {
      expect(cmd).toContain(flag);
    }
    expect(redis.command).toContain("--requirepass");
    const data = (redis.volumes ?? []).find((v) => v.target === "/data");
    expect(data?.type).toBe("volume");
    expect(redis.ports ?? []).toEqual([]);
  });

  it("the memory settings fit a 12 GB server unless .env says otherwise", async () => {
    const flags = (c: ComposeConfig) => [...(c.services.db.command ?? []), ...(c.services.redis.command ?? [])];
    expect(flags(cfg)).toEqual(expect.arrayContaining([
      "shared_buffers=2GB", "effective_cache_size=6GB", "maintenance_work_mem=256MB", "work_mem=16MB", "768mb",
    ]));
    const small = await composeConfig({
      KA_PG_SHARED_BUFFERS: "256MB", KA_PG_EFFECTIVE_CACHE_SIZE: "768MB", KA_PG_MAINTENANCE_WORK_MEM: "64MB",
      KA_PG_WORK_MEM: "4MB", KA_REDIS_MAXMEMORY: "128mb",
    });
    expect(flags(small)).toEqual(expect.arrayContaining([
      "shared_buffers=256MB", "effective_cache_size=768MB", "maintenance_work_mem=64MB", "work_mem=4MB", "128mb",
    ]));
  });

  it("only caddy and the expired-TLS port face the internet", () => {
    expect(cfg.services.caddy.network_mode).toBe("host");
    const ports = cfg.services.api.ports ?? [];
    expect(ports).toHaveLength(1);
    expect(ports[0].host_ip).toBe("127.0.0.1");
    expect(ports[0].target).toBe(3000);
    expect(String(ports[0].published)).toBe("3000");
    const chaos = (cfg.services["chaos-target"].ports ?? [])
      .map((p) => `${p.host_ip ?? "0.0.0.0"}:${p.published}->${p.target}`)
      .sort();
    expect(chaos).toEqual(["0.0.0.0:8443->8443", "127.0.0.1:3100->8080"]);
    for (const [name, svc] of Object.entries(cfg.services)) {
      if (name === "api" || name === "caddy" || name === "chaos-target") continue;
      expect(svc.ports ?? [], name).toEqual([]);
    }
  });

  it("images are pinned", () => {
    for (const name of ["api", "scheduler-a", "scheduler-b", "evaluator-a", "evaluator-b", "backup", "notifier", "chaos-target"]) {
      const svc = cfg.services[name];
      expect(svc, name).toBeDefined();
      expect(svc.image, name).toMatch(/:sha-test$/);
    }
    for (const [name, svc] of Object.entries(cfg.services)) {
      const image = svc.image ?? "";
      const tag = image.includes("@") ? "digest" : image.slice(image.lastIndexOf("/") + 1).split(":")[1];
      expect(tag, `${name} (${image}) has an explicit tag`).toBeTruthy();
      expect(tag, name).not.toBe("latest");
    }
  });

  it("each service uses its own login", () => {
    const users: Record<string, string> = {};
    for (const [name, svc] of Object.entries(cfg.services)) {
      const url = svc.environment?.DATABASE_URL;
      if (url) users[name] = dbUser(url);
      if (svc.environment?.PGUSER) users[name] = svc.environment.PGUSER;
    }
    expect(users.api).toBe("ka_api_svc");
    expect(users["scheduler-a"]).toBe("ka_scheduler_svc");
    expect(users["scheduler-b"]).toBe("ka_scheduler_svc");
    expect(users["evaluator-a"]).toBe("ka_evaluator_svc");
    expect(users["evaluator-b"]).toBe("ka_evaluator_svc");
    expect(users.notifier).toBe("ka_notifier_svc");
    for (const [name, user] of Object.entries(users)) {
      if (user === "postgres") expect(ONE_SHOT, name).toContain(name);
    }
  });

  it("the API trusts one proxy and only the web origin", () => {
    const env = cfg.services.api.environment ?? {};
    expect(env.KA_TRUST_PROXY).toBe("1");
    expect(env.KA_WEB_ORIGIN).toBe("https://example.org");
    for (const [name, svc] of Object.entries(cfg.services)) {
      expect(svc.environment ?? {}, name).not.toHaveProperty("KA_SSRF_ALLOW_CIDRS");
      expect(svc.environment ?? {}, name).not.toHaveProperty("KA_PROBE_ALLOW_CIDRS");
    }
  });

  it("the notifier and the API get the M4 settings", () => {
    const api = cfg.services.api.environment ?? {};
    const notifier = cfg.services.notifier.environment ?? {};
    for (const env of [api, notifier]) {
      expect(env.KA_LINK_SECRET).toBeTruthy();
      expect(env.KA_WEB_URL).toBe("https://example.org");
    }
    expect(api.KA_DEMO_TARGET_URL).toBe("https://target.example.org");
    expect(api.KA_DEMO_EXPIRED_URL).toBe("https://expired.target.example.org:8443");
    expect(api.KA_MAX_DEMO_SESSIONS).toBe("50");
    expect(api.KA_FAST_LANE_MONTHLY_CAP).toBe("100000");
    expect(notifier.KA_EMAIL_FROM).toBe("Keepalive <alerts@mail.example.org>");
    expect(notifier.KA_EMAIL_DAILY_CAP).toBe("90");
    expect(notifier).toHaveProperty("KA_RESEND_API_KEY");
    expect(notifier).toHaveProperty("KA_DEMO_DISCORD_WEBHOOK_URL");
    expect(notifier.KA_DEMO_TARGET_URL).toBe("https://target.example.org");
    expect(cfg.services.notifier.command).toEqual(["node", "apps/api/dist/src/notifier/main.js"]);
    expect(cfg.services["chaos-target"].entrypoint).toEqual(["/usr/local/bin/chaos-target"]);
    expect(cfg.services["chaos-target"].environment?.KA_CHAOS_TLS_HOSTS).toBe("expired.target.example.org");
  });

  it("the notifier and the API get the M5 settings", () => {
    const api = cfg.services.api.environment ?? {};
    expect(api.KA_STATUS_URL).toBe("");
    expect(api.KA_PORT_CHECKS).toBe("");
    for (const name of ["KA_MCP", "KA_MCP_WRITE", "KA_MCP_REGISTRATION"]) expect(api[name], name).toBe("");
    expect(cfg.services.notifier.environment?.KA_EMAIL_FROM).toBe("Keepalive <alerts@mail.example.org>");
    for (const name of ["scheduler-a", "scheduler-b"]) {
      expect(cfg.services[name].environment?.KA_INGEST_HEALTH_URL, name).toBe("https://api.example.org/healthz");
    }
    for (const name of ["evaluator-a", "evaluator-b"]) {
      expect(cfg.services[name].environment?.KA_DETECTION, name).toBe("shadow");
    }
  });

  it("schedulers exempt only the demo hosts", () => {
    for (const name of ["scheduler-a", "scheduler-b"]) {
      const env = cfg.services[name].environment ?? {};
      expect(env.KA_POLITENESS_EXEMPT_HOSTS, name).toBe("target.example.org,expired.target.example.org");
      expect(env.KA_FAST_LANE_MONTHLY_CAP, name).toBe("100000");
    }
  });

  it("two replicas of each Go service", () => {
    const apps = ["scheduler-a", "scheduler-b", "evaluator-a", "evaluator-b"].map((name) => {
      const url = cfg.services[name]?.environment?.DATABASE_URL;
      expect(url, name).toBeTruthy();
      return new URL(url!).searchParams.get("application_name");
    });
    expect(new Set(apps).size).toBe(4);
    expect(apps.every(Boolean)).toBe(true);
  });

  it("logs rotate and carry the service label", () => {
    for (const [name, svc] of Object.entries(cfg.services)) {
      expect(svc.logging?.driver, name).toBe("json-file");
      expect(svc.logging?.options, name).toMatchObject({
        "max-size": "10m",
        "max-file": "3",
        labels: "com.docker.compose.service",
      });
    }
  });

  it("backup gets the database, R2 and the collector from .env", () => {
    const backup = cfg.services.backup;
    expect(backup.profiles).toEqual(["tools"]);
    expect(backup.restart ?? "no").toBe("no");
    const env = backup.environment ?? {};
    expect(Object.keys(env).sort()).toEqual(
      [
        "KA_BACKUP_KEEP",
        "KA_METRICS_URL",
        "PGDATABASE",
        "PGHOST",
        "PGPASSWORD",
        "PGUSER",
        "R2_ACCESS_KEY_ID",
        "R2_ACCOUNT_ID",
        "R2_BUCKET",
        "R2_SECRET_ACCESS_KEY",
      ].sort(),
    );
    expect(env).toMatchObject({
      PGHOST: "db",
      PGUSER: "postgres",
      PGDATABASE: "keepalive",
      KA_BACKUP_KEEP: "14",
      KA_METRICS_URL: "http://otel-collector:4318/v1/metrics",
      R2_BUCKET: "keepalive-backups",
    });
  });

  it("long-running services restart", () => {
    for (const name of ["notifier", "chaos-target"]) expect(cfg.services[name], name).toBeDefined();
    for (const [name, svc] of Object.entries(cfg.services)) {
      if (ONE_SHOT.includes(name)) continue;
      expect(svc.restart, name).toBe("unless-stopped");
    }
  });
});
