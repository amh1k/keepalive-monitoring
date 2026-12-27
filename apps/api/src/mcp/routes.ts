import { createMcpHandler, isLegacyRequest, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import express, { type Request as Req, type RequestHandler } from "express";
import type { Deps } from "../app.js";
import { noStore } from "../deploys/routes.js";
import { RESOURCE_METADATA_PATH } from "../connect/metadata.js";
import { findAccessToken, isAccessToken } from "../connect/tokens.js";
import { bearerToken, findApiToken, requireToken, tokenInvalid } from "../deploys/tokens.js";
import { HttpError } from "../lib/errors.js";
import { mcpServer } from "./server.js";

const rpcError = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0", id: typeof id === "string" || typeof id === "number" ? id : null, error: { code, message },
});

/** The headers the protocol reads. The token and the cookies stay here. */
const PASSED_ON = ["content-type", "accept", "mcp-protocol-version", "mcp-method", "mcp-name"];

/** One message in, one JSON answer out. Nothing is kept between requests: each one gets its own server. */
async function answer(deps: Deps, req: Req): Promise<Response> {
  const log = req.log ?? deps.log;
  const server = () => mcpServer(deps, req.tokenUser!.id, log);
  const headers = new Headers();
  for (const name of PASSED_ON) {
    const value = req.get(name);
    if (value !== undefined) headers.set(name, value);
  }
  const parsedBody: unknown = req.body;
  // The address is only looked at for its form.
  const request = new Request("http://localhost/mcp", { method: "POST", headers });
  if (!(await isLegacyRequest(request, parsedBody))) {
    return createMcpHandler(server, { legacy: "reject", logger: log }).fetch(request, { parsedBody });
  }
  // Protocol versions up to 2025-11-25. The SDK's own fallback would answer these with an event stream.
  const legacy = server();
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await legacy.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody });
  } finally {
    await legacy.close();
  }
}

/** Every method of /mcp. The body is parsed only for a token that may read, and under its user's limit. */
export function mcpEndpoint(deps: Deps, limit: { user: RequestHandler; unknown: RequestHandler }): RequestHandler[] {
  // An assistant that gets this reads the document and opens the browser to sign in.
  const signIn = `Bearer resource_metadata="${deps.config.apiUrl}${RESOURCE_METADATA_PATH}", scope="read"`;
  return [
    noStore,
    (req, res, next) => {
      // GET would open a stream and DELETE end a session; there are neither.
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "Use POST");
      }
      // The specification asks for this check. Programs send no Origin.
      const origin = req.get("origin");
      if (origin !== undefined && !deps.config.webOrigins.includes(origin)) {
        throw new HttpError(403, "BAD_ORIGIN", "Web pages can't use this address");
      }
      // The first request of every sign-in. It guesses nothing, so it isn't counted: many users share claude.ai's addresses.
      if (req.get("authorization") === undefined) {
        res.setHeader("WWW-Authenticate", signIn);
        throw tokenInvalid();
      }
      next();
    },
    // Made by hand in Settings, or given to a connected app. Each kind has its own prefix and its own table.
    requireToken(
      async (token) => (await findApiToken(deps, token, "read")) ?? findAccessToken(deps, token),
      // An app whose hour is over renews when it gets the 401. At claude.ai many users share an address, so a limit
      // would lock out others, and it saves nothing: the lookup is done, and nobody guesses 32 random bytes.
      (req, res, next) => (isAccessToken(bearerToken(req) ?? "") ? next() : limit.unknown(req, res, next)),
      `${signIn}, error="invalid_token"`,
    ),
    limit.user,
    express.json({ limit: "64kb" }),
    async (req, res) => {
      const body = req.body as { id?: unknown; method?: unknown } | undefined;
      if (Array.isArray(body)) {
        res.status(400).json(rpcError(null, -32600, "Send one message per request"));
        return;
      }
      if (body?.method === "subscriptions/listen") {
        res.status(404).json(rpcError(body.id, -32601, "Method not found"));
        return;
      }
      const out = await answer(deps, req);
      res.status(out.status);
      const type = out.headers.get("content-type");
      if (type) res.setHeader("Content-Type", type);
      res.end(await out.text());
    },
  ];
}
