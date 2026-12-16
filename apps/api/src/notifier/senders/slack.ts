// Slack incoming webhooks with Block Kit (spec 4.8). &, < and > in text become entities.
import { isOfficialSlackUrl } from "../../lib/channels.js";
import type { AlertPayload, TestPayload } from "../payload.js";
import type { Sender } from "../types.js";
import { invalidPayload, isAlert, type Links, linksFor, parsePayload, post, regionsLine, type SendContext, utc } from "./common.js";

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
  const context = p.event === "DOWN"
    ? `Regions failing ${escapeSlack(regionsLine(p))} · since ${utc(p.openedAt)} · ${escapeSlack(p.monitor.host)}`
    : `Resolved ${p.resolvedAt ? utc(p.resolvedAt) : "now"} · ${escapeSlack(p.monitor.host)}`;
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

export function slackSender(ctx: SendContext): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      const url = channel.config.url ?? "";
      if (!isOfficialSlackUrl(url)) return { kind: "failed", error: "not an official Slack webhook URL" };
      return post(url, renderSlack(p, linksFor(p, ctx)), ctx, signal);
    },
  };
}
