import type { BlockList } from "node:net";
import { parseDenylist } from "./lib/denylist.js";
import { type KeyRing, parseKeyRing } from "./lib/secrets.js";
import { parseAllowList } from "./lib/ssrf.js";

export type Config = {
  nodeEnv: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  encKeys: KeyRing;
  webOrigins: string[];
  trustProxy: number | false;
  cookieSecure: boolean;
  ssrfAllow: BlockList | undefined;
  maxMonitorsTotal: number;
  /** Host suffixes monitors may not target (KA_TARGET_DENYLIST, D34). */
  targetDenylist: string[];
  /** KA_LINK_SECRET: signs ack and email-verification links (D54). At least 32 characters. */
  linkSecret: string;
  /** KA_WEB_URL: the web app's origin, for links in alerts and emails. No trailing slash. */
  webUrl: string;
  /** Guest demo sessions (D55). No targetUrl means no demo sessions. */
  demo: { targetUrl: string | null; expiredUrl: string | null; publicUrl: string; maxSessions: number; sessionsPerIp: number };
  /** KA_API_URL: the API's public origin, for the sign-in apps' callback URLs and the MCP server. No trailing slash. */
  apiUrl: string | null;
  /** Sign in with GitHub and Google (D69): a provider is on only when both of its values are set. */
  oauth: { github: OAuthClient | null; google: OAuthClient | null };
  /** KA_FAST_LANE_MONTHLY_CAP: fast-lane invocations per UTC month (D60); the API only reports it. */
  fastLaneMonthlyCap: number;
  /** KA_STATUS_URL: where public status pages are served. No trailing slash. */
  statusUrl: string | null;
  /** KA_PORT_CHECKS=on: TCP and TLS monitors may be created (D105). */
  portChecks: boolean;
  /** KA_MCP=on: /mcp answers AI assistants, tokens that read may be created, and apps may ask to connect. */
  mcp: boolean;
  /** KA_MCP_WRITE=on: the Allow page offers write access and a choice of monitors, and the tools that change things work. */
  mcpWrite: boolean;
  /** KA_MCP_REGISTRATION=on: apps without a document of their own may register (RFC 7591). */
  mcpRegistration: boolean;
};

export type OAuthClient = { clientId: string; clientSecret: string };

function httpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Reads the API's configuration. Throws one Error naming every missing or invalid variable. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const get = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is required`);
    return v ?? "";
  };
  const int = (name: string, def: number, min: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${name} must be an integer ≥ ${min}`);
      return def;
    }
    return n;
  };

  const nodeEnv = env.NODE_ENV?.trim() || "development";
  const port = int("PORT", 3000, 1);
  const databaseUrl = get("DATABASE_URL");
  const redisUrl = get("REDIS_URL");
  const jwtSecret = get("KA_JWT_SECRET");
  if (jwtSecret && jwtSecret.length < 32) problems.push("KA_JWT_SECRET must be at least 32 characters");

  let encKeys = { current: 0, keys: new Map() } as KeyRing;
  const encSpec = get("KA_ENC_KEYS");
  if (encSpec) {
    try {
      encKeys = parseKeyRing(encSpec);
    } catch (e) {
      problems.push(`KA_ENC_KEYS is invalid: ${(e as Error).message}`);
    }
  }

  const webOrigins = get("KA_WEB_ORIGIN")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  let trustProxy: number | false = false;
  const tp = env.KA_TRUST_PROXY?.trim();
  if (tp && tp !== "false" && tp !== "0") {
    const n = Number(tp);
    if (!Number.isInteger(n) || n < 1) problems.push("KA_TRUST_PROXY must be a number of hops");
    else trustProxy = n;
  }

  const cs = env.KA_COOKIE_SECURE?.trim();
  if (cs && cs !== "true" && cs !== "false") problems.push("KA_COOKIE_SECURE must be true or false");
  const cookieSecure = cs !== "false";

  let ssrfAllow: BlockList | undefined;
  const allow = env.KA_SSRF_ALLOW_CIDRS?.trim();
  if (allow) {
    if (nodeEnv === "production") {
      problems.push("KA_SSRF_ALLOW_CIDRS is test-only and refused when NODE_ENV=production");
    } else {
      try {
        ssrfAllow = parseAllowList(allow.split(","));
      } catch (e) {
        problems.push(`KA_SSRF_ALLOW_CIDRS is invalid: ${(e as Error).message}`);
      }
    }
  }

  const maxMonitorsTotal = int("KA_MAX_MONITORS_TOTAL", 1000, 1);

  const linkSecret = get("KA_LINK_SECRET");
  if (linkSecret && linkSecret.length < 32) problems.push("KA_LINK_SECRET must be at least 32 characters");
  const webUrl = get("KA_WEB_URL").replace(/\/+$/, "");
  if (webUrl && !httpUrl(webUrl)) problems.push("KA_WEB_URL must be an http(s) URL");

  const optionalUrl = (name: string, def: string | null): string | null => {
    const v = env[name]?.trim().replace(/\/+$/, "");
    if (!v) return def;
    if (!httpUrl(v)) problems.push(`${name} must be an http(s) URL`);
    return v;
  };
  const demo = {
    targetUrl: optionalUrl("KA_DEMO_TARGET_URL", null),
    expiredUrl: optionalUrl("KA_DEMO_EXPIRED_URL", null),
    publicUrl: env.KA_DEMO_PUBLIC_URL?.trim() || "https://www.cloudflare.com/",
    maxSessions: int("KA_MAX_DEMO_SESSIONS", 50, 0),
    // Demo sessions one address may start per UTC day.
    sessionsPerIp: int("KA_DEMO_SESSIONS_PER_IP", 3, 0),
  };
  if (!httpUrl(demo.publicUrl)) problems.push("KA_DEMO_PUBLIC_URL must be an http(s) URL");
  const fastLaneMonthlyCap = int("KA_FAST_LANE_MONTHLY_CAP", 100_000, 0);

  const apiUrl = optionalUrl("KA_API_URL", null);
  const statusUrl = optionalUrl("KA_STATUS_URL", null);
  const portChecks = env.KA_PORT_CHECKS?.trim() === "on";
  const mcp = env.KA_MCP?.trim() === "on";
  // Both do nothing without KA_MCP.
  const mcpWrite = mcp && env.KA_MCP_WRITE?.trim() === "on";
  const mcpRegistration = mcp && env.KA_MCP_REGISTRATION?.trim() === "on";
  const client = (prefix: string): OAuthClient | null => {
    const clientId = env[`${prefix}_CLIENT_ID`]?.trim() ?? "";
    const clientSecret = env[`${prefix}_CLIENT_SECRET`]?.trim() ?? "";
    if (!clientId && !clientSecret) return null;
    if (!clientId || !clientSecret) {
      problems.push(`${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET must be set together`);
      return null;
    }
    return { clientId, clientSecret };
  };
  const oauth = { github: client("KA_GITHUB"), google: client("KA_GOOGLE") };
  if ((oauth.github || oauth.google) && !apiUrl) problems.push("KA_API_URL is required when a sign-in provider is set");

  // Apps compare it character by character with the address they asked, so it must be written as a browser writes it.
  if (mcp && !(apiUrl && httpUrl(apiUrl) && new URL(apiUrl).origin === apiUrl)) {
    problems.push("KA_MCP=on needs KA_API_URL, an origin such as https://api.example.org");
  }

  if (problems.length) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  return {
    nodeEnv, port, databaseUrl, redisUrl, jwtSecret, encKeys, webOrigins,
    trustProxy, cookieSecure, ssrfAllow, maxMonitorsTotal,
    targetDenylist: parseDenylist(env.KA_TARGET_DENYLIST),
    linkSecret, webUrl, demo, fastLaneMonthlyCap, apiUrl, oauth, statusUrl, portChecks, mcp, mcpWrite, mcpRegistration,
  };
}
