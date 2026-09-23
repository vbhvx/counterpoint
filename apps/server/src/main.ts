/**
 * Counterpoint server entrypoint: migrate, recover the engine from the log, serve HTTP + WS.
 * Simulated funds only.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { buildApp } from "./http/app.js";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const databaseUrl = env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const pool = createPool(databaseUrl, Number(env.PG_POOL ?? 10));
await migrate(pool);
const t0 = performance.now();
const app = await buildApp({
  pool,
  adminToken: env.ADMIN_TOKEN,
  rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MIN ?? 1200),
  accountsPerHourPerIp: Number(env.ACCOUNTS_PER_HOUR ?? 30),
  writer: {
    snapshotEvery: Number(env.SNAPSHOT_EVERY ?? 2000),
    maxBatch: Number(env.MAX_BATCH ?? 500),
    log: (msg, data) => console.log(JSON.stringify({ level: "info", msg, ...data })),
  },
  webRoot: env.WEB_ROOT ?? join(here, "../../web/dist"),
  logger: env.LOG_REQUESTS === "1",
  logMail: env.LOG_MAIL !== "0",
});
const port = Number(env.PORT ?? 8080);
await app.fastify.listen({ port, host: env.HOST ?? "127.0.0.1" });
console.log(
  JSON.stringify({ level: "info", msg: "listening", port, seq: app.writer.exchange.seq, bootMs: Math.round(performance.now() - t0), recovery: app.writer.lastRecovery }),
);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
