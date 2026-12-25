import { beforeAll, describe, expect, it } from "vitest";
import { COLLECTOR_IMAGE, ROOT, dbUser, exec, readYaml, type ComposeConfig } from "./helpers";

const APPS = ["api", "scheduler-a", "scheduler-b", "evaluator-a", "evaluator-b", "notifier"];
let cfg: ComposeConfig;

beforeAll(async () => {
  const { stdout } = await exec(
    "docker",
    ["compose", "-f", "infra/compose/docker-compose.dev.yml", "-f", "infra/compose/docker-compose.telemetry.yml",
     "--profile", "stack", "config", "--format", "json"],
    { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 },
  );
  cfg = JSON.parse(stdout) as ComposeConfig;
});

describe("dev telemetry compose", () => {
  it("points the apps at the collector and keeps their own env", () => {
    for (const name of APPS) {
      const env = cfg.services[name].environment ?? {};
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT, name).toBe("http://otel-collector:4318");
      expect(env.OTEL_METRIC_EXPORT_INTERVAL, name).toBe("10000");
      expect(env.OTEL_RESOURCE_ATTRIBUTES, name).toBe(`service.instance.id=${name}`);
      expect(dbUser(env.DATABASE_URL ?? ""), name).toMatch(/^ka_\w+_svc$/);
      expect(env.REDIS_URL, name).toBe("redis://redis:6379");
    }
  });

  it("runs the prod collector image and CI's Prometheus with the real alerts", () => {
    expect(cfg.services["otel-collector"].image).toBe(COLLECTOR_IMAGE);
    const prom = cfg.services.prometheus;
    expect(prom.image).toBe("prom/prometheus:v3.17.0");
    expect(prom.command).toContain("--web.enable-otlp-receiver");
    expect((prom.volumes ?? []).some((v) => v.source?.endsWith("infra/observability/alerts.yaml"))).toBe(true);
    const promCfg = readYaml<{ otlp: { translation_strategy: string } }>("infra/observability/prometheus.dev.yml");
    expect(promCfg.otlp.translation_strategy).toBe("UnderscoreEscapingWithoutSuffixes");
  });

  it("pins Grafana", () => {
    expect(cfg.services.grafana.image).toMatch(/^grafana\/grafana:\d+\.\d+\.\d+$/);
  });
});
