import type { Logger } from "../lib/log.js";

declare global {
  namespace Express {
    interface Request {
      /** Set by requireUser. */
      user?: { id: string; isGuest: boolean };
      /** Request id, also sent back as X-Request-Id. */
      id?: string;
      /** Logger carrying the request id. */
      log?: Logger;
    }
  }
}

export {};
