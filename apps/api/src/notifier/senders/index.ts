import type { LookupFunction } from "node:net";
import type { Redis } from "../../lib/redis.js";
import { createSafeLookup } from "../../lib/ssrf.js";
import type { NotifierConfig } from "../config.js";
import { TokenBucket } from "../limiter.js";
import type { SenderRegistry } from "../types.js";
import type { SendContext } from "./common.js";
import { discordSender } from "./discord.js";
import { type Counter, emailSender } from "./email.js";
import { slackSender } from "./slack.js";
import { webhookSender } from "./webhook.js";

export { renderDiscord, renderDiscordNotice } from "./discord.js";
export { renderSlack, renderSlackNotice } from "./slack.js";
export { renderEmail, renderEmailNotice } from "./email.js";
export { signWebhook } from "./webhook.js";

export const DEMO_PER_MINUTE = 25;

export function createSenders(
  cfg: NotifierConfig,
  redis: Redis | Counter,
  opts: { now?: () => number; lookup?: LookupFunction } = {},
): SenderRegistry {
  const clock = opts.now ?? Date.now;
  const ctx: SendContext = {
    webUrl: cfg.webUrl,
    linkSecret: cfg.linkSecret,
    lookup: opts.lookup ?? createSafeLookup(cfg.ssrfAllow),
    allow: cfg.ssrfAllow,
    now: () => new Date(clock()),
  };
  const bucket = new TokenBucket(DEMO_PER_MINUTE, 60_000, clock);
  return {
    DISCORD: discordSender(ctx, { url: cfg.demoWebhookUrl, host: cfg.demoTargetHost, bucket }),
    SLACK: slackSender(ctx),
    EMAIL: emailSender(ctx, cfg, redis as Counter),
    WEBHOOK: webhookSender(ctx),
  };
}
