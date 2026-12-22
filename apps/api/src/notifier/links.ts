// Links in alert messages (D54). The ack link opens a web page; only its button acknowledges.
import { ACK_LINK_TTL_S, signLink } from "../lib/links.js";
import type { AlertPayload } from "./payload.js";

export function monitorLink(monitorId: string, cfg: { webUrl: string }): string {
  return `${cfg.webUrl}/app/monitors/${monitorId}`;
}

export function alertLinks(
  p: AlertPayload,
  cfg: { webUrl: string; linkSecret: string },
  now = new Date(),
): { monitorUrl: string; incidentUrl: string; ackUrl: string | null } {
  return {
    monitorUrl: monitorLink(p.monitor.id, cfg),
    incidentUrl: `${cfg.webUrl}/app/incidents/${p.incidentId}`,
    ackUrl: p.event === "DOWN" ? `${cfg.webUrl}/ack/${signLink(cfg.linkSecret, "ack", p.incidentId, ACK_LINK_TTL_S, now)}` : null,
  };
}
