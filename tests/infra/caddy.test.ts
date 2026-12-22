import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("the status host reaches only status pages", async () => {
    // The real Caddyfile with its own certificates, in front of a stand-in API that says what it was asked.
    const dir = mkdtempSync(join(tmpdir(), "ka-caddy-"));
    const file = join(dir, "Caddyfile");
    const real = readFileSync(`${ROOT}/infra/compose/Caddyfile`, "utf8");
    writeFileSync(
      file,
      `${real.replaceAll("tls /certs/origin.pem /certs/origin.key", "tls internal")}
http://:3000 {
	respond "{method} {host} {uri} {header.X-Forwarded-For}"
}
`,
    );
    const name = `ka-caddy-${randomUUID().slice(0, 8)}`;
    await exec("docker", [
      "run", "-d", "--rm", "--name", name, "-e", "KA_DOMAIN=example.org", "-p", "127.0.0.1::443",
      "-v", `${file}:/etc/caddy/Caddyfile:ro`, CADDY_IMAGE,
    ]);
    try {
      const port = Number((await exec("docker", ["port", name, "443/tcp"])).stdout.trim().split(":").pop());
      const get = (host: string, path: string) =>
        new Promise<string>((resolve, reject) => {
          const req = request(
            {
              host: "127.0.0.1", port, path, servername: host, rejectUnauthorized: false, agent: false,
              headers: { Host: host, "CF-Connecting-IP": "203.0.113.7", "X-Forwarded-For": "198.51.100.1" },
            },
            (res) => {
              let body = "";
              res.on("data", (d) => (body += d)).on("end", () => resolve(body));
            },
          );
          req.setTimeout(5000, () => req.destroy(new Error("no answer")));
          req.on("error", reject).end();
        });
      // Its first certificate takes a moment.
      await expect.poll(() => get("status.example.org", "/shop").catch(() => ""), { timeout: 60_000, interval: 500 })
        .toBe("GET status.example.org /s/shop 203.0.113.7");
      for (const path of ["/", "/shop?x=1", "/api/v2/regions", "/healthz", "/hb/token", "/s/shop", "/_assets/page.css"]) {
        expect(await get("status.example.org", path)).toBe(`GET status.example.org /s${path} 203.0.113.7`);
      }
      // However dots and slashes are written, nothing gets out of /s.
      for (const path of ["//api/v2/regions", "/../api/v2/regions", "/%2e%2e/api/v2/regions", "/..%2fapi/v2/regions"]) {
        expect(await get("status.example.org", path)).toMatch(/^GET status\.example\.org \/s\/|^$/);
      }
      expect(await get("api-v2.example.org", "/api/v2/regions")).toBe("GET api-v2.example.org /api/v2/regions 203.0.113.7");
    } finally {
      await exec("docker", ["rm", "-f", name]).catch(() => {});
    }
  });
});
