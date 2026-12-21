// Email through Resend (D64). The outbox key is Resend's Idempotency-Key, so a resend after a crash is dropped.
import { emailDayKey, verifyEmailDayKey } from "../../lib/rediskeys.js";

/** Confirmation emails may use at most this many of the day's emails; the rest stay for alerts (final review C2). */
export const VERIFY_EMAIL_DAILY_CAP = 20;
import type { AlertPayload, TestPayload } from "../payload.js";
import type { Sender } from "../types.js";
import { invalidPayload, isAlert, type Links, linksFor, parsePayload, post, regionsLine, type SendContext, utc } from "./common.js";

const DAY_KEY_TTL_S = 2 * 24 * 3600;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const a = (href: string, text: string) => `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;

export function renderEmail(p: AlertPayload | TestPayload, links: Links | null): { subject: string; text: string; html: string } {
  if (!isAlert(p)) {
    if (p.kind === "confirm_account" && p.link) {
      // Fixed text: nothing the person typed (final review C2).
      const text = `Confirm your email address to finish creating your Keepalive account:\n\n${p.link}\n\nThe link works for 24 hours. If you didn't sign up, ignore this email: no account is created.`;
      const html = `<p>Confirm your email address to finish creating your Keepalive account.</p><p>${a(p.link, "Confirm my email")}</p><p>The link works for 24 hours. If you didn't sign up, ignore this email: no account is created.</p>`;
      return { subject: "Confirm your Keepalive account", text, html };
    }
    if (p.kind === "verify_email" && p.link) {
      // No text the user chose: someone could otherwise mail any address their own words from our domain.
      const text = `Confirm that this address should receive Keepalive alerts:\n\n${p.link}\n\nThe link works for 24 hours. If you didn't ask for this, ignore this email.`;
      const html = `<p>Confirm that this address should receive Keepalive alerts.</p><p>${a(p.link, "Confirm this address")}</p><p>The link works for 24 hours. If you didn't ask for this, ignore this email.</p>`;
      return { subject: "Confirm your Keepalive alert address", text, html };
    }
    const text = "Test from Keepalive: this channel works.";
    return { subject: "[TEST] Keepalive", text, html: `<p>${escapeHtml(text)}</p>` };
  }
  const subject = `[${p.event}] ${p.monitor.name}`.replace(/[\r\n]+/g, " ");
  const facts = p.event === "DOWN"
    ? [`Regions failing: ${regionsLine(p)}`, `Since: ${utc(p.openedAt)}`, `Host: ${p.monitor.host}`]
    : [`Resolved: ${p.resolvedAt ? utc(p.resolvedAt) : "now"}`, `Host: ${p.monitor.host}`];
  const linkPairs = links
    ? [["Open incident", links.incidentUrl] as const, ...(links.ackUrl ? [["Acknowledge", links.ackUrl] as const] : [])]
    : [];
  const text = [`${p.event} · ${p.monitor.name}`, "", p.summary, "", ...facts, "", ...linkPairs.map(([t, u]) => `${t}: ${u}`)].join("\n");
  const html = [
    `<h2>${escapeHtml(`${p.event} · ${p.monitor.name}`)}</h2>`,
    `<p>${escapeHtml(p.summary)}</p>`,
    `<ul>${facts.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`,
    linkPairs.length ? `<p>${linkPairs.map(([t, u]) => a(u, t)).join(" · ")}</p>` : "",
  ].join("");
  return { subject, text, html };
}

export type Counter = { incr(key: string): Promise<number>; expire(key: string, seconds: number): Promise<unknown> };

export function emailSender(
  ctx: SendContext,
  cfg: { resendApiKey: string | null; resendApiUrl: string; emailFrom: string; emailDailyCap: number },
  redis: Counter,
): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      if (!cfg.resendApiKey) return { kind: "failed", error: "email not configured" };
      const to = channel.config.to;
      if (!to) return { kind: "failed", error: "invalid channel config" };
      const key = emailDayKey(ctx.now());
      try {
        if (p.event === "TEST" && "kind" in p && (p.kind === "verify_email" || p.kind === "confirm_account")) {
          const vk = verifyEmailDayKey(ctx.now());
          const v = await redis.incr(vk);
          if (v === 1) await redis.expire(vk, DAY_KEY_TTL_S);
          if (v > VERIFY_EMAIL_DAILY_CAP) return { kind: "failed", error: "EMAIL_VERIFY_DAILY_CAP" };
        }
        const n = await redis.incr(key);
        if (n === 1) await redis.expire(key, DAY_KEY_TTL_S);
        if (n > cfg.emailDailyCap) return { kind: "failed", error: "EMAIL_DAILY_CAP" };
      } catch {
        // Redis down: send anyway. Resend's own quota still bounds the day.
      }
      const msg = renderEmail(p, linksFor(p, ctx));
      return post(`${cfg.resendApiUrl}/emails`, { from: cfg.emailFrom, to: [to], ...msg }, ctx, signal, {
        authorization: `Bearer ${cfg.resendApiKey}`,
        "idempotency-key": row.idempotencyKey,
      });
    },
  };
}
