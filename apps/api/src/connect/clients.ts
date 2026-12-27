// Who an app is. It has no account here: its client_id is the https address of a JSON document that it publishes about
// itself (Client ID Metadata Document). Everything in the document is the app's own claim. Only the address is a fact.
// An app that registered instead (registration.ts) has only claims.
import type { IncomingMessage } from "node:http";
import https from "node:https";
import net, { type BlockList, type LookupFunction } from "node:net";
import { z } from "zod";
import type { Deps } from "../app.js";
import { HttpError } from "../lib/errors.js";
import { connectAppKey } from "../lib/rediskeys.js";
import { createSafeLookup, validateMonitorUrl } from "../lib/ssrf.js";
import { sha256 } from "../lib/tokens.js";
import { oneLine } from "../mcp/text.js";
import { isRegistered, readClientId } from "./registration.js";

const CLIENT_ID_MAX = 500;
export const NAME_MAX = 60;
const DOCUMENT_MAX_BYTES = 10 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_MIN_S = 5 * 60;
const CACHE_MAX_S = 24 * 3600;

export type App = { name: string; redirectUris: string[] };
/** What an app's address answered. */
export type Fetched = { text: string; cacheControl: string | undefined };
export type FetchDocument = (url: URL) => Promise<Fetched>;

const notAnApp = () => new HttpError(400, "APP_ADDRESS_INVALID", "The app didn't say correctly who it is");
const notRegistered = () =>
  new HttpError(400, "APP_NOT_REGISTERED", "The app's registration isn't valid here. Remove Keepalive from your assistant and add it again");
const unreadable = (host: string) =>
  new HttpError(400, "APP_UNREADABLE", `The app says it is described at ${host}, but no valid description could be read there`);

/** The address, if it can be one of an app's document: a public host, a path, and written in the one normal way. */
export function parseClientId(clientId: string): URL {
  if (clientId.length > CLIENT_ID_MAX) throw notAnApp();
  let url: URL;
  try {
    // Refuses user names, and names that only mean this machine.
    url = validateMonitorUrl(clientId);
  } catch {
    throw notAnApp();
  }
  const literal = net.isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0;
  // The last test refuses what a parser would change: dot segments, upper case in the host, ":443", backslashes.
  if (url.protocol !== "https:" || url.port !== "" || literal || url.pathname === "/" || clientId.includes("#") || url.href !== clientId) {
    throw notAnApp();
  }
  return url;
}

/**
 * Gets the document. `lookup` must check every address again when it connects. Redirects aren't followed, and more than
 * 10 KB or 5 seconds in all, a slow end included, is an error.
 */
export function fetchDocument(url: URL, opts: { lookup: LookupFunction; ca?: string; timeoutMs?: number }): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    // Rejects first: a short answer can have ended already, and then destroying it says nothing.
    const fail = (why: string) => {
      reject(new Error(why));
      req.destroy();
    };
    const read = (res: IncomingMessage) => {
      if (res.statusCode !== 200) return fail(`status ${res.statusCode}`);
      if (!/^application\/(?:[\w.-]+\+)?json *(?:;|$)/i.test(res.headers["content-type"] ?? "")) return fail("not JSON");
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > DOCUMENT_MAX_BYTES) return fail("too large");
        chunks.push(c);
      });
      res.on("error", reject);
      res.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), cacheControl: res.headers["cache-control"] }));
    };
    const req = https.request(url, {
      lookup: opts.lookup, ca: opts.ca, agent: false, signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
      headers: { accept: "application/json", "accept-encoding": "identity", "user-agent": "keepalive-connect/1" },
    }, read);
    req.on("error", reject);
    req.end();
  });
}

/** How production loads a document: every address is checked when it connects. */
export const safeFetch = (allow: BlockList | undefined): FetchDocument => (url) => fetchDocument(url, { lookup: createSafeLookup(allow) });

