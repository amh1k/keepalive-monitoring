// Email through Resend (D64). The outbox key is Resend's Idempotency-Key, so a resend after a crash is dropped.
import type { Mailed } from "../../changes/outages.js";
import type { MailedChange } from "../../lib/accountmail.js";
import { emailDayKey, resetEmailDayKey, verifyEmailDayKey } from "../../lib/rediskeys.js";

/** Confirmation emails may use at most this many of the day's emails; the rest stay for alerts (final review C2). */
export const VERIFY_EMAIL_DAILY_CAP = 20;
/** Password reset emails' own share, so sign-up spam can't stop resets (D78). password_changed isn't counted here. */
export const RESET_EMAIL_DAILY_CAP = 20;
/** Mails about what connected apps changed. Over a cap they wait for the next day: see overCap. */
export const APP_CHANGES_EMAIL_DAILY_CAP = 30;
const appChangesEmailDayKey = (d: Date) => emailDayKey(d).replace("ka:email:", "ka:email:app-changes:");
import { monitorLink } from "../links.js";
import type { AlertPayload, NoticePayload, Payload, TestPayload } from "../payload.js";
import type { Outcome, Sender } from "../types.js";
import {
  hasHost, invalidPayload, isAlert, isNotice, type Links, linksFor, noticeText, parsePayload, post, regionsLine, type SendContext, utc,
} from "./common.js";

