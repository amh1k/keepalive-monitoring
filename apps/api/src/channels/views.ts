import type { ChannelConfig, ChannelType } from "../lib/channels.js";
import { maskTarget } from "../lib/channels.js";
import type { KeyRing } from "../lib/secrets.js";
import { AAD_CHANNEL_CONFIG, decrypt } from "../lib/secrets.js";

export type ChannelView = {
  id: string; type: ChannelType; name: string; enabled: boolean; verified: boolean;
  isDemoFeed: boolean; target: string; createdAt: string;
};
export type DeliveryView = {
  id: string; outboxId: string | null; attempt: number; delivered: boolean;
  httpStatus: number | null; latencyMs: number | null; error: string | null; at: string;
};

export type ChannelRow = {
  id: string; user_id: string; type: ChannelType; name: string; config_enc: Uint8Array; enc_key_id: number;
  is_demo_feed: boolean; enabled: boolean; verified_at: Date | null; created_at: Date;
};

export function decryptConfig(ring: KeyRing, row: Pick<ChannelRow, "config_enc" | "enc_key_id">): ChannelConfig {
  return JSON.parse(decrypt(ring, row.enc_key_id, row.config_enc, AAD_CHANNEL_CONFIG).toString("utf8"));
}

/** Never the config itself (D67): a masked target only. */
export function channelView(ring: KeyRing, row: ChannelRow): ChannelView {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: row.enabled,
    verified: row.type !== "EMAIL" || row.verified_at != null,
    isDemoFeed: row.is_demo_feed,
    target: row.is_demo_feed ? "Public demo feed" : maskTarget(row.type, decryptConfig(ring, row)),
    createdAt: row.created_at.toISOString(),
  };
}
