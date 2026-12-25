// Notification channel rules shared by the API (save time) and the notifier (send time): D53, D67.
import { z } from "zod";

export const CHANNEL_TYPES = ["DISCORD", "SLACK", "EMAIL", "WEBHOOK"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

const MAX_URL = 2048;
const url = z.string().trim().min(1).max(MAX_URL).url();

export const channelConfigSchemas = {
  DISCORD: z.strictObject({ url }),
  SLACK: z.strictObject({ url }),
  EMAIL: z.strictObject({ to: z.string().trim().max(254).email() }),
  WEBHOOK: z.strictObject({ url }),
} satisfies Record<ChannelType, z.ZodType>;

export type ChannelConfig = { url?: string; to?: string };

function parse(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** True when the URL can't hide another host or extra parts: https, default port, no credentials, query or fragment. */
function plainHttps(u: URL): boolean {
  return u.protocol === "https:" && !u.port && !u.username && !u.password && !u.search && !u.hash;
}

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com"]);
const DISCORD_PATH = /^\/api\/webhooks\/\d{1,25}\/[\w-]{1,200}$/;
const SLACK_PATH = /^\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+$/;

/** https://discord.com|discordapp.com/api/webhooks/<digits>/<token>, nothing else. */
export function isOfficialDiscordUrl(raw: string): boolean {
  const u = parse(raw);
  return !!u && plainHttps(u) && DISCORD_HOSTS.has(u.hostname) && DISCORD_PATH.test(u.pathname);
}

/** https://hooks.slack.com/services/T…/B…/<token>, nothing else. */
export function isOfficialSlackUrl(raw: string): boolean {
  const u = parse(raw);
  return !!u && plainHttps(u) && u.hostname === "hooks.slack.com" && SLACK_PATH.test(u.pathname);
}

const DOTS = "••••";

/** What lists show instead of the config (D67): enough to recognise the target, never the secret part. */
export function maskTarget(type: ChannelType, config: ChannelConfig): string {
  if (type === "EMAIL") {
    const to = config.to ?? "";
    const at = to.lastIndexOf("@");
    if (at < 1) return "•••";
    return `${to[0]}•••${to.slice(at)}`;
  }
  const u = parse(config.url ?? "");
  if (!u) return DOTS;
  if (type === "DISCORD") {
    const id = /^\/api\/webhooks\/(\d+)\//.exec(u.pathname)?.[1] ?? "";
    return `${u.hostname}/api/webhooks/${id.slice(0, 4)}…/${DOTS}`;
  }
  if (type === "SLACK") {
    const team = /^\/services\/(T)/.exec(u.pathname)?.[1] ?? "";
    return `${u.hostname}/services/${team}…/${DOTS}`;
  }
  return `${u.protocol}//${u.host}/…`;
}
