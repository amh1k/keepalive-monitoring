import "dotenv/config";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { sweepEndedDemos } from "./demo/service.js";
import { createPrisma } from "./lib/db.js";
import { createLogger } from "./lib/log.js";
import { setupMetrics } from "./lib/metrics.js";
import { createRedis, createSubscriber } from "./lib/redis.js";

const log = createLogger({ service: "api" });
const config = loadConfig(process.env);
const prisma = createPrisma(config.databaseUrl);
const redis = createRedis(config.redisUrl);
const subscriber = createSubscriber(config.redisUrl);
for (const [name, conn] of [["redis", redis], ["subscriber", subscriber]] as const) {
  conn.on("error", (err) => log.warn("redis connection error", { conn: name, err: err.message }));
}

const telemetry = setupMetrics(process.env);
const server = createApp({ config, prisma, redis, subscriber, log }).listen(config.port, () => {
  log.info("api listening", { port: config.port });
});

// Ended demo sessions' monitors stop being checked (final review I2). Idempotent, so every replica may run it.
const deps = { config, prisma, redis, subscriber, log };
const sweep = setInterval(() => {
  sweepEndedDemos(deps).then(
    (n) => n && log.info("ended demo monitors removed", { count: n }),
    (err) => log.warn("demo sweep failed", { err: String(err) }),
  );
}, 5 * 60_000);
sweep.unref();

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info("shutting down", { signal });
  server.close();
  server.closeAllConnections();
  await Promise.allSettled([telemetry.shutdown(), prisma.$disconnect(), redis.quit(), subscriber.quit()]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
