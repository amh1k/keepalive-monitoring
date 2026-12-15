import { createHash, randomBytes } from "node:crypto";

/** A random token, base64url, 32 bytes by default. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(token: string): Buffer<ArrayBuffer> {
  return createHash("sha256").update(token).digest();
}
