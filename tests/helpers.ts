import { randomUUID } from "node:crypto";
import { closePool, db } from "../src/server/db";
import type { seedReferenceData } from "../src/server/demo/seed";
import { admin, copySql, dropSql, workerName } from "./test-db";

/**
 * Fresh schema + synthetic reference data: this worker's database is dropped and copied again from the template
 * built once per run (tests/global-setup.ts), with the same defaults the template was built with.
 */
export async function resetDb() {
  await closePool();
  const name = workerName(process.env.VITEST_POOL_ID ?? "1");
  await admin([dropSql(name), copySql(name)]);
  return (await db.query("SELECT r FROM test_meta.seed")).rows[0]?.r as Awaited<ReturnType<typeof seedReferenceData>>;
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
