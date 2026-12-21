// Discord webhooks (spec 4.8, D62). User text is escaped and mentions are off.
import { isOfficialDiscordUrl } from "../../lib/channels.js";
import type { TokenBucket } from "../limiter.js";
import type { AlertPayload, TestPayload } from "../payload.js";
import type { Sender } from "../types.js";
import { invalidPayload, isAlert, type Links, linksFor, parsePayload, post, regionsLine, type SendContext, utc } from "./common.js";

export type DiscordMessage = {
  content?: string;
  embeds: Array<{
    title: string;
    description: string;
    color: number;
    url?: string;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
  }>;
  allowed_mentions: { parse: string[] };
};

const COLOR_DOWN = 0xff5d4d;
const COLOR_RECOVERED = 0xf3ddaf;

/** Escapes Discord markdown and breaks mentions with a zero-width space after "@". */
export function escapeDiscord(s: string): string {
  return s.replace(/[\\*_~`|>[\]()#]/g, "\\$&").replace(/@/g, "@\u200b");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function renderDiscord(
  p: AlertPayload | TestPayload,
  links: Links | null,
  opts: { demo: boolean; demoHost?: string },
): DiscordMessage {
  const allowed_mentions = { parse: [] as string[] };
  if (!isAlert(p)) {
    return { allowed_mentions, embeds: [{ title: "Test from Keepalive", description: "Test from Keepalive: this channel works.", color: COLOR_RECOVERED }] };
  }
  const color = p.event === "DOWN" ? COLOR_DOWN : COLOR_RECOVERED;
  if (opts.demo) {
    // D62: fixed text; the payload's monitor name never reaches the public channel.
    return {
      allowed_mentions,
      embeds: [{
        title: `${p.event} · Demo target`,
        description: escapeDiscord(p.summary),
        color,
        fields: [
          ...(opts.demoHost ? [{ name: "Host", value: escapeDiscord(opts.demoHost), inline: true }] : []),
          ...(p.event === "DOWN" ? [{ name: "Regions failing", value: escapeDiscord(regionsLine(p)), inline: true }] : []),
        ],
      }],
    };
  }
  const name = escapeDiscord(clip(p.monitor.name, 200));
  const linkLine = links
    ? [`[Open incident](${links.incidentUrl})`, ...(links.ackUrl ? [`[Acknowledge](${links.ackUrl})`] : [])].join(" · ")
    : "";
  const fields = p.event === "DOWN"
    ? [
        { name: "Regions failing", value: escapeDiscord(regionsLine(p)), inline: true },
        { name: "Since", value: utc(p.openedAt), inline: true },
        { name: "Host", value: escapeDiscord(p.monitor.host), inline: true },
      ]
    : [
        { name: "Resolved", value: p.resolvedAt ? utc(p.resolvedAt) : "now", inline: true },
        { name: "Host", value: escapeDiscord(p.monitor.host), inline: true },
      ];
  return {
    allowed_mentions,
    embeds: [{
      title: `${p.event} · ${name}`,
      description: [escapeDiscord(p.summary), linkLine].filter(Boolean).join("\n\n"),
      color,
      ...(links ? { url: links.incidentUrl } : {}),
      fields,
    }],
  };
}

export function discordSender(ctx: SendContext, demo: { url: string | null; host: string | null; bucket: TokenBucket }): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      let url: string;
      if (channel.isDemoFeed) {
        // The trusted env URL skips the official-host rule, not the dial-time guard.
        // No public channel configured: the in-app feed is the feed, so the row counts as done (final review I3).
        if (!demo.url) return { kind: "skipped", reason: "demo feed off" };
        const t = demo.bucket.take();
        if (!t.ok) return { kind: "deferred", delayMs: t.waitMs };
        url = demo.url;
      } else {
        url = channel.config.url ?? "";
        if (!isOfficialDiscordUrl(url)) return { kind: "failed", error: "not an official Discord webhook URL" };
      }
      const msg = renderDiscord(p, channel.isDemoFeed ? null : linksFor(p, ctx), {
        demo: channel.isDemoFeed,
        demoHost: demo.host ?? undefined,
      });
      const u = new URL(url);
      u.searchParams.set("wait", "true");
      return post(u.toString(), msg, ctx, signal);
    },
  };
}
