import { Redis } from "ioredis";

export { Redis };

/** Command connection: fails fast while Redis is down instead of queueing. */
export function createRedis(url: string): Redis {
  return new Redis(url, { commandTimeout: 500, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
}

/** Pub/sub connection. */
export function createSubscriber(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
