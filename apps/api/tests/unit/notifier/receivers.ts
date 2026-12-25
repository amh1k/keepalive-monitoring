// Local HTTP receivers and fixtures for the sender tests.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseAllowList } from "../../../src/lib/ssrf.js";
import { loadNotifierConfig, type NotifierConfig } from "../../../src/notifier/config.js";
import type { AlertPayload, NoticePayload } from "../../../src/notifier/payload.js";
import type { OutboxRow, ResolvedChannel } from "../../../src/notifier/types.js";

export const LINK_SECRET = "test-link-secret-test-link-secret-0123";
export const WEB = "http://localhost:5173";
export const allow = parseAllowList(["127.0.0.1/32"]);

export type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
export type Receiver = { url: string; seen: Seen[]; close(): Promise<void> };

export async function receiver(
  handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void = (_q, res) => res.writeHead(204).end(),
): Promise<Receiver> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      handle(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../../proto/testdata/${name}`, import.meta.url), "utf8"));

export function config(over: Record<string, string> = {}, withAllow = true): NotifierConfig {
  return loadNotifierConfig({
    DATABASE_URL: "postgres://x", REDIS_URL: "redis://x",
    KA_ENC_KEYS: `1:${Buffer.alloc(32, 7).toString("base64")}`,
    KA_LINK_SECRET: LINK_SECRET, KA_WEB_URL: WEB,
    ...(withAllow ? { KA_SSRF_ALLOW_CIDRS: "127.0.0.1/32" } : {}),
    ...over,
  });
}

export function row(event: OutboxRow["eventType"], payload?: object, key?: string): OutboxRow {
  const p = payload ?? (event === "TEST"
    ? { v: 1, event: "TEST", kind: "test", channelName: "ch" }
    : event === "CERT_EXPIRY" ? fixture("notice_payload_cert.json")
    : fixture(`alert_payload_${event === "DOWN" ? "down" : "recovered"}.json`));
  return {
    id: "0b6b8f4e-1111-4c7a-9e21-5d0f6b7a8c90",
    idempotencyKey: key ?? `inc:3f6c2a1e-8b4d-4c7a-9e21-5d0f6b7a8c90:${event}:0:c`,
    userId: "u", channelId: "c", incidentId: event === "DOWN" || event === "RECOVERED" ? "3f6c2a1e-8b4d-4c7a-9e21-5d0f6b7a8c90" : null,
    eventType: event, payload: p, traceparent: null, status: "SENDING", attempts: 1, claimedBy: "me",
    createdAt: new Date(),
  };
}

export function channel(type: ResolvedChannel["type"], cfg: ResolvedChannel["config"], extra: Partial<ResolvedChannel> = {}): ResolvedChannel {
  return { id: "c", userId: "u", type, name: "ch", enabled: true, isDemoFeed: false, verifiedAt: new Date(), encKeyId: 1, config: cfg, ...extra };
}

export const signal = () => AbortSignal.timeout(5_000);

export const named = (name: string, event: "DOWN" | "RECOVERED" = "DOWN") => {
  const p = fixture(`alert_payload_${event === "DOWN" ? "down" : "recovered"}.json`);
  return { ...p, monitor: { ...p.monitor, name } };
};

/** The shared missed run of a cron job, or the recovery from it. */
export const missed = (event: "DOWN" | "RECOVERED" = "DOWN"): AlertPayload => {
  const p = fixture("alert_payload_missed.json");
  return event === "DOWN" ? p
    : { ...p, event, summary: "Pinged again at 03:41 UTC, after 36 minutes.", resolvedAt: "2026-12-22T03:41:02Z" };
};

export const MONITOR_URL = `${WEB}/app/monitors/7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c`;

/** The shared certificate notice, with another monitor name or issuer. */
export function certNotice(over: { name?: string; issuer?: string } = {}): NoticePayload {
  const p = fixture("notice_payload_cert.json");
  if (over.name) p.monitor.name = over.name;
  if (over.issuer) {
    p.data.issuer = over.issuer;
    p.facts[1].value = over.issuer;
  }
  return p;
}

/** The shared slowdown notice, with another monitor name or version. */
export function slowNotice(over: { name?: string; version?: string } = {}): NoticePayload {
  const p = fixture("notice_payload_regression.json");
  if (over.name) p.monitor.name = over.name;
  if (over.version) {
    const was = p.data.deploy.version;
    p.data.deploy.version = over.version;
    p.summary = p.summary.replace(was, over.version);
    p.facts[4].value = p.facts[4].value.replace(was, over.version);
  }
  return p;
}
