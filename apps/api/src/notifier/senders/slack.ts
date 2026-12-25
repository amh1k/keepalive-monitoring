// Slack incoming webhooks with Block Kit (spec 4.8). &, < and > in text become entities.
import { isOfficialSlackUrl } from "../../lib/channels.js";
import { monitorLink } from "../links.js";
import type { AlertPayload, NoticePayload, TestPayload } from "../payload.js";
import type { Sender } from "../types.js";
import {
  hasHost, invalidPayload, isAlert, isNotice, type Links, linksFor, noticeText, parsePayload, post, regionsLine, type SendContext, utc,
} from "./common.js";

export type SlackMessage = { text: string; blocks: Array<Record<string, unknown>> };

export function escapeSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderSlack(p: AlertPayload | TestPayload, links: Links | null): SlackMessage {
  if (!isAlert(p)) {
    const text = "Test from Keepalive: this channel works.";
    return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] };
  }
  const name = escapeSlack(p.monitor.name);
  const title = `${p.event} · ${name}`;
  const summary = escapeSlack(p.summary);
  const host = hasHost(p) ? ` · ${escapeSlack(p.monitor.host)}` : "";
  const since = hasHost(p) ? `Regions failing ${escapeSlack(regionsLine(p))} · since` : "Since";
  const context = p.event === "DOWN"
    ? `${since} ${utc(p.openedAt)}${host}`
    : `Resolved ${p.resolvedAt ? utc(p.resolvedAt) : "now"}${host}`;
  const buttons = links
    ? [
        { type: "button", text: { type: "plain_text", text: "Open incident" }, url: links.incidentUrl },
        ...(links.ackUrl ? [{ type: "button", text: { type: "plain_text", text: "Acknowledge" }, url: links.ackUrl }] : []),
      ]
    : [];
  return {
    text: `${title}: ${summary}`,
    blocks: [
      // plain_text is never parsed for links or mentions; escaped anyway so every field reads the same.
      { type: "header", text: { type: "plain_text", text: title.slice(0, 150) } },
      { type: "section", text: { type: "mrkdwn", text: summary } },
      { type: "context", elements: [{ type: "mrkdwn", text: context }] },
      ...(buttons.length ? [{ type: "actions", elements: buttons }] : []),
    ],
  };
}

/** Escaped text of at most `max` characters that never ends inside an entity. */
function escapeClipped(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    const e = escapeSlack(ch);
    if (out.length + e.length >= max) return `${out}…`;
    out += e;
  }
  return out;
}

/** A monitor notice: no incident, so no acknowledge button. */
export function renderSlackNotice(p: NoticePayload, monitorUrl: string): SlackMessage {
  const t = noticeText(p);
  // plain_text everywhere: mrkdwn has no escape for *, _, ~ and `, and turns bare URLs into links.
  const plain = (s: string, max: number) => ({ type: "plain_text", text: escapeClipped(s, max), emoji: false });
  const facts = t.facts.map((f) => `${f.label}: ${f.value}`).join(" · ");
  return {
    text: escapeClipped(`${t.title}: ${t.summary}`, 3000),
    blocks: [
      { type: "header", text: plain(t.title, 150) },
      { type: "section", text: plain(t.summary, 3000) },
      ...(facts ? [{ type: "context", elements: [plain(facts, 2000)] }] : []),
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open monitor" }, url: monitorUrl }] },
    ],
  };
}

export function slackSender(ctx: SendContext): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      const url = channel.config.url ?? "";
      if (!isOfficialSlackUrl(url)) return { kind: "failed", error: "not an official Slack webhook URL" };
      const msg = isNotice(p) ? renderSlackNotice(p, monitorLink(p.monitor.id, ctx)) : renderSlack(p, linksFor(p, ctx));
      return post(url, msg, ctx, signal);
    },
  };
}
