import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { http, passthrough } from "msw";
import { build, preview } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiOrigin, headersFile, previewHeaders, securityHeaders } from "../../headers";
import { API_URL } from "../../src/api/client";
import { server as msw } from "../server";

const FILE = `/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src https://api.example.org; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
  Strict-Transport-Security: max-age=2592000
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`;

describe("the headers", () => {
  it("allow the API's origin only", () => {
    expect(headersFile(apiOrigin("https://api.example.org/base/"))).toBe(FILE);
    expect(apiOrigin("https://user:secret@api.example.org:8443/x?y=1")).toBe("https://api.example.org:8443");
  });

  it("use the client's default", () => {
    expect(apiOrigin(import.meta.env.VITE_API_URL)).toBe(new URL(API_URL).origin);
    expect(apiOrigin(undefined)).toBe("http://localhost:3000");
  });

  it.each(["", "api.example.org", "localhost:3000", "ftp://example.org", "javascript:alert(1)", "/api"])("refuse %j", (url) => {
    expect(() => apiOrigin(url)).toThrow(/^VITE_API_URL is set but is not an http\(s\) URL/);
  });

  it("the preview sends all but HSTS", () => {
    expect(previewHeaders(FILE).map(([k]) => k)).toEqual([
      "Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "X-Frame-Options", "Permissions-Policy",
    ]);
  });
});

describe("the build", () => {
  let root: string;
  beforeEach(() => {
    // What the machine has set would win over the .env file.
    vi.stubEnv("VITE_API_URL", undefined);
    root = mkdtempSync(join(tmpdir(), "ka-headers-"));
    mkdirSync(join(root, "public"));
    writeFileSync(join(root, "index.html"), "<!doctype html><title>x</title>");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const config = () => ({ root, configFile: false as const, logLevel: "silent" as const, plugins: [securityHeaders()] });

  it("takes the address from a .env file, and the preview sends the same headers", async () => {
    writeFileSync(join(root, ".env.production"), "VITE_API_URL=https://api.example.org/base\n");
    await build(config());
    expect(readFileSync(join(root, "dist/_headers"), "utf8")).toBe(FILE);

    const server = await preview({ ...config(), preview: { port: 0, host: "127.0.0.1" } });
    try {
      msw.use(http.all("http://127.0.0.1:*/*", () => passthrough()));
      const { port } = server.httpServer.address() as { port: number };
      for (const path of ["/", "/some/page"]) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        for (const [name, value] of previewHeaders(FILE)) expect(res.headers.get(name), name).toBe(value);
        expect(res.headers.get("strict-transport-security")).toBeNull();
      }
    } finally {
      await server.close();
    }
  });

  it("stops on an address that is no URL, without printing it", async () => {
    vi.stubEnv("VITE_API_URL", "not-a-url");
    const err = await build(config()).then(() => undefined, (e: unknown) => String(e));
    expect(err).toContain("VITE_API_URL is set but is not an http(s) URL");
    expect(err).not.toContain("not-a-url");
    expect(existsSync(join(root, "dist"))).toBe(false);
  });
});
