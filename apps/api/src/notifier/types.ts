// Shapes shared by the notifier's engine (loop, store) and its senders.
import type { ChannelType } from "../lib/channels.js";

export type OutboxRow = {
  id: string;
  idempotencyKey: string;
  userId: string;
  /** Null for account confirmation mail, which has no channel. */
  channelId: string | null;
  /** Null for tests, account mail and monitor notices. */
  incidentId: string | null;
  eventType: "DOWN" | "RECOVERED" | "TEST" | "CERT_EXPIRY" | "REGRESSION";
  payload: unknown;
  traceparent: string | null;
  status: string;
  attempts: number;
  claimedBy: string;
  createdAt: Date;
};

export type ChannelRow = {
  id: string;
  userId: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  isDemoFeed: boolean;
  verifiedAt: Date | null;
  configEnc: Buffer;
  encKeyId: number;
  signingSecretEnc: Buffer | null;
};

export type ResolvedChannel = Omit<ChannelRow, "configEnc" | "signingSecretEnc"> & {
  config: { url?: string; to?: string; demo?: true };
  signingSecret?: Buffer;
};

export type Outcome =
  | { kind: "delivered"; httpStatus?: number; latencyMs: number }
  | { kind: "retry"; httpStatus?: number; latencyMs?: number; error: string; retryAfterMs?: number }
  | { kind: "failed"; httpStatus?: number; latencyMs?: number; error: string }
  | { kind: "skipped"; reason: string }
  | { kind: "deferred"; delayMs: number }; // not an attempt (D62)

export interface Sender {
  send(row: OutboxRow, channel: ResolvedChannel, signal: AbortSignal): Promise<Outcome>;
}

export type SenderRegistry = Record<ChannelType, Sender>;
