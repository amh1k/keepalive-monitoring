// Account mail (email confirmation, password reset): no channel, so the address travels in the outbox payload,
// sealed with the channel key ring. A reset link takes over an account, so it is sealed too. Only the notifier
// opens them.
import type { Reason } from "../changes/outages.js";
import { AAD_ACCOUNT_EMAIL, AAD_ACCOUNT_LINK, decrypt, encrypt, type KeyRing } from "./secrets.js";

export const ACCOUNT_MAIL_KINDS = ["confirm_account", "reset_password", "reset_provider_only", "password_changed", "app_changes"] as const;
export type AccountMailKind = (typeof ACCOUNT_MAIL_KINDS)[number];

export type AccountMailPayload = {
  v: 1; event: "TEST"; kind: AccountMailKind; channelName: "account"; toEnc: string; keyId: number;
  /** confirm_account; password_changed: the Settings page, when something is listed; app_changes: the list of changes. */
  link?: string;
  /** reset_password only, sealed with the same key as toEnc. */
  linkEnc?: string;
  /** reset_provider_only; password_changed: the ones still linked. Never empty. */
  providers?: ("github" | "google")[];
  /** password_changed only: how many still work. Never 0. */
  apiTokens?: number;
  /** password_changed only: how many of them can read the account's monitors. Never 0. */
  readTokens?: number;
  /** app_changes only: one per app and monitor, at most MAILED_CHANGES. */
  changes?: MailedChange[];
  /** app_changes only: how many changes there was no place for. Never 0. */
  more?: number;
};

/** A mail has this many lines. */
export const MAILED_CHANGES = 20;
/**
 * What a connected app changed about one monitor that can hide an outage, and when it did so last. Nothing in it was
 * written by the app: `app` is the host of its document, null when it only registered, and `monitor` is null when an app
 * wrote the name.
 */
export type MailedChange = { at: string; app: string | null; monitorId: string; monitor: string | null; what: Reason[] };

/** What still opens an account after a password reset. */
export type RemainingAccess = { linked: ("github" | "google")[]; apiTokens: number; readTokens?: number };

export type AccountMail =
  | { kind: "confirm_account"; link: string }
  | { kind: "reset_password"; link: string }
  | { kind: "reset_provider_only"; providers: ("github" | "google")[] }
  | { kind: "password_changed"; access: RemainingAccess; settings: string }
  | { kind: "app_changes"; changes: MailedChange[]; more: number; list: string };

export function accountMailPayload(ring: KeyRing, to: string, mail: AccountMail): AccountMailPayload {
  const { keyId, data } = encrypt(ring, Buffer.from(to, "utf8"), AAD_ACCOUNT_EMAIL);
  const base = { v: 1, event: "TEST", kind: mail.kind, channelName: "account", toEnc: data.toString("base64"), keyId } as const;
  switch (mail.kind) {
    case "confirm_account":
      return { ...base, link: mail.link };
    case "reset_password":
      return { ...base, linkEnc: encrypt(ring, Buffer.from(mail.link, "utf8"), AAD_ACCOUNT_LINK).data.toString("base64") };
    case "reset_provider_only":
      return { ...base, providers: mail.providers };
    case "app_changes":
      return { ...base, link: mail.list, changes: mail.changes, ...(mail.more && { more: mail.more }) };
    case "password_changed": {
      const { linked, apiTokens, readTokens } = mail.access;
      if (!linked.length && !apiTokens) return base;
      return {
        ...base, link: mail.settings, ...(linked.length && { providers: linked }), ...(apiTokens && { apiTokens }), ...(readTokens && { readTokens }),
      };
    }
  }
}

/** The address and, for a reset, the opened link; null when it isn't account mail or can't be opened. */
export function openAccountMail(ring: KeyRing, payload: unknown): { to: string; link?: string } | null {
  const p = payload as Partial<AccountMailPayload> | null;
  if (!p?.kind || !ACCOUNT_MAIL_KINDS.includes(p.kind)) return null;
  if (typeof p.toEnc !== "string" || typeof p.keyId !== "number") return null;
  try {
    const to = decrypt(ring, p.keyId, Buffer.from(p.toEnc, "base64"), AAD_ACCOUNT_EMAIL).toString("utf8");
    if (p.kind !== "reset_password") return { to };
    if (typeof p.linkEnc !== "string") return null;
    return { to, link: decrypt(ring, p.keyId, Buffer.from(p.linkEnc, "base64"), AAD_ACCOUNT_LINK).toString("utf8") };
  } catch {
    return null;
  }
}
