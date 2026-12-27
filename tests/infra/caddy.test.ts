import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect as connectH2 } from "node:http2";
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
    const route = server.routes.find((r: any) => r.match?.[0]?.host?.includes("api.example.org"));

    expect(route?.match[0].host).toEqual(["api.example.org"]);
    expect(JSON.stringify(route)).toContain('"dial":"127.0.0.1:3000"');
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
      for (const path of ["/", "/shop?x=1", "/api/v2/regions", "/healthz", "/hb/token", "/s/shop", "/_assets/page.css", "/mcp"]) {
        expect(await get("status.example.org", path)).toBe(`GET status.example.org /s${path} 203.0.113.7`);
      }
      // However dots and slashes are written, nothing gets out of /s.
      for (const path of ["//api/v2/regions", "/../api/v2/regions", "/%2e%2e/api/v2/regions", "/..%2fapi/v2/regions"]) {
        expect(await get("status.example.org", path)).toMatch(/^GET status\.example\.org \/s\/|^$/);
      }
      expect(await get("api.example.org", "/api/v2/regions")).toBe("GET api.example.org /api/v2/regions 203.0.113.7");
      expect(await get("api.example.org", "/mcp")).toBe("GET api.example.org /mcp 203.0.113.7");
    } finally {
      await exec("docker", ["rm", "-f", name]).catch(() => {});
    }
  });

  it("asks browsers for https on every host, for that host only", async () => {
    // The real Caddyfile with its own certificates. The API stands in on 3000; nothing answers on 3100.
    const dir = mkdtempSync(join(tmpdir(), "ka-caddy-"));
    const file = join(dir, "Caddyfile");
    const real = readFileSync(`${ROOT}/infra/compose/Caddyfile`, "utf8");
    writeFileSync(
      file,
      `${real.replaceAll("tls /certs/origin.pem /certs/origin.key", "tls internal")}
http://:3000 {
	@down path /down /s/down
	handle @down {
		abort
	}
	respond "ok"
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
        new Promise<[number | undefined, string | undefined]>((resolve, reject) => {
          const req = request(
            { host: "127.0.0.1", port, path, servername: host, rejectUnauthorized: false, agent: false, headers: { Host: host } },
            (res) => {
              res.on("end", () => resolve([res.statusCode, res.headers["strict-transport-security"]])).resume();
            },
          );
          req.setTimeout(5000, () => req.destroy(new Error("no answer")));
          req.on("error", reject).end();
        });
      // Exactly this: with includeSubDomains, target.<domain> would cover expired.target.<domain>.
      const hsts = "max-age=2592000";
      for (const [host, path, status] of [
        ["api.example.org", "/", 200], ["status.example.org", "/", 200],
        // Caddy's own answer when the server behind it doesn't give one.
        ["api.example.org", "/down", 502], ["status.example.org", "/down", 502], ["target.example.org", "/", 502],
      ] as const) {
        // Its first certificates take a moment.
        await expect.poll(() => get(host, path).catch(() => null), { timeout: 60_000, interval: 500, message: host + path })
          .toEqual([status, hsts]);
      }
    } finally {
      await exec("docker", ["rm", "-f", name]).catch(() => {});
    }
  });

  it("has one logger, and it leaves out addresses and headers", async () => {
    const { stdout } = await exec("docker", [
      "run", "--rm", "-e", "KA_DOMAIN=example.org",
      "-v", `${ROOT}/infra/compose/Caddyfile:/etc/caddy/Caddyfile:ro`,
      CADDY_IMAGE, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile",
    ]);
    const cfg = JSON.parse(stdout);
    // An access log would be another logger, with its own encoder.
    expect(Object.keys(cfg.logging.logs)).toEqual(["default"]);
    for (const server of Object.values<any>(cfg.apps.http.servers)) expect(server.logs).toBeUndefined();
    const { writer, encoder } = cfg.logging.logs.default;
    expect(writer.output).toBe("stderr");
    expect(encoder.format).toBe("filter");
    expect(encoder.wrap.format).toBe("json");
  });

  // Debug lines hold more copies of the request, and someone may switch them on to look into a problem.
  it.each([["as deployed", false], ["with debug on", true]])("no token reaches the log while the API is down, %s", async (_, debug) => {
    const token = "tokenMustNotBeLogged01";
    const dir = mkdtempSync(join(tmpdir(), "ka-caddy-"));
    const file = join(dir, "Caddyfile");
    const real = readFileSync(`${ROOT}/infra/compose/Caddyfile`, "utf8")
      .replaceAll("tls /certs/origin.pem /certs/origin.key", "tls internal");
    writeFileSync(file, debug ? real.replace(/^\{$/m, "{\n\tdebug") : real);
    const name = `ka-caddy-${randomUUID().slice(0, 8)}`;
    await exec("docker", [
      "run", "-d", "--name", name, "-e", "KA_DOMAIN=example.org", "-p", "127.0.0.1::443",
      "-v", `${file}:/etc/caddy/Caddyfile:ro`, CADDY_IMAGE,
    ]);
    try {
      const port = Number((await exec("docker", ["port", name, "443/tcp"])).stdout.trim().split(":").pop());
      const status = (host: string, path: string, headers: Record<string, string> = {}, cutOff = false) =>
        new Promise<number>((resolve, reject) => {
          const req = request(
            {
              host: "127.0.0.1", port, path, servername: host, rejectUnauthorized: false, agent: false,
              method: cutOff ? "POST" : "GET",
              headers: { Host: host, ...headers, ...(cutOff ? { "Content-Length": "1000" } : {}) },
            },
            (res) => {
              res.on("error", () => {}).on("close", () => resolve(res.statusCode!)).resume();
            },
          );
          req.setTimeout(5000, () => req.destroy(new Error("no answer")));
          req.on("error", (e) => (cutOff ? resolve(0) : reject(e)));
          if (cutOff) {
            req.write("abc");
            setTimeout(() => req.destroy(), 300);
          } else req.end();
        });
      const statusH2 = (host: string, path: string, headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const session = connectH2(`https://127.0.0.1:${port}`, { servername: host, rejectUnauthorized: false });
          session.on("error", reject);
          const req = session.request({ ":path": path, ":authority": host, ...headers });
          req.on("response", (h) => resolve(h[":status"]!)).on("error", reject);
          req.on("close", () => session.close()).resume().end();
        });
      // Its first certificate takes a moment.
      await expect.poll(() => status("api.example.org", "/").catch(() => 0), { timeout: 60_000, interval: 500 }).toBe(502);

      const headers = {
        Referer: `https://api.example.org/hb/${token}`, "X-Original-URL": `/hb/${token}`,
        Cookie: `session=${token}`, Authorization: `Bearer ${token}`,
      };
      const paths = [
        `/hb/${token}`, `/HB/${token}/fail`, `/api/v2/ack/${token}`, `/Api/V2/Ack/${token}`, `//hb/${token}`,
        `/%68b/${token}`, `/hb%2f${token}`, `/api/v2/%61ck/${token}`, `/x/../hb/${token}`, `/x?from=/hb/${token}`,
      ];
      let sent = 0;
      for (const host of ["api.example.org", "status.example.org"]) {
        for (const path of paths) {
          expect(await status(host, path, headers)).toBe(502);
          sent++;
        }
        expect(await statusH2(host, `/hb/${token}`, { referer: headers.Referer })).toBe(502);
        sent++;
        await status(host, `/hb/${token}`, headers, true);
      }
      // An API that stops in the middle of its answer: Caddy warns, with the request again. It reads the request
      // first and serves every connection: an answer sent before the request makes Caddy drop the connection.
      await exec("docker", [
        "exec", "-d", name, "nc", "-lk", "-p", "3000", "-e", "sh", "-c",
        // The blank line that ends the request is a lone \r here.
        `while read -r line && [ \${#line} -gt 1 ]; do :; done
        printf 'HTTP/1.1 200 OK\\r\\nLocation: /hb/${token}\\r\\nContent-Length: 1000\\r\\n\\r\\nabc'`,
      ]);
      const logs = async () => {
        const { stdout, stderr } = await exec("docker", ["logs", name], { maxBuffer: 16 * 1024 * 1024 });
        return stdout + stderr;
      };
      await expect.poll(async () => {
        await status("api.example.org", `/hb/${token}`, headers).catch(() => 0);
        return await logs();
      }, { timeout: 20_000, interval: 300 }).toContain("aborting with incomplete response");

      const text = await logs();
      const lines = text.trim().split("\n").map((l) => JSON.parse(l));
      const errors = lines.filter((l) => l.logger === "http.log.error" && l.status === 502);
      expect(errors.length).toBeGreaterThanOrEqual(sent);
      for (const host of ["api.example.org", "status.example.org"]) {
        expect(errors).toContainEqual(expect.objectContaining({
          level: "error", msg: expect.stringContaining("connection refused"), duration: expect.any(Number),
          request: expect.objectContaining({ method: "GET", host }),
        }));
      }
      expect(lines.some((l) => l.level === "debug")).toBe(debug);
      expect(text.split("\n").filter((l) => l.includes(token))).toEqual([]);
    } finally {
      await exec("docker", ["rm", "-f", name]).catch(() => {});
    }
  });
});
