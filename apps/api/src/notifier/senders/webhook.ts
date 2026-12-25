// Signed webhooks (spec 4.8): X-Keepalive-Signature = sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>.
import { createHmac } from "node:crypto";
import type { Sender } from "../types.js";
import { invalidPayload, parsePayload, post, type SendContext } from "./common.js";

export function signWebhook(secret: Buffer, timestamp: number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * Webhooks need https. Plain http is accepted only when a test-only SSRF allow list is configured
 * (tests and the dev stack's hooksink; the allow list is refused in production).
 */
export function webhookUrlAllowed(raw: string, devHttp: boolean): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    return u.protocol === "https:" || (devHttp && u.protocol === "http:");
  } catch {
    return false;
  }
}

export function webhookSender(ctx: SendContext): Sender {
  return {
    async send(row, channel, signal) {
      const p = parsePayload(row);
      if (!p) return invalidPayload;
      const url = channel.config.url ?? "";
      if (!webhookUrlAllowed(url, !!ctx.allow)) return { kind: "failed", error: "webhook URL must use https" };
      if (!channel.signingSecret) return { kind: "failed", error: "invalid channel config" };
      const body = JSON.stringify({
        id: row.id,
        idempotencyKey: row.idempotencyKey,
        event: row.eventType,
        occurredAt: row.createdAt.toISOString(),
        payload: p,
      });
      const ts = Math.floor(ctx.now().getTime() / 1000);
      return post(url, body, ctx, signal, {
        "x-keepalive-event": row.eventType,
        "x-keepalive-idempotency-key": row.idempotencyKey,
        "x-keepalive-timestamp": String(ts),
        "x-keepalive-signature": signWebhook(channel.signingSecret, ts, body),
      });
    },
  };
}
