// The notifier's configuration (D48). Same conventions as the API's loadConfig: one Error lists every problem.
import os from "node:os";
import type { BlockList } from "node:net";
import { type KeyRing, parseKeyRing } from "../lib/secrets.js";
import { parseAllowList } from "../lib/ssrf.js";

export type NotifierConfig = {
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  encKeys: KeyRing;
  linkSecret: string;
  webUrl: string;
  notifierId: string;
  resendApiKey: string | null;
  resendApiUrl: string;
  emailFrom: string;
  emailDailyCap: number;
  demoWebhookUrl: string | null;
  ssrfAllow: BlockList | undefined;
  /** Host of KA_DEMO_TARGET_URL, shown in demo-feed messages (D62). Null when unset. */
  demoTargetHost: string | null;
};

function httpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export function loadNotifierConfig(env: NodeJS.ProcessEnv): NotifierConfig {
  const problems: string[] = [];
  const get = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is required`);
    return v ?? "";
  };
  const optional = (name: string): string | null => env[name]?.trim() || null;

  const nodeEnv = env.NODE_ENV?.trim() || "development";
  const databaseUrl = get("DATABASE_URL");
  const redisUrl = get("REDIS_URL");

  let encKeys = { current: 0, keys: new Map() } as KeyRing;
  const encSpec = get("KA_ENC_KEYS");
  if (encSpec) {
    try {
      encKeys = parseKeyRing(encSpec);
    } catch (e) {
      problems.push(`KA_ENC_KEYS is invalid: ${(e as Error).message}`);
    }
  }

  const linkSecret = get("KA_LINK_SECRET");
  if (linkSecret && linkSecret.length < 32) problems.push("KA_LINK_SECRET must be at least 32 characters");
  const webUrl = get("KA_WEB_URL").replace(/\/+$/, "");
  if (webUrl && !httpUrl(webUrl)) problems.push("KA_WEB_URL must be an http(s) URL");

  const resendApiUrl = (optional("KA_RESEND_API_URL") ?? "https://api.resend.com").replace(/\/+$/, "");
  if (!httpUrl(resendApiUrl)) problems.push("KA_RESEND_API_URL must be an http(s) URL");

  let emailDailyCap = 90;
  const cap = optional("KA_EMAIL_DAILY_CAP");
  if (cap) {
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 0) problems.push("KA_EMAIL_DAILY_CAP must be an integer ≥ 0");
    else emailDailyCap = n;
  }

  const demoWebhookUrl = optional("KA_DEMO_DISCORD_WEBHOOK_URL");
  if (demoWebhookUrl && !httpUrl(demoWebhookUrl)) problems.push("KA_DEMO_DISCORD_WEBHOOK_URL must be an http(s) URL");

  let demoTargetHost: string | null = null;
  const demoTarget = optional("KA_DEMO_TARGET_URL");
  if (demoTarget) {
    const u = httpUrl(demoTarget);
    if (!u) problems.push("KA_DEMO_TARGET_URL must be an http(s) URL");
    else demoTargetHost = u.hostname;
  }

  let ssrfAllow: BlockList | undefined;
  const allow = optional("KA_SSRF_ALLOW_CIDRS");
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

  if (problems.length) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  return {
    nodeEnv, databaseUrl, redisUrl, encKeys, linkSecret, webUrl,
    notifierId: optional("KA_NOTIFIER_ID") ?? os.hostname(),
    resendApiKey: optional("KA_RESEND_API_KEY"),
    resendApiUrl,
    emailFrom: optional("KA_EMAIL_FROM") ?? "Keepalive <alerts@localhost>",
    emailDailyCap, demoWebhookUrl, ssrfAllow, demoTargetHost,
  };
}
