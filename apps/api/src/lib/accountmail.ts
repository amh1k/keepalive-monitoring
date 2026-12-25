// Account confirmation mail (email verification design): no channel, so the address travels in the outbox
// payload, sealed with the channel key ring. Only the notifier opens it.
import { AAD_ACCOUNT_EMAIL, decrypt, encrypt, type KeyRing } from "./secrets.js";

export type AccountMailPayload = {
  v: 1; event: "TEST"; kind: "confirm_account"; channelName: "account"; link: string; toEnc: string; keyId: number;
};

export function accountMailPayload(ring: KeyRing, to: string, link: string): AccountMailPayload {
  const { keyId, data } = encrypt(ring, Buffer.from(to, "utf8"), AAD_ACCOUNT_EMAIL);
  return { v: 1, event: "TEST", kind: "confirm_account", channelName: "account", link, toEnc: data.toString("base64"), keyId };
}

/** The address, or null when the payload isn't account mail or can't be opened. */
export function openAccountAddress(ring: KeyRing, payload: unknown): string | null {
  const p = payload as Partial<AccountMailPayload> | null;
  if (p?.kind !== "confirm_account" || typeof p.toEnc !== "string" || typeof p.keyId !== "number") return null;
  try {
    return decrypt(ring, p.keyId, Buffer.from(p.toEnc, "base64"), AAD_ACCOUNT_EMAIL).toString("utf8");
  } catch {
    return null;
  }
}