/** The parts of the document that matter here. The logo isn't loaded or shown. */
const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().transform((s) => oneLine(s, NAME_MAX)).pipe(z.string().min(1)),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(50),
  token_endpoint_auth_method: z.string().default("none"),
  // Newer documents name every method that the app can use.
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  grant_types: z.array(z.string()).default(["authorization_code"]),
  response_types: z.array(z.string()).default(["code"]),
});

/** The app that a document describes, or undefined when it is not a valid one for this address. */
export function readDocument(clientId: string, text: string): App | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const doc = documentSchema.safeParse(raw).data;
  // Another address inside means that this one only repeats somebody's document.
  if (!doc || doc.client_id !== clientId) return undefined;
  const methods = doc.token_endpoint_auth_methods_supported ?? [doc.token_endpoint_auth_method];
  if (!methods.includes("none") || !doc.grant_types.includes("authorization_code") || !doc.response_types.includes("code")) return undefined;
  return { name: doc.client_name, redirectUris: doc.redirect_uris };
}

/** How long to keep a document: what its server says, but at least 5 minutes and at most a day. */
export function cacheSeconds(cacheControl: string | undefined): number {
  const maxAge = Number(/(?:^|[\s,])max-age=(\d+)/i.exec(cacheControl ?? "")?.[1] ?? 0);
  return Math.min(Math.max(maxAge, CACHE_MIN_S), CACHE_MAX_S);
}

/**
 * The app behind a client_id. Call it only for a signed-in member and under a limit: it makes this server send a request
 * to an address of the caller's choice. A failure isn't kept, as the specification asks. A registered app needs no request.
 */
export async function getApp(deps: Deps, clientId: string): Promise<App> {
  if (deps.config.mcpRegistration && isRegistered(clientId)) {
    const app = readClientId(deps.config, clientId);
    if (!app) throw notRegistered();
    return app;
  }
  const url = parseClientId(clientId);
  const key = connectAppKey(sha256(clientId).toString("hex"));
  const kept = await deps.redis.get(key);
  if (kept) return JSON.parse(kept) as App;

  const load = deps.fetchDocument ?? safeFetch(deps.config.ssrfAllow);
  let fetched: Fetched;
  try {
    fetched = await load(url);
  } catch (err) {
    deps.log.warn("app document not read", { host: url.host, err: String(err) });
    throw unreadable(url.host);
  }
  const app = readDocument(clientId, fetched.text);
  if (!app) throw unreadable(url.host);
  await deps.redis.set(key, JSON.stringify(app), "EX", cacheSeconds(fetched.cacheControl));
  return app;
}

/** An http address on the user's own computer. Written out, so that nothing else can look like one. */
const LOOPBACK = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?((?:\/[\w.~%!$&'()*+,;=:@/-]*)?(?:\?[\w.~%!$&'()*+,;=:@/?-]*)?)$/;

function isPlainHttps(uri: string): boolean {
  // A browser drops or changes these characters, so what is checked would not be what is opened.
  if (/[\s\\\p{C}]/u.test(uri) || uri.includes("#")) return false;
  try {
    const url = new URL(uri);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** An address that an app may ask for at all: https, or on the user's own computer. */
export const isPossibleReturnAddress = (uri: string): boolean => (LOOPBACK.test(uri) ? URL.canParse(uri) : isPlainHttps(uri));

export type ReturnAddress = { uri: string; host: string; thisComputer: boolean };

/**
 * Where the app wants the browser to go back to, if its document lists that address. It must be the same text. Only on
 * the user's own computer the port may differ: programs take whichever is free.
 */
export function findReturnAddress(app: App, uri: string): ReturnAddress | undefined {
  const withoutPort = (u: string) => u.replace(LOOPBACK, "$1$2");
  if (!isPossibleReturnAddress(uri)) return undefined; // also a port above 65535
  if (LOOPBACK.test(uri)) {
    const listed = app.redirectUris.some((r) => LOOPBACK.test(r) && withoutPort(r) === withoutPort(uri));
    return listed ? { uri, host: new URL(uri).host, thisComputer: true } : undefined;
  }
  if (!app.redirectUris.includes(uri)) return undefined;
  return { uri, host: new URL(uri).host, thisComputer: false };
}
