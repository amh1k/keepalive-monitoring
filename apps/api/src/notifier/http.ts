// Outbound HTTP for the notifier (D53): node:https with a lookup that checks every resolved address,
// private IP literals refused up front (Node skips lookup for literals), and no redirect following.
import http from "node:http";
import https from "node:https";
import net, { type BlockList, type LookupFunction } from "node:net";
import { isBlockedAddress } from "../lib/ssrf.js";

export type HttpResult = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  latencyMs: number;
};

export class BlockedTargetError extends Error {
  readonly code = "EUNSAFEURL";
  constructor(message = "target address is not allowed") {
    super(message);
    this.name = "BlockedTargetError";
  }
}

const MAX_BODY = 4096;

export function postJson(
  url: string,
  body: unknown,
  opts: { headers?: Record<string, string>; signal: AbortSignal; lookup: LookupFunction; allow?: BlockList },
): Promise<HttpResult> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return Promise.reject(new BlockedTargetError("invalid URL"));
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return Promise.reject(new BlockedTargetError("unsupported scheme"));
  if (u.username || u.password) return Promise.reject(new BlockedTargetError("credentials in URL"));
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isBlockedAddress(host, opts.allow)) return Promise.reject(new BlockedTargetError());

  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const mod = u.protocol === "https:" ? https : http;
  const started = performance.now();
  return new Promise<HttpResult>((resolve, reject) => {
    const req = mod.request(
      u,
      {
        method: "POST",
        lookup: opts.lookup,
        signal: opts.signal,
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "user-agent": "keepalive-notifier/1",
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).subarray(0, MAX_BODY).toString("utf8"),
            latencyMs: Math.round(performance.now() - started),
          });
        };
        res.on("data", (c: Buffer) => {
          if (size >= MAX_BODY) return;
          chunks.push(c);
          size += c.length;
          if (size >= MAX_BODY) {
            finish();
            res.destroy();
          }
        });
        res.on("end", finish);
        res.on("error", (e) => (settled ? undefined : (settled = true, reject(e))));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
