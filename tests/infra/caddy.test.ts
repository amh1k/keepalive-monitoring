import { describe, expect, it } from "vitest";
import { CADDY_IMAGE, ROOT, exec } from "./helpers";

describe("Caddyfile", () => {
  it("caddy proxies the API host", async () => {
    const { stdout } = await exec("docker", [
      "run", "--rm", "-e", "KA_DOMAIN=example.org",
      "-v", `${ROOT}/infra/compose/Caddyfile:/etc/caddy/Caddyfile:ro`,
      CADDY_IMAGE, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile",
    ]);
    const cfg = JSON.parse(stdout);
    const server = Object.values(cfg.apps.http.servers)[0] as any;
    const text = JSON.stringify(cfg);

    expect(server.routes[0].match[0].host).toEqual(["api-v2.example.org"]);
    expect(text).toContain('"dial":"127.0.0.1:3000"');
    expect(text).toContain('"X-Forwarded-For":["{http.vars.client_ip}"]');
    expect(server.client_ip_headers).toEqual(["CF-Connecting-IP"]);
    expect(server.trusted_proxies.ranges).toEqual(["0.0.0.0/0", "::/0"]);
    expect(cfg.apps.tls.certificates.load_files).toEqual([
      expect.objectContaining({ certificate: "/certs/origin.pem", key: "/certs/origin.key" }),
    ]);
  });

  it("caddy proxies the target host", async () => {
    const { stdout } = await exec("docker", [
      "run", "--rm", "-e", "KA_DOMAIN=example.org",
      "-v", `${ROOT}/infra/compose/Caddyfile:/etc/caddy/Caddyfile:ro`,
      CADDY_IMAGE, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile",
    ]);
    const cfg = JSON.parse(stdout);
    const server = Object.values(cfg.apps.http.servers)[0] as any;
    const route = server.routes.find((r: any) => r.match?.[0]?.host?.includes("target.example.org"));
    expect(route).toBeDefined();
    expect(route.match[0].host).toEqual(["target.example.org"]);
    expect(JSON.stringify(route)).toContain('"dial":"127.0.0.1:3100"');
    expect(JSON.stringify(cfg)).not.toContain("expired.target");
    expect(cfg.apps.tls.certificates.load_files).toEqual([
      expect.objectContaining({ certificate: "/certs/origin.pem", key: "/certs/origin.key" }),
    ]);
  });
});
