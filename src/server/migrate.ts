import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

/**
 * Files renamed after some databases had already recorded the old name.
 * Key: current file name, value: name an older database may have applied.
 * The content is unchanged, so the rename must not re-run it.
 */
const RENAMED_MIGRATIONS: Record<string, string> = {
  "053_crm_complaints.sql": "052_crm_complaints.sql",
  // ARAF 2.0 Phase 0, returns and document reading: renumbered after main's 062–066 when the two lines of work
  // were joined (Dec 2026). Databases that applied them under the old numbers adopt the new names.
  "067_financial_assessment_persistence.sql": "062_financial_assessment_persistence.sql",
  "068_return_prompts.sql": "063_return_prompts.sql",
  "069_booking_directories.sql": "064_booking_directories.sql",
  "070_autopilot.sql": "065_autopilot.sql",
  "071_audit_chain.sql": "066_audit_chain.sql",
  "072_dao_code_entered.sql": "067_dao_code_entered.sql",
  "073_branch_code_entered.sql": "068_branch_code_entered.sql",
  "074_ai_document_reader.sql": "069_ai_document_reader.sql",
  "075_araf_document_reader_label.sql": "070_araf_document_reader_label.sql",
  "076_document_reading_numbers.sql": "071_document_reading_numbers.sql",
  // Offer-pack details was authored as 085 before the Dec 2026 sync brought the two-level disbursement
  // migrations in at 084–089. It is now 090; databases that applied it under the old 085 name adopt the name.
  "090_offer_pack_details_rework_note_and_documents.sql": "085_offer_pack_details_rework_note_and_documents.sql",
};

/** Apply SQL migrations in /migrations in lexical order, each in its own transaction. */
export async function migrate(databaseUrl: string, opts: { reset?: boolean; log?: boolean } = {}) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    if (opts.reset) {
      await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    }
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const dir = path.resolve(process.cwd(), "migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const previous = RENAMED_MIGRATIONS[f];
      if (previous && done.has(previous)) {
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [f]);
        if (opts.log) console.log(`adopted ${f} (already applied as ${previous})`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(path.join(dir, f), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
        await client.query("COMMIT");
        if (opts.log) console.log(`applied ${f}`);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
}
