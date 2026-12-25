import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";

/** The same default as src/api/client.ts. */
const DEFAULT_API_URL = "http://localhost:3000";

/** The origin of VITE_API_URL. The error leaves the value out: build logs are public. */
export function apiOrigin(url: string | undefined): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url ?? DEFAULT_API_URL);
  } catch {
    // reported below
  }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("VITE_API_URL is set but is not an http(s) URL, for example https://api.example.org");
  }
  return parsed.origin;
}

export function contentSecurityPolicy(origin: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    // React's style prop sets styles through the DOM, which the policy allows.
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    // REST and the live stream.
    `connect-src ${origin}`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const HSTS = "Strict-Transport-Security";

/** Cloudflare Pages reads this file from the build output and sends the headers with every file. */
export function headersFile(origin: string): string {
  const headers = {
    "Content-Security-Policy": contentSecurityPolicy(origin),
    // 30 days, for this host only.
    [HSTS]: "max-age=2592000",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  return `/*\n${Object.entries(headers).map(([k, v]) => `  ${k}: ${v}\n`).join("")}`;
}

/** The headers `vite preview` sends: those of the file, without HSTS, because it serves plain http. */
export function previewHeaders(file: string): [string, string][] {
  return [...file.matchAll(/^ +([^:\s]+): (.+)$/gm)]
    .map((m): [string, string] => [m[1]!, m[2]!])
    .filter(([name]) => name !== HSTS);
}

/** Writes `_headers` into the build, and lets `vite preview` send the same. The dev server sends none of them. */
export function securityHeaders(): Plugin {
  let file = "";
  return {
    name: "keepalive:headers",
    configResolved(config) {
      if (config.command === "build") file = headersFile(apiOrigin(config.env.VITE_API_URL));
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: file });
    },
    configurePreviewServer(server) {
      const { root, build } = server.config;
      const path = join(resolve(root, build.outDir), "_headers");
      server.middlewares.use((_req, res, next) => {
        // Read every time: a new build may be for another API.
        for (const [name, value] of previewHeaders(readFileSync(path, "utf8"))) res.setHeader(name, value);
        next();
      });
    },
  };
}
