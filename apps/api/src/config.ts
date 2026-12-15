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
};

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

  if (problems.length) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  return {
    nodeEnv, port, databaseUrl, redisUrl, jwtSecret, encKeys, webOrigins,
    trustProxy, cookieSecure, ssrfAllow, maxMonitorsTotal,
    targetDenylist: parseDenylist(env.KA_TARGET_DENYLIST),
  };
}
