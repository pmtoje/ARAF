import { loadEnv } from "../scripts/load-env";
import { migrate } from "../src/server/migrate";
import { admin, copySql, dropSql, exists, templateName, urlFor, workerName, WORKERS } from "./test-db";

/**
 * Builds the template once per run: every migration, the synthetic reference data and the test defaults. Each
 * worker database is then a copy of it.
 */
export default async function setup() {
  loadEnv();
  const tmpl = templateName();
  const url = urlFor(tmpl);
  // A template left by an earlier run cannot be dropped until it is an ordinary database again.
  if (await exists(tmpl)) await admin([`ALTER DATABASE "${tmpl}" WITH IS_TEMPLATE false ALLOW_CONNECTIONS true`]);
  await admin([dropSql(tmpl), `CREATE DATABASE "${tmpl}"`]);
  await migrate(url, { reset: true });
  // Reference data and test defaults, through the application's own seed (it uses the shared pool).
  await import("./setup-env"); // the same test environment the workers use
  process.env.DATABASE_URL = url;
  const { db, closePool } = await import("../src/server/db");
  const { seedReferenceData } = await import("../src/server/demo/seed");
  const r = await seedReferenceData(db);
  // Most tests exercise the earlier (single-level) disbursement path, which requests already past the offer pack
  // keep. The two-level flow (on by default in the application) has its own tests, which switch it on.
  await db.query("UPDATE disbursement_settings SET two_level_enabled = false WHERE id = 1");
  // These are on in the application; their own tests switch them on.
  await db.query("UPDATE feature_switches SET enabled = false WHERE key IN ('ARAF_AUTO_REVIEW', 'ARAF_STATEMENT_DSR')");
  await db.query("CREATE SCHEMA test_meta; CREATE TABLE test_meta.seed (r jsonb NOT NULL)");
  await db.query("INSERT INTO test_meta.seed (r) VALUES ($1)", [JSON.stringify(r ?? null)]);
  await closePool();
  await admin([`ALTER DATABASE "${tmpl}" WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`]);
  // One copy per worker (worker ids start at 1).
  for (let n = 1; n <= WORKERS; n++) await admin([dropSql(workerName(n)), copySql(workerName(n))]);
}