const DAY_KEY_TTL_S = 2 * 24 * 3600;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const a = (href: string, text: string) => `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;

type Message = { subject: string; text: string; html: string };

const PROVIDER_NAMES = { github: "GitHub", google: "Google" } as const;

const providerNames = (p: TestPayload) =>
  (["github", "google"] as const).filter((n) => p.providers?.includes(n)).map((n) => PROVIDER_NAMES[n]);

/** What a password reset left in place, as one paragraph or none. Names and a number only: see "Fixed texts". */
function stillWorks(p: TestPayload): string[] {
  const names = providerNames(p);
  const n = p.apiTokens ?? 0;
  const read = p.readTokens ?? 0;
  const reads = "can read your monitors, incidents and deploys.";
  const parts = [
    ...(names.length ? [`${names.join(" and ")} ${names.length > 1 ? "are" : "is"} still linked and can sign in to this account.`] : []),
    ...(n ? [n === 1
      ? `1 API token still works; it ${read ? reads : "can only record deploys."}`
      : `${n} API tokens still work; ${read ? `${read} of them ${reads}` : "they can only record deploys."}`] : []),
  ];
  return parts.length ? [parts.join(" ")] : [];
}

/** False when a mail lacks the link or provider names its text needs: it must not be sent. */
const isComplete = (p: TestPayload): boolean => {
  if (p.kind === "verify_email" || p.kind === "confirm_account" || p.kind === "reset_password") return !!p.link;
  if (p.kind === "reset_provider_only") return !!p.providers?.length;
  if (p.kind === "app_changes") return !!p.link && !!p.changes?.length;
  return true;
};

const WHAT: Record<Mailed, string> = {
  paused: "paused", target: "address changed", keyword: "keyword changed", expectStatus: "accepted status codes changed",
  regions: "regions changed", quorum: "failing regions needed changed", failureThreshold: "more failed rounds needed",
  intervalS: "checked less often", timeoutMs: "timeout changed", maxLatencyMs: "latency limit changed",
  recoveryThreshold: "good rounds needed changed", tlsWarnDays: "later certificate warning", schedule: "schedule changed",
  graceS: "grace time changed", name: "renamed",
};

const changeLine = (c: MailedChange): string =>
  `${utc(c.at)}, ${c.app ?? "an app with an unverified name"}: ${c.monitor ?? "a monitor that an app named"}: ${c.what.map((r) => WHAT[r]).join(", ")}`;

/** Fixed texts: nothing the person typed, or anyone could mail any address their own words from our domain (final review C2). */
function renderAccountMail(p: TestPayload): Message {
  if (!isComplete(p)) throw new Error(`incomplete ${p.kind} payload`);
  const link = p.link ?? "";
  switch (p.kind) {
    case "confirm_account": {
      const text = `Confirm your email address to finish creating your Keepalive account:\n\n${link}\n\nThe link works for 24 hours. If you didn't sign up, ignore this email: no account is created.`;
      const html = `<p>Confirm your email address to finish creating your Keepalive account.</p><p>${a(link, "Confirm my email")}</p><p>The link works for 24 hours. If you didn't sign up, ignore this email: no account is created.</p>`;
      return { subject: "Confirm your Keepalive account", text, html };
    }
    case "verify_email": {
      const text = `Confirm that this address should receive Keepalive alerts:\n\n${link}\n\nThe link works for 24 hours. If you didn't ask for this, ignore this email.`;
      const html = `<p>Confirm that this address should receive Keepalive alerts.</p><p>${a(link, "Confirm this address")}</p><p>The link works for 24 hours. If you didn't ask for this, ignore this email.</p>`;
      return { subject: "Confirm your Keepalive alert address", text, html };
    }
    case "reset_password": {
      const rules = "The link works for 30 minutes and can be used once. Setting a new password signs out every device.";
      const ignore = "If you didn't ask for this, ignore this email: your password stays the same.";
      const text = `Set a new password for your Keepalive account:\n\n${link}\n\n${rules}\n\n${ignore}`;
      const html = `<p>Set a new password for your Keepalive account.</p><p>${a(link, "Set a new password")}</p><p>${rules}</p><p>${ignore}</p>`;
      return { subject: "Reset your Keepalive password", text, html };
    }
    case "reset_provider_only": {
      const names = providerNames(p).join(" or ");
      return plain("Sign in to Keepalive with " + names, [
        `Someone asked to reset the password of your Keepalive account. This account has no password: it signs in with ${names}.`,
        `To sign in, choose ${names} on the sign-in page.`,
        "If you didn't ask for this, ignore this email.",
      ]);
    }
    case "password_changed": {
      const changed = ["The password of your Keepalive account was changed and every device was signed out."];
      const wrong = ["If this wasn't you, request a new link with \"Forgot your password?\" on the sign-in page and set a new password."];
      const left = stillWorks(p);
      const subject = "Your Keepalive password was changed";
      if (!left.length || !link) return plain(subject, [...changed, ...left, ...wrong]);
      const [before, after] = [plain(subject, [...changed, ...left]), plain(subject, wrong)];
      const remove = "If you don't recognise one of these, sign in and remove it in ";
      return {
        subject,
        text: `${before.text}\n\n${remove}Settings: ${link}\n\n${after.text}`,
        html: `${before.html}<p>${escapeHtml(remove)}${a(link, "Settings")}.</p>${after.html}`,
      };
    }
    case "app_changes": {
      const intro = "Apps that you connected changed your monitors. These changes can hide an outage, or make a monitor harder to recognise:";
      const lines = [...p.changes!.map(changeLine), ...(p.more ? [`and ${p.more} more`] : [])];
      const after = "You can see and undo them on this page: ";
      const remove = "To stop an app from making changes, remove it in Settings.";
      return {
        subject: "Connected apps changed your Keepalive monitors",
        text: `${intro}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${after}${link}\n\n${remove}`,
        html: `<p>${intro}</p><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul><p>${after}${a(link, "Changes by apps")}</p><p>${remove}</p>`,
      };
    }
    case "test":
      return plain("[TEST] Keepalive", ["Test from Keepalive: this channel works."]);
  }
}

const plain = (subject: string, lines: string[]): Message => ({
  subject, text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""),
});

export function renderEmail(p: AlertPayload | TestPayload, links: Links | null): Message {
  if (!isAlert(p)) {
    return renderAccountMail(p);
  }
  const subject = `[${p.event}] ${p.monitor.name}`.replace(/[\r\n]+/g, " ");
  const host = hasHost(p) ? [`Host: ${p.monitor.host}`] : [];
  const facts = p.event === "DOWN"
    ? [...(hasHost(p) ? [`Regions failing: ${regionsLine(p)}`] : []), `Since: ${utc(p.openedAt)}`, ...host]
    : [`Resolved: ${p.resolvedAt ? utc(p.resolvedAt) : "now"}`, ...host];
  const linkPairs = links
    ? [["Open incident", links.incidentUrl] as const, ...(links.ackUrl ? [["Acknowledge", links.ackUrl] as const] : [])]
    : [];
  return { subject, ...body(`${p.event} · ${p.monitor.name}`, p.summary, facts, linkPairs) };
}

