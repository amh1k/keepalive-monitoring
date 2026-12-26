// Apps without a document of their own register first (RFC 7591). Nothing is stored: the client_id holds what the app
// said about itself, signed by us. Anyone may register, so a client_id proves nothing about who the app is.
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config.js";
import { sameMac } from "../lib/links.js";
import { sha256 } from "../lib/tokens.js";
import { oneLine } from "../mcp/text.js";
import { REGISTERED } from "./access.js";
import { type App, isPossibleReturnAddress, NAME_MAX } from "./clients.js";

const PREFIX = "kad_";
/** The client_id is part of an address that the browser opens. */
const CLIENT_ID_MAX = 2000;
const ADDRESSES_MAX = 5;
const ADDRESS_MAX = 500;
/** The database keeps the host with its port. */
const HOST_MAX = 300;
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const FORM = /^kad_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;

/** What a client_id holds: name (absent when none was sent), return addresses, and when it was made. */
type Signed = { n?: string; r: string[]; t: number };

/** An error in the form of RFC 7591, section 3.2.2. */
export class RegistrationError extends Error {
  constructor(readonly error: "invalid_redirect_uri" | "invalid_client_metadata", readonly description: string) {
    super(description);
  }
}

const requestSchema = z.object({
  redirect_uris: z.unknown().optional(),
  client_name: z.string().optional(),
  token_endpoint_auth_method: z.string().default("none"),
  grant_types: z.array(z.string()).default(GRANT_TYPES),
  response_types: z.array(z.string()).default(["code"]),
});
const addressesSchema = z.array(z.string().max(ADDRESS_MAX)).min(1).max(ADDRESSES_MAX);

/** The key is for this purpose only, so nothing else that KA_LINK_SECRET signs can be a client_id. */
function macOf(config: Config, payload: string): Buffer {
  const key = createHmac("sha256", config.linkSecret).update("registered-app").digest();
  return createHmac("sha256", key).update(payload).digest();
}

const isUsable = (uri: string): boolean => isPossibleReturnAddress(uri) && new URL(uri).host.length <= HOST_MAX;

/** Checks what an app says about itself, and gives the answer with its client_id. Links, logos and unknown fields are ignored. */
export function register(config: Config, body: unknown, now = new Date()): object {
  const request = requestSchema.safeParse(body).data;
  if (!request) throw new RegistrationError("invalid_client_metadata", "Send the metadata of the client as a JSON object");
  if (request.token_endpoint_auth_method !== "none") {
    throw new RegistrationError("invalid_client_metadata", "token_endpoint_auth_method must be none: clients get no secret here");
  }
  if (!request.grant_types.includes("authorization_code") || !request.response_types.includes("code")) {
    throw new RegistrationError("invalid_client_metadata", "Only the grant type authorization_code with the response type code is supported");
  }
  const addresses = addressesSchema.safeParse(request.redirect_uris).data;
  if (!addresses) {
    throw new RegistrationError("invalid_redirect_uri", `redirect_uris must hold 1 to ${ADDRESSES_MAX} addresses of at most ${ADDRESS_MAX} characters`);
  }
  if (!addresses.every(isUsable)) {
    throw new RegistrationError("invalid_redirect_uri", "A redirect address must start with https://, or be an http address of localhost, 127.0.0.1 or [::1]");
  }

  const name = oneLine(request.client_name ?? "", NAME_MAX) || undefined;
  const issuedAt = Math.floor(now.getTime() / 1000);
  const signed: Signed = { n: name, r: addresses, t: issuedAt };
  const payload = Buffer.from(JSON.stringify(signed)).toString("base64url");
  const clientId = `${PREFIX}${payload}.${macOf(config, payload).toString("base64url")}`;
  if (clientId.length > CLIENT_ID_MAX) throw new RegistrationError("invalid_redirect_uri", "The redirect addresses are too long together");
  return {
    client_id: clientId, client_id_issued_at: issuedAt, ...(name && { client_name: name }), redirect_uris: addresses,
    grant_types: GRANT_TYPES.filter((g) => request.grant_types.includes(g)), response_types: ["code"], token_endpoint_auth_method: "none",
  };
}

/** Whether a client_id is, or pretends to be, one of a registered app. */
export const isRegistered = (clientId: string): boolean => clientId.startsWith(PREFIX);

/** The app that a client_id describes, or undefined when we didn't sign it. */
export function readClientId(config: Config, clientId: string): App | undefined {
  const [, payload, signature] = (clientId.length <= CLIENT_ID_MAX && FORM.exec(clientId)) || [];
  if (!payload || !signature || !sameMac(signature, macOf(config, payload))) return undefined;
  const { n, r } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Signed;
  return { name: n ?? "Unnamed app", redirectUris: r };
}

/** How an app is stored: by its address, or by the hash of a client_id that is too long to keep. */
export const storedClientId = (clientId: string): string =>
  isRegistered(clientId) ? REGISTERED + sha256(clientId).toString("hex") : clientId;
