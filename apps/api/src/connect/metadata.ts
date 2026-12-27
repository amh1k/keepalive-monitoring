// The two public documents that an app reads first: what /mcp is, and where to sign in for it (RFC 9728, RFC 8414).
import type { RequestHandler } from "express";
import type { Config } from "../config.js";

/** The scopes that an app may ask for. What it gets is what the user chooses. */
export const scopesOf = (config: Config): string[] => (config.mcpWrite ? ["read", "write"] : ["read"]);

export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

/** Who signs people in: this API. Set when KA_MCP is on (config.ts), and never taken from the Host header. */
export const issuerOf = (config: Config): string => config.apiUrl!;
/** What an app gets access to. */
export const resourceOf = (config: Config): string => `${issuerOf(config)}/mcp`;

/** The page where the user allows or denies. */
export const consentPage = (config: Config): string => `${config.webUrl}/app/connect`;

/** Whether an app's `resource` is our /mcp. The scheme and the host may be in upper case, as the MCP specification asks. */
export function isOurResource(config: Config, resource: string): boolean {
  try {
    return new URL(resource).href === resourceOf(config);
  } catch {
    return false;
  }
}

const json = (document: object): RequestHandler => (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json(document);
};

export const resourceMetadata = (config: Config): RequestHandler => json({
  resource: resourceOf(config),
  resource_name: "Keepalive",
  authorization_servers: [issuerOf(config)],
  scopes_supported: scopesOf(config),
  bearer_methods_supported: ["header"],
});

export const serverMetadata = (config: Config): RequestHandler => json({
  issuer: issuerOf(config),
  // Some apps that register accept a sign-in address only on the issuer's own host.
  authorization_endpoint: config.mcpRegistration ? `${issuerOf(config)}/oauth/authorize` : consentPage(config),
  ...(config.mcpRegistration && { registration_endpoint: `${issuerOf(config)}/oauth/register` }),
  token_endpoint: `${issuerOf(config)}/oauth/token`,
  revocation_endpoint: `${issuerOf(config)}/oauth/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  // Apps have no secret here: they prove themselves with PKCE and their return address.
  token_endpoint_auth_methods_supported: ["none"],
  revocation_endpoint_auth_methods_supported: ["none"],
  scopes_supported: scopesOf(config),
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});
