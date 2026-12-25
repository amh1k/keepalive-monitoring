import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import type { OAuthEndpoints } from "../../src/auth/oauth/providers.js";

export const GH_CLIENT = { id: "gh-client-id", secret: "gh-client-secret" };
export const G_CLIENT = { id: "g-client-id.apps.googleusercontent.com", secret: "g-client-secret" };

type GithubUser = { id: number; emails: { email: string; primary: boolean; verified: boolean }[] };
type GoogleClaims = Record<string, unknown>;
type TokenRequest = { path: string; body: URLSearchParams };

/**
 * A local stand-in for GitHub and Google: token endpoints, GitHub's user API and Google's JWKS.
 * Each test registers what a `code` should resolve to before driving the callback.
 */
export class FakeOAuth {
  readonly tokenRequests: TokenRequest[] = [];
  /** Answer the token endpoints with this status instead (0 = normal). */
  tokenStatus = 0;
  /** Delay before answering the token endpoints, in ms. */
  hangMs = 0;
  private gh = new Map<string, GithubUser>();
  private ghTokens = new Map<string, GithubUser>();
  private google = new Map<string, { claims: GoogleClaims; key?: KeyObject }>();
  private readonly kid = "test-key-1";
  private readonly priv: KeyObject;
  private readonly pub: KeyObject;
  readonly otherKey: KeyObject;
  private server!: http.Server;
  private base = "";

  constructor() {
    ({ privateKey: this.priv, publicKey: this.pub } = generateKeyPairSync("rsa", { modulusLength: 2048 }));
    this.otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  }

  get endpoints(): OAuthEndpoints {
    return {
      github: { authorize: `${this.base}/gh/authorize`, token: `${this.base}/gh/token`, api: `${this.base}/gh/api` },
      google: { authorize: `${this.base}/g/authorize`, token: `${this.base}/g/token`, jwks: `${this.base}/g/jwks` },
    };
  }

  githubCode(code: string, user: GithubUser): void {
    this.gh.set(code, user);
  }

  /** `claims` override the valid defaults; `key` signs with another key. */
  googleCode(code: string, claims: GoogleClaims, key?: KeyObject): void {
    this.google.set(code, { claims, key });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.base);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = new URLSearchParams(Buffer.concat(chunks).toString());
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    };

    if (url.pathname === "/gh/token" || url.pathname === "/g/token") {
      this.tokenRequests.push({ path: url.pathname, body });
      if (this.hangMs) await new Promise((r) => setTimeout(r, this.hangMs));
      if (this.tokenStatus) return json(this.tokenStatus, { error: "server_error" });
      const code = body.get("code") ?? "";
      if (url.pathname === "/gh/token") {
        const u = this.gh.get(code);
        if (!u || body.get("client_secret") !== GH_CLIENT.secret) return json(200, { error: "bad_verification_code" });
        const token = `gho_${code}`;
        this.ghTokens.set(token, u);
        return json(200, { access_token: token, token_type: "bearer", scope: "read:user,user:email" });
      }
      const g = this.google.get(code);
      if (!g || body.get("client_secret") !== G_CLIENT.secret) return json(400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: "https://accounts.google.com", aud: G_CLIENT.id, iat: now, exp: now + 3600, email_verified: true, ...g.claims };
      const idToken = jwt.sign(claims, g.key ?? this.priv, { algorithm: "RS256", keyid: this.kid });
      return json(200, { access_token: "ya29.x", id_token: idToken, token_type: "Bearer", expires_in: 3599 });
    }

    if (url.pathname.startsWith("/gh/api/")) {
      const u = this.ghTokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
      if (!u) return json(401, { message: "Bad credentials" });
      if (url.pathname === "/gh/api/user") return json(200, { id: u.id, login: `user${u.id}` });
      if (url.pathname === "/gh/api/user/emails") return json(200, u.emails);
    }

    if (url.pathname === "/g/jwks") {
      return json(200, { keys: [{ ...this.pub.export({ format: "jwk" }), kid: this.kid, alg: "RS256", use: "sig" }] });
    }
    json(404, { error: "not found" });
  }
}

/** base64url(sha256(verifier)), as the authorize URL's code_challenge. */
export const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
