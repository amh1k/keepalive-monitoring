import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COLLECTOR_IMAGE, ROOT, exec, readYaml } from "./helpers";

type Cfg = {
  receivers: Record<string, any>;
  exporters: Record<string, any>;
  service: { pipelines: Record<string, { receivers: string[]; exporters: string[] }> };
};

describe("OTel Collector", () => {
  it("the collector config is valid", async () => {
    // hostmetrics checks that root_path exists; in production it is the host's / at /hostfs.
    const hostfs = mkdtempSync(join(tmpdir(), "ka-hostfs-"));
    await exec("docker", [
      "run", "--rm",
      "-e", "GRAFANA_OTLP_ENDPOINT=https://otlp.example.invalid/otlp",
      "-e", "GRAFANA_OTLP_INSTANCE_ID=123456",
      "-e", "GRAFANA_OTLP_TOKEN=dummy",
      "-v", `${ROOT}/infra/observability/otelcol.yaml:/etc/otelcol/config.yaml:ro`,
      "-v", `${hostfs}:/hostfs:ro`,
      COLLECTOR_IMAGE, "validate", "--config", "/etc/otelcol/config.yaml",
    ]); // rejects on a non-zero exit

    const cfg = readYaml<Cfg>("infra/observability/otelcol.yaml");
    expect(cfg.service.pipelines.metrics.receivers).toEqual(["otlp", "hostmetrics"]);
    expect(cfg.service.pipelines.logs.receivers).toEqual(["filelog"]);
    expect(cfg.receivers.otlp.protocols.http.endpoint).toBe("0.0.0.0:4318");
    expect(cfg.receivers.hostmetrics.root_path).toBe("/hostfs");
    expect(Object.keys(cfg.receivers.hostmetrics.scrapers).sort()).toEqual(["cpu", "filesystem", "load", "memory"]);
    expect(cfg.receivers.hostmetrics.scrapers.filesystem.metrics["system.filesystem.utilization"].enabled).toBe(true);
    expect(cfg.receivers.filelog.include).toEqual(["/var/lib/docker/containers/*/*-json.log"]);
    expect(cfg.receivers.filelog.operators.map((o: { type: string }) => o.type)).toEqual([
      "json_parser", "move", "move", "json_parser", "trace_parser",
    ]);
    expect(cfg.exporters["otlphttp/grafana"].endpoint).toBe("${env:GRAFANA_OTLP_ENDPOINT}");
    expect(cfg.exporters["otlphttp/grafana"].auth.authenticator).toBe("basicauth/grafana");
    for (const p of Object.values(cfg.service.pipelines)) {
      expect(p.exporters).toEqual(["otlphttp/grafana"]);
    }
    expect(Object.keys(cfg.exporters).some((e) => e.split("/")[0] === "debug")).toBe(false);
  });
});