/** A monitor notice: no incident, so no acknowledge link. */
export function renderEmailNotice(p: NoticePayload, monitorUrl: string): Message {
  const t = noticeText(p);
  return { subject: t.title, ...body(t.title, t.summary, t.facts.map((f) => `${f.label}: ${f.value}`), [["Open monitor", monitorUrl]]) };
}

/** The text and HTML of an alert or notice; the HTML is escaped here. */
function body(title: string, summary: string, facts: string[], links: (readonly [text: string, url: string])[]) {
  const text = [title, "", summary, "", ...facts, "", ...links.map(([t, u]) => `${t}: ${u}`)].join("\n");
  const html = [
    `<h2>${escapeHtml(title)}</h2>`,
    `<p>${escapeHtml(summary)}</p>`,
    facts.length ? `<ul>${facts.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : "",
    links.length ? `<p>${links.map(([t, u]) => a(u, t)).join(" · ")}</p>` : "",
  ].join("");
  return { text, html };
}

/** The part of the daily cap a kind of mail has to itself, or null. */
function shareOf(kind: TestPayload["kind"]) {
  switch (kind) {
    case "verify_email":
    case "confirm_account":
      return { key: verifyEmailDayKey, cap: VERIFY_EMAIL_DAILY_CAP, error: "EMAIL_VERIFY_DAILY_CAP" };
    case "reset_password":
    case "reset_provider_only":
      return { key: resetEmailDayKey, cap: RESET_EMAIL_DAILY_CAP, error: "EMAIL_RESET_DAILY_CAP" };
    case "app_changes":
      return { key: appChangesEmailDayKey, cap: APP_CHANGES_EMAIL_DAILY_CAP, error: "EMAIL_APP_CHANGES_DAILY_CAP" };
    default:
      return null;
  }
}

const DAY_MS = 24 * 3600 * 1000;

/** A mail over a cap has failed. One about apps' changes is put off to the next UTC day, and collects more until then. */
function overCap(p: Payload, error: string, now: Date): Outcome {
  if (p.event !== "TEST" || p.kind !== "app_changes") return { kind: "failed", error };
  return { kind: "deferred", delayMs: DAY_MS - (now.getTime() % DAY_MS) + 60_000 };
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
      if (!p || (p.event === "TEST" && !isComplete(p))) return invalidPayload;
      if (!cfg.resendApiKey) return { kind: "failed", error: "email not configured" };
      const to = channel.config.to;
      if (!to) return { kind: "failed", error: "invalid channel config" };
      const key = emailDayKey(ctx.now());
      try {
        const share = p.event === "TEST" ? shareOf(p.kind) : null;
        if (share) {
          const sk = share.key(ctx.now());
          const used = await redis.incr(sk);
          if (used === 1) await redis.expire(sk, DAY_KEY_TTL_S);
          if (used > share.cap) return overCap(p, share.error, ctx.now());
        }
        const n = await redis.incr(key);
        if (n === 1) await redis.expire(key, DAY_KEY_TTL_S);
        if (n > cfg.emailDailyCap) return overCap(p, "EMAIL_DAILY_CAP", ctx.now());
      } catch {
        // Redis down: send anyway. Resend's own quota still bounds the day.
      }
      const msg = isNotice(p) ? renderEmailNotice(p, monitorLink(p.monitor.id, ctx)) : renderEmail(p, linksFor(p, ctx));
      return post(`${cfg.resendApiUrl}/emails`, { from: cfg.emailFrom, to: [to], ...msg }, ctx, signal, {
        authorization: `Bearer ${cfg.resendApiKey}`,
        "idempotency-key": row.idempotencyKey,
      });
    },
  };
}
