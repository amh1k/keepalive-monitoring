import type { Logger } from "../lib/log.js";

declare global {
  namespace Express {
    interface Request {
      /** Set by requireUser. iat: when the access token was signed, in Unix seconds. */
      user?: { id: string; isGuest: boolean; iat: number };
      /** Request id, also sent back as X-Request-Id. */
      id?: string;
      /** Logger carrying the request id. */
      log?: Logger;
    }
  }
}

export {};
