// Discord webhooks (spec 4.8, D62). User text is escaped and mentions are off.
import { isOfficialDiscordUrl } from "../../lib/channels.js";
import type { TokenBucket } from "../limiter.js";
import { monitorLink } from "../links.js";
import type { AlertPayload, NoticePayload, TestPayload } from "../payload.js";
import type { Sender } from "../types.js";
import {
  hasHost, invalidPayload, isAlert, isNotice, type Links, linksFor, noticeText, parsePayload, post, regionsLine, type SendContext, utc,
} from "./common.js";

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
const COLOR_NOTICE = COLOR_RECOVERED;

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
  // Discord refuses a whole message for one empty field value.
  const host = hasHost(p) ? [{ name: "Host", value: escapeDiscord(p.monitor.host), inline: true }] : [];
  const fields = p.event === "DOWN"
    ? [
        ...(hasHost(p) ? [{ name: "Regions failing", value: escapeDiscord(regionsLine(p)), inline: true }] : []),
        { name: "Since", value: utc(p.openedAt), inline: true },
        ...host,
      ]
    : [
        { name: "Resolved", value: p.resolvedAt ? utc(p.resolvedAt) : "now", inline: true },
        ...host,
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

/** A monitor notice: no incident, so no acknowledge link. */
export function renderDiscordNotice(p: NoticePayload, monitorUrl: string): DiscordMessage {
  const t = noticeText(p);
  // Clipped before escaping, which at most doubles the length: Discord allows 256, 4096 and 1024 characters.
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: escapeDiscord(clip(t.title, 128)),
      description: `${escapeDiscord(clip(t.summary, 1500))}\n\n[Open monitor](${monitorUrl})`,
      color: COLOR_NOTICE,
      url: monitorUrl,
      fields: t.facts.map((f) => ({ name: escapeDiscord(clip(f.label, 100)), value: escapeDiscord(clip(f.value, 500)), inline: true })),
    }],
  };
}

export function discordSender(ctx: SendContext, demo: { url: string | null; host: string | null; bucket: TokenBucket }): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      // The feed is a public channel and shows only the demo target's outages.
      if (isNotice(p) && channel.isDemoFeed) return { kind: "skipped", reason: "not for the demo feed" };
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
      const msg = isNotice(p)
        ? renderDiscordNotice(p, monitorLink(p.monitor.id, ctx))
        : renderDiscord(p, channel.isDemoFeed ? null : linksFor(p, ctx), {
            demo: channel.isDemoFeed,
            demoHost: demo.host ?? undefined,
          });
      const u = new URL(url);
      u.searchParams.set("wait", "true");
      return post(u.toString(), msg, ctx, signal);
    },
  };
}
