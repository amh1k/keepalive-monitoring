// Signed links for acknowledging an incident, confirming an address and resetting a password (D54, D75).
// Token = base64url(JSON {p, s, e}) + "." + base64url(HMAC-SHA256(secret, "<p>." + payload)).
// The purpose is inside the MAC, so a token for one purpose never verifies for another.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Binds a link to the address it was sent to, so a link for an old address can't confirm a new one. */
export const addressTag = (to: string) => createHash("sha256").update(to.toLowerCase()).digest("hex").slice(0, 32);

export type LinkPurpose = "ack" | "verify-email" | "confirm-account" | "reset-password";
export type LinkCheck = { ok: true; subject: string } | { ok: false; reason: "invalid" | "expired" };

/** 7 days for ack links (signed by the notifier), 24 h for email verification and account confirmation (signed by the API). */
export const ACK_LINK_TTL_S = 7 * 24 * 3600;
export const VERIFY_LINK_TTL_S = 24 * 3600;
/** Password reset links, signed by the API. */
export const RESET_LINK_TTL_S = 30 * 60;

const b64url = (b: Buffer) => b.toString("base64url");
const mac = (secret: string, purpose: string, payload: string) =>
  createHmac("sha256", secret).update(`${purpose}.${payload}`).digest();

/** Compares a signature in constant time. Re-encoding catches one that is written differently but decodes to the same bytes. */
export function sameMac(signature: string, want: Buffer): boolean {
  const got = Buffer.from(signature, "base64url");
  return got.length === want.length && b64url(got) === signature && timingSafeEqual(got, want);
}

export function signLink(secret: string, purpose: LinkPurpose, subject: string, ttlS: number, now = new Date()): string {
  const e = Math.floor(now.getTime() / 1000) + ttlS;
  const payload = b64url(Buffer.from(JSON.stringify({ p: purpose, s: subject, e })));
  return `${payload}.${b64url(mac(secret, purpose, payload))}`;
}

const PART = /^[A-Za-z0-9_-]+$/;

export function verifyLink(secret: string, purpose: LinkPurpose, token: string, now = new Date()): LinkCheck {
  const dot = token.indexOf(".");
  if (dot < 1 || token.length > 2048) return { ok: false, reason: "invalid" };
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!PART.test(payload) || !PART.test(sig)) return { ok: false, reason: "invalid" };
  if (!sameMac(sig, mac(secret, purpose, payload))) return { ok: false, reason: "invalid" };
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const { p, s, e } = (body ?? {}) as { p?: unknown; s?: unknown; e?: unknown };
  if (p !== purpose || typeof s !== "string" || typeof e !== "number") return { ok: false, reason: "invalid" };
  if (Math.floor(now.getTime() / 1000) >= e) return { ok: false, reason: "expired" };
  return { ok: true, subject: s };
}
