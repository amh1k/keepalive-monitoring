// AES-256-GCM column secrets with a key ring. Stored form: nonce(12) ‖ ciphertext ‖ tag(16).
// The AAD is a purpose label (DATABASE.md section 3). Must match pkg/secrets in Go.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const AAD_MONITOR_HEADERS = "ka:monitors.headers_enc";
export const AAD_CHANNEL_CONFIG = "ka:notification_channels.config_enc";
export const AAD_CHANNEL_SECRET = "ka:notification_channels.signing_secret_enc";
export const AAD_ACCOUNT_EMAIL = "ka:outbox.payload.toEnc";
export const AAD_ACCOUNT_LINK = "ka:outbox.payload.linkEnc";
export const AAD_CHANGED_TARGET = "ka:monitor_changes.sealed";

export type KeyRing = { current: number; keys: Map<number, Buffer> };

const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const KEY_SIZE = 32;
const MAX_KEY_ID = 32767;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Reads "1:<base64>,2:<base64>": ids 1–32767 and unique, keys exactly 32 bytes. Errors never contain key material. */
export function parseKeyRing(spec: string): KeyRing {
  const keys = new Map<number, Buffer>();
  let current = 0;
  spec.split(",").forEach((part, i) => {
    const sep = part.indexOf(":");
    if (sep < 0) throw new Error(`secrets: key ring entry ${i + 1}: want <id>:<base64>`);
    const idStr = part.slice(0, sep).trim();
    const b64 = part.slice(sep + 1).trim();
    const id = /^\d+$/.test(idStr) ? Number(idStr) : NaN;
    if (!Number.isInteger(id) || id < 1 || id > MAX_KEY_ID) {
      throw new Error(`secrets: key ring entry ${i + 1}: id must be 1-${MAX_KEY_ID}`);
    }
    if (keys.has(id)) throw new Error(`secrets: key ring: duplicate id ${id}`);
    if (!BASE64.test(b64) || b64.length % 4 !== 0) throw new Error(`secrets: key ${id}: invalid base64`);
    const key = Buffer.from(b64, "base64");
    if (key.length !== KEY_SIZE) throw new Error(`secrets: key ${id}: want ${KEY_SIZE} bytes, got ${key.length}`);
    keys.set(id, key);
    if (id > current) current = id;
  });
  return { current, keys };
}

/** Seals with the newest (highest) key and a random nonce. */
export function encrypt(ring: KeyRing, plaintext: Uint8Array, aad: string): { keyId: number; data: Buffer } {
  const key = ring.keys.get(ring.current);
  if (!key) throw new Error("secrets: empty key ring");
  return { keyId: ring.current, data: sealWithNonce(key, randomBytes(NONCE_SIZE), plaintext, aad) };
}

/** Opens data with the key named by keyId. An unknown id or a bad tag throws. */
export function decrypt(ring: KeyRing, keyId: number, data: Uint8Array, aad: string): Buffer {
  const key = ring.keys.get(keyId);
  if (!key) throw new Error(`secrets: unknown key id ${keyId}`);
  if (data.length < NONCE_SIZE + TAG_SIZE) throw new Error("secrets: ciphertext too short");
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  try {
    const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, NONCE_SIZE), { authTagLength: TAG_SIZE });
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(buf.subarray(buf.length - TAG_SIZE));
    return Buffer.concat([d.update(buf.subarray(NONCE_SIZE, buf.length - TAG_SIZE)), d.final()]);
  } catch {
    throw new Error("secrets: decryption failed");
  }
}

/** Deterministic core of encrypt. Golden vector only: never reuse a nonce. */
export function sealWithNonce(key: Buffer, nonce: Buffer, plaintext: Uint8Array, aad: string): Buffer {
  if (nonce.length !== NONCE_SIZE) throw new Error("secrets: bad nonce length");
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_SIZE });
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]);
}
