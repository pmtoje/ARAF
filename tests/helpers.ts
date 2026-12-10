import { randomUUID } from "node:crypto";
import { db } from "../src/server/db";
import { migrate } from "../src/server/migrate";
import { seedReferenceData } from "../src/server/demo/seed";

/** Fresh schema + synthetic reference data for each test file. */
export async function resetDb() {
  await migrate(process.env.DATABASE_URL!, { reset: true });
  const r = await seedReferenceData(db);
  // Most tests exercise the earlier (single-level) disbursement path, which requests already past the offer pack
  // keep. The two-level flow (on by default in the application) has its own tests, which switch it on.
  await db.query("UPDATE disbursement_settings SET two_level_enabled = false WHERE id = 1");
  // The ARAF Intelligence auto-review (on in the application) has its own tests, which switch it on.
  await db.query("UPDATE feature_switches SET enabled = false WHERE key = 'ARAF_AUTO_REVIEW'");
  return r;
}
export const key = () => randomUUID();
export async function staffId(email: string): Promise<string> {
  return (await db.query("SELECT id FROM staff WHERE email = $1", [email])).rows[0].id;
}
export async function outbox(kind?: string) {
  return (await db.query(`SELECT * FROM notification_outbox ${kind ? "WHERE kind = $1" : ""} ORDER BY created_at`, kind ? [kind] : [])).rows;
}
export async function audits(action: string) {
  return (await db.query("SELECT * FROM audit_events WHERE action = $1 ORDER BY id", [action])).rows;
}
