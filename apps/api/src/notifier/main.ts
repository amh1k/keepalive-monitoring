// The notifier entrypoint (D48): node apps/api/dist/src/notifier/main.js
import "dotenv/config";
import { metrics } from "@opentelemetry/api";
import pg from "pg";
import { openAccountAddress } from "../lib/accountmail.js";
import { createLogger } from "../lib/log.js";
import { setupMetrics } from "../lib/metrics.js";
import { createRedis, createSubscriber } from "../lib/redis.js";
import { loadNotifierConfig } from "./config.js";
import { Notifier, redisNudges } from "./loop.js";
import { createNotifierMetrics } from "./metrics.js";
import { createSenders } from "./senders/index.js";
import { createChannelResolver, OutboxStore } from "./store.js";

const log = createLogger({ service: "notifier" });
const config = loadNotifierConfig(process.env);
const telemetry = setupMetrics(process.env, "notifier");
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
pool.on("error", (err) => log.warn("postgres pool error", { err: err.message }));
const redis = createRedis(config.redisUrl);
const subscriber = createSubscriber(config.redisUrl);
for (const [name, conn] of [["redis", redis], ["subscriber", subscriber]] as const) {
  conn.on("error", (err) => log.warn("redis connection error", { conn: name, err: err.message }));
}

const store = new OutboxStore(pool, config.notifierId);
const notifier = new Notifier({
  store,
  senders: createSenders(config, redis),
  resolve: createChannelResolver(config.encKeys),
  accountAddress: (row) => openAccountAddress(config.encKeys, row.payload),
  metrics: createNotifierMetrics(metrics.getMeter("notifier"), () => store.counts()),
  log,
});

const stop = new AbortController();
let closing = false;
function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info("shutting down", { signal });
  stop.abort();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

log.info("notifier started", { notifier_id: config.notifierId });
await notifier.run(stop.signal, { nudges: redisNudges(subscriber, stop.signal) });
await Promise.allSettled([telemetry.shutdown(), pool.end(), redis.quit(), subscriber.quit()]);
process.exit(0);
