import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { createPool } from "./pool.js";

const here = dirname(fileURLToPath(import.meta.url));

export async function migrate(pool: pg.Pool): Promise<void> {
  const sql = readFileSync(join(here, "schema.sql"), "utf8");
  // Serialize concurrent migrators.
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(4949)");
    await c.query(sql);
  } finally {
    await c.query("SELECT pg_advisory_unlock(4949)").catch(() => undefined);
    c.release();
  }
}

/** Drop everything (tests and the crash drill only). */
export async function resetDatabase(pool: pg.Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(pool);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const pool = createPool(url, 1);
  await migrate(pool);
  await pool.end();
  console.log("migrated");
}
