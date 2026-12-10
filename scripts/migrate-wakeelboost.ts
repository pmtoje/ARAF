/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Merge WakeelBoost production data into an existing ARAF staging database.
 *
 * This script NEVER deletes or replaces anything in the target. It merges:
 *   - bank directory + staff (by email; existing ARAF staff keep their ARAF id)
 *   - role assignments (MERCHANT_HEAD -> MERCHANT_OFFICER_HEAD)
 *   - customers (identity hash re-keyed with ARAF APP_HMAC_KEY)
 *   - applications and their full workflow history
 *   - BVN/TIN fields re-encrypted from the WakeelBoost key to the ARAF key
 *   - documents copied from the WakeelBoost S3 bucket to the ARAF S3 bucket
 *
 * Default is a dry run (everything happens in a transaction that is rolled back).
 * Pass --apply to commit. Use --skip-docs to do the database only, or --docs-only
 * to copy documents only.
 *
 * Source env: .env.wakeelboost-prod   (override with WB_ENV_FILE)
 * Target env: .env.staging            (override with ARAF_ENV_FILE)
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

type Row = Record<string, any>;
type Env = Record<string, string>;

const APPLY = process.argv.includes("--apply");
const SKIP_DOCS = process.argv.includes("--skip-docs");
const DOCS_ONLY = process.argv.includes("--docs-only");
const SKIP_AUDIT = process.argv.includes("--skip-audit");
const SOURCE_ENV_FILE = process.env.WB_ENV_FILE ?? ".env.wakeelboost-prod";
const TARGET_ENV_FILE = process.env.ARAF_ENV_FILE ?? ".env.staging";
const BATCH = 500;

function loadEnv(file: string): Env {
  const p = path.resolve(process.cwd(), file);
  if (!existsSync(p)) throw new Error(`Missing env file ${file}`);
  const out: Env = {};
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function pgClient(raw: string): Client {
  const u = new URL(raw);
  u.search = "";
  return new Client({ connectionString: u.toString(), ssl: { rejectUnauthorized: false } });
}

function requireEnv(env: Env, key: string, file: string): string {
  const v = env[key];
  if (!v) throw new Error(`${file} is missing ${key}`);
  return v;
}

function key32(value: string, name: string): Buffer {
  const b = Buffer.from(value, "base64");
  if (b.length !== 32) throw new Error(`${name} must decode to 32 bytes (got ${b.length})`);
  return b;
}

const wbEnv = loadEnv(SOURCE_ENV_FILE);
const arEnv = loadEnv(TARGET_ENV_FILE);
const wbFieldKey = key32(requireEnv(wbEnv, "FIELD_ENCRYPTION_KEY", SOURCE_ENV_FILE), "WakeelBoost FIELD_ENCRYPTION_KEY");
const wbPreviousFieldKeys = (wbEnv.FIELD_ENCRYPTION_KEYS_PREVIOUS ?? "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => key32(x, "WakeelBoost FIELD_ENCRYPTION_KEYS_PREVIOUS"));
const arFieldKey = key32(requireEnv(arEnv, "FIELD_ENCRYPTION_KEY", TARGET_ENV_FILE), "ARAF FIELD_ENCRYPTION_KEY");
const arHmacKey = key32(requireEnv(arEnv, "APP_HMAC_KEY", TARGET_ENV_FILE), "ARAF APP_HMAC_KEY");

const source = pgClient(requireEnv(wbEnv, "DATABASE_URL", SOURCE_ENV_FILE));
const target = pgClient(requireEnv(arEnv, "DATABASE_URL", TARGET_ENV_FILE));

function decryptSourceField(enc: string): string {
  const [v, iv, tag, ct] = enc.split(":");
  if (v !== "v1") throw new Error(`Unknown field encryption version: ${v}`);
  let last: unknown;
  for (const key of [wbFieldKey, ...wbPreviousFieldKeys]) {
    try {
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
      d.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("Field decryption failed");
}

function encryptTargetField(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", arFieldKey, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function targetHmac(value: string): string {
  return createHmac("sha256", arHmacKey).update(value).digest("hex");
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function mapRole(role: string): string {
  return role === "MERCHANT_HEAD" ? "MERCHANT_OFFICER_HEAD" : role;
}

async function rows(q: Client, sql: string, params?: unknown[]): Promise<Row[]> {
  return (await q.query(sql, params)).rows;
}

async function count(q: Client, sql: string, params?: unknown[]): Promise<number> {
  return (await q.query<{ n: number }>(sql, params)).rows[0].n;
}

const targetColumns = new Map<string, Set<string>>();
async function columnsOf(table: string): Promise<Set<string>> {
  let cols = targetColumns.get(table);
  if (!cols) {
    const r = await rows(
      target,
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [table],
    );
    cols = new Set(r.map((x) => x.column_name));
    targetColumns.set(table, cols);
  }
  return cols;
}

const targetJsonColumns = new Map<string, Set<string>>();
async function jsonColumnsOf(table: string): Promise<Set<string>> {
  let cols = targetJsonColumns.get(table);
  if (!cols) {
    const r = await rows(
      target,
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND data_type IN ('json', 'jsonb')",
      [table],
    );
    cols = new Set(r.map((x) => x.column_name));
    targetJsonColumns.set(table, cols);
  }
  return cols;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function insertRows(table: string, input: Row[]): Promise<number> {
  if (input.length === 0) return 0;
  const cols = await columnsOf(table);
  const jsonCols = await jsonColumnsOf(table);
  const keys = Object.keys(input[0]).filter((k) => cols.has(k) && input[0][k] !== undefined);
  if (keys.length === 0) return 0;
  let inserted = 0;
  for (let i = 0; i < input.length; i += BATCH) {
    const chunk = input.slice(i, i + BATCH);
    const params: unknown[] = [];
    const tuples = chunk.map((r) => {
      const values = keys.map((k) => {
        const value = r[k] ?? null;
        params.push(value !== null && jsonCols.has(k) ? JSON.stringify(value) : value);
        return `$${params.length}`;
      });
      return `(${values.join(",")})`;
    });
    const sql = `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(",")}) VALUES ${tuples.join(",")} ON CONFLICT DO NOTHING`;
    try {
      const res = await target.query(sql, params);
      inserted += res.rowCount ?? 0;
    } catch (e) {
      throw new Error(`insert into ${table} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return inserted;
}

async function updateFromValues(table: string, column: string, values: { id: string; value: string }[]): Promise<number> {
  let updated = 0;
  for (let i = 0; i < values.length; i += BATCH) {
    const chunk = values.slice(i, i + BATCH);
    const params: unknown[] = [];
    const tuples = chunk.map((v) => {
      params.push(v.id, v.value);
      return `($${params.length - 1}::uuid, $${params.length}::uuid)`;
    });
    const res = await target.query(
      `UPDATE ${quoteIdent(table)} t SET ${quoteIdent(column)} = v.value FROM (VALUES ${tuples.join(",")}) AS v(id, value) WHERE t.id = v.id`,
      params,
    );
    updated += res.rowCount ?? 0;
  }
  return updated;
}

function assetCostKobo(items: Row[] | null | undefined): number {
  return (items ?? []).reduce((s, i) => s + Number(i.quantity ?? 0) * Number(i.unitCostKobo ?? 0), 0);
}

function materialDigest(type: string, data: Row | null, bvn: string | null, tin: string | null, directors: { fullName: string; bvn: string }[]): string | null {
  if (!data) return null;
  const p = {
    type,
    customerName: data.customerName ?? "",
    businessName: data.businessName ?? "",
    companyName: data.companyName ?? "",
    registrationNumber: data.registrationNumber ?? "",
    amount: data.requestedAmountKobo ?? null,
    tenor: data.tenorMonths ?? null,
    items: Array.isArray(data.items) ? data.items : [],
    assetCost: assetCostKobo(data.items),
    supplier: data.supplierName ?? "",
    invoiceRef: data.invoiceRef ?? "",
    bvn,
    tin,
    directors: directors.map((x) => [x.fullName, x.bvn]),
  };
  return sha256(JSON.stringify(p));
}

function decisionKind(d: Row): string {
  if (d.action === "REJECT") return "DECLINE";
  if (["RETURN", "REQUEST_INITIATOR", "SEND_FOR_CORRECTION"].includes(d.action)) return "CORRECTION";
  if (d.stage === "BUSINESS_ENDORSEMENT") return "BUSINESS_REVIEW";
  if (["FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW", "CREDIT_CORRECTION"].includes(d.stage)) return "CREDIT";
  if (["INITIATOR_CORRECTION", "OFFER_PREPARATION", "VENDOR_CONFIRMATION"].includes(d.stage)) return "INITIATOR";
  return "OPERATIONAL";
}

function s3Client(env: Env): S3Client {
  return new S3Client({
    region: requireEnv(env, "S3_REGION", "env file"),
    endpoint: requireEnv(env, "S3_ENDPOINT", "env file"),
    forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? "true") !== "false",
    credentials: {
      accessKeyId: requireEnv(env, "AWS_ACCESS_KEY_ID", "env file"),
      secretAccessKey: requireEnv(env, "AWS_SECRET_ACCESS_KEY", "env file"),
    },
  });
}

async function s3Retry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || status === 403) throw e;
      last = e;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function copyDocuments(): Promise<{ copied: number; skipped: number; failed: number; bytes: number }> {
  const srcBucket = requireEnv(wbEnv, "S3_BUCKET", SOURCE_ENV_FILE);
  const dstBucket = requireEnv(arEnv, "S3_BUCKET", TARGET_ENV_FILE);
  const wbS3 = s3Client(wbEnv);
  const arS3 = s3Client(arEnv);
  const docs = await rows(
    source,
    `SELECT id, storage_key, filename, mime_type, sha256, size_bytes
       FROM documents
      WHERE purged_at IS NULL AND scan_status <> 'REJECTED'
      ORDER BY uploaded_at`,
  );
  let copied = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  const failures: string[] = [];
  let done = 0;
  let next = 0;

  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= docs.length) return;
      const d = docs[index];
      try {
        let already = false;
        try {
          const head = await s3Retry(() => arS3.send(new HeadObjectCommand({ Bucket: dstBucket, Key: d.storage_key })));
          already = Number(head.ContentLength ?? -1) === Number(d.size_bytes);
        } catch (e) {
          const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
          if (status !== 404 && status !== 403) throw e;
        }
        if (already) {
          skipped++;
        } else {
          const obj = await s3Retry(() => wbS3.send(new GetObjectCommand({ Bucket: srcBucket, Key: d.storage_key })));
          const body = Buffer.from(await obj.Body!.transformToByteArray());
          if (body.length !== Number(d.size_bytes)) throw new Error(`size differs from database (${body.length} vs ${d.size_bytes})`);
          const digest = sha256(body);
          if (digest !== d.sha256) throw new Error("source checksum differs from the database");
          await s3Retry(() =>
            arS3.send(
              new PutObjectCommand({
                Bucket: dstBucket,
                Key: d.storage_key,
                Body: body,
                ContentType: d.mime_type || "application/octet-stream",
                Metadata: { sha256: digest },
              }),
            ),
          );
          const back = await s3Retry(() => arS3.send(new GetObjectCommand({ Bucket: dstBucket, Key: d.storage_key })));
          const check = Buffer.from(await back.Body!.transformToByteArray());
          if (sha256(check) !== digest) throw new Error("copy read-back checksum differs");
          copied++;
          bytes += body.length;
        }
      } catch (e) {
        failed++;
        if (failures.length < 20) failures.push(`${d.storage_key}: ${e instanceof Error ? e.message : String(e)}`);
      }
      done++;
      if (done % 25 === 0 || done === docs.length) console.log(`  documents ${done}/${docs.length} (copied ${copied}, skipped ${skipped}, failed ${failed})`);
    }
  }

  console.log(`Copying ${docs.length} document(s) from ${srcBucket} to ${dstBucket}...`);
  await Promise.all(Array.from({ length: 8 }, worker));
  if (failures.length) {
    console.error("Document copy failures:");
    for (const f of failures) console.error(`  - ${f}`);
  }
  return { copied, skipped, failed, bytes };
}

async function preflight(): Promise<void> {
  console.log(`Source: ${SOURCE_ENV_FILE}`);
  console.log(`Target: ${TARGET_ENV_FILE}`);
  console.log(`Mode: ${APPLY ? "APPLY (commit)" : "DRY RUN (rollback)"}${SKIP_DOCS ? " | skip documents" : ""}${DOCS_ONLY ? " | documents only" : ""}`);
  const wbTables = ["staff", "role_assignments", "customers", "applications", "application_versions", "application_directors", "tasks", "decisions", "corrections", "credit_assessments", "reminders", "documents", "disbursements", "repayment_instalments", "closure_events", "offer_templates", "audit_events", "bank_directory", "request_ledger"];
  const missing = await rows(
    target,
    `SELECT t FROM unnest($1::text[]) t WHERE NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = t)`,
    [wbTables],
  );
  if (missing.length) throw new Error(`Target is missing tables: ${missing.map((x) => x.t).join(", ")}`);
  const product = await count(target, "SELECT count(*)::int AS n FROM products WHERE code = 'WAKEELBOOST'");
  if (!product) throw new Error("Target has no WAKEELBOOST product row");
  if (!DOCS_ONLY) {
    const samples = await rows(source, "SELECT id, bvn_enc FROM application_versions WHERE bvn_enc IS NOT NULL LIMIT 5");
    let decrypted = 0;
    for (const s of samples) {
      try {
        const plain = decryptSourceField(s.bvn_enc);
        if (/^\d{11}$/.test(plain)) decrypted++;
      } catch {
        /* reported below */
      }
    }
    if (samples.length > 0 && decrypted === 0) {
      throw new Error("WakeelBoost FIELD_ENCRYPTION_KEY could not decrypt any sampled BVN. Check the key before migrating.");
    }
    console.log(`Key check: decrypted ${decrypted}/${samples.length} sampled BVN field(s).`);
  }
}

async function migrateDatabase(): Promise<void> {
  const srcStaff = await rows(source, "SELECT * FROM staff ORDER BY created_at");
  const srcBankDirectory = await rows(source, "SELECT * FROM bank_directory ORDER BY email");
  const srcRoles = await rows(source, "SELECT * FROM role_assignments ORDER BY granted_at");
  const srcCustomers = await rows(source, "SELECT * FROM customers ORDER BY created_at");
  const srcApps = await rows(source, "SELECT * FROM applications ORDER BY created_at");
  const srcVersions = await rows(source, "SELECT * FROM application_versions ORDER BY application_id, version_no");
  const srcDirectors = await rows(source, "SELECT * FROM application_directors ORDER BY version_id, position");
  const srcTasks = await rows(source, "SELECT * FROM tasks ORDER BY seq");
  const srcDecisions = await rows(source, "SELECT * FROM decisions ORDER BY seq");
  const srcCorrections = await rows(source, "SELECT * FROM corrections ORDER BY seq");
  const srcAssessments = await rows(source, "SELECT * FROM credit_assessments ORDER BY created_at");
  const srcReminders = await rows(source, "SELECT * FROM reminders ORDER BY sent_at");
  const srcDocuments = await rows(source, "SELECT * FROM documents ORDER BY uploaded_at");
  const srcDisbursements = await rows(source, "SELECT * FROM disbursements ORDER BY recorded_at");
  const srcInstalments = await rows(source, "SELECT * FROM repayment_instalments ORDER BY application_id, seq");
  const srcClosures = await rows(source, "SELECT * FROM closure_events ORDER BY completed_at");
  const srcTemplates = await rows(source, "SELECT id, applicant_type FROM offer_templates");

  const targetStaff = await rows(target, "SELECT id, email FROM staff");
  const targetByEmail = new Map(targetStaff.map((s) => [s.email, s.id]));
  const staffMap = new Map<string, string>();
  for (const s of srcStaff) staffMap.set(s.id, targetByEmail.get(s.email) ?? s.id);

  const targetTemplates = new Map(
    (await rows(target, "SELECT id, applicant_type FROM offer_templates WHERE status = 'ACTIVE' AND applicant_type IS NOT NULL")).map((t) => [t.applicant_type, t.id]),
  );
  const sourceTemplateType = new Map(srcTemplates.map((t) => [t.id, t.applicant_type]));
  const templateForType = (type: string | null | undefined) => (type ? targetTemplates.get(type) ?? null : null);

  // Identity plaintext for customers, read from the latest version of any application.
  const customerIdentityRows = await rows(
    source,
    `SELECT DISTINCT ON (a.customer_id) a.customer_id, a.applicant_type, v.data, v.bvn_enc
       FROM applications a
       JOIN application_versions v ON v.application_id = a.id
      WHERE a.customer_id IS NOT NULL
      ORDER BY a.customer_id, a.created_at DESC, v.version_no DESC`,
  );
  const customerIdentity = new Map<string, { type: string; identity: string | null }>();
  for (const r of customerIdentityRows) {
    let identity: string | null = null;
    if (r.applicant_type === "LIMITED") {
      const reg = String(r.data?.registrationNumber ?? "").trim().toUpperCase();
      identity = reg ? `RC:${reg}` : null;
    } else if (r.bvn_enc) {
      identity = `BVN:${decryptSourceField(r.bvn_enc)}`;
    }
    customerIdentity.set(r.customer_id, { type: r.applicant_type, identity });
  }

  const identityHashFor = (customerId: string): string | null => {
    const id = customerIdentity.get(customerId)?.identity;
    return id ? targetHmac(id) : null;
  };
  const targetCustomerByHash = new Map(
    (await rows(target, "SELECT id, identity_hash FROM customers WHERE identity_hash IS NOT NULL")).map((c) => [c.identity_hash, c.id]),
  );
  const customerMap = new Map<string, string>();
  for (const c of srcCustomers) {
    const hash = identityHashFor(c.id);
    customerMap.set(c.id, (hash ? targetCustomerByHash.get(hash) : undefined) ?? c.id);
  }

  // App data projection for material digests and originator snapshots.
  const versionsByApp = new Map<string, Row[]>();
  for (const v of srcVersions) {
    const arr = versionsByApp.get(v.application_id) ?? [];
    arr.push(v);
    versionsByApp.set(v.application_id, arr);
  }
  const currentVersionData = new Map<string, Row | null>();
  for (const a of srcApps) {
    const versions = versionsByApp.get(a.id) ?? [];
    const current = versions.find((v) => v.id === a.current_version_id) ?? versions[versions.length - 1] ?? null;
    currentVersionData.set(a.id, current?.data ?? null);
  }

  const spent: string[] = [];
  const note = (table: string, n: number) => spent.push(`${table.padEnd(24)} ${String(n).padStart(6)}`);

  await target.query("BEGIN");
  try {
    if (!APPLY) console.log("\nDRY RUN: writing inside a transaction that will be rolled back.\n");

    // 1. Staff and directory.
    const existingEmails = new Set(targetStaff.map((s) => s.email));
    const newStaff = srcStaff
      .filter((s) => !existingEmails.has(s.email))
      .map((s) => ({ ...s, created_by: null }));
    note("staff", await insertRows("staff", newStaff));
    note("bank_directory", await insertRows("bank_directory", srcBankDirectory));
    const refreshedStaff = await rows(target, "SELECT id, email FROM staff");
    const byEmail = new Map(refreshedStaff.map((s) => [s.email, s.id]));
    for (const s of srcStaff) staffMap.set(s.id, byEmail.get(s.email) ?? s.id);
    const staffRefs = srcStaff.filter((s) => s.created_by).map((s) => ({ id: staffMap.get(s.id)!, value: staffMap.get(s.created_by)! }));
    if (staffRefs.length) await updateFromValues("staff", "created_by", staffRefs);

    // 2. Role assignments (merge, never replace).
    const roleRows = srcRoles.map((r) => ({
      ...r,
      staff_id: staffMap.get(r.staff_id)!,
      role: mapRole(r.role),
      team: null,
      regions: r.region ? [r.region] : [],
      teams: [],
      granted_by: r.granted_by ? staffMap.get(r.granted_by) ?? null : null,
      revoked_by: r.revoked_by ? staffMap.get(r.revoked_by) ?? null : null,
    }));
    note("role_assignments", await insertRows("role_assignments", roleRows));

    // 3. Customers, with the identity hash re-keyed under ARAF's APP_HMAC_KEY.
    const newCustomers = srcCustomers
      .filter((c) => customerMap.get(c.id) === c.id)
      .map((c) => ({ ...c, identity_hash: identityHashFor(c.id) }));
    note("customers", await insertRows("customers", newCustomers));

    // 4. Applications, inserted without the circular current_version/active_correction references.
    // Live already has ARAF-created WakeelBoost cases whose references came from the same WB-<year>-<seq> series,
    // so a legacy case can carry a reference live has used for a different customer. Keep the historical reference
    // when it is free; otherwise suffix it (-L, -L2, ...) so the unique reference index is satisfied and the
    // original stays on the originator snapshot.
    const existingApps = await rows(target, "SELECT id, ref FROM applications");
    const existingAppIds = new Set(existingApps.map((r) => r.id as string));
    const usedRefs = new Set(existingApps.map((r) => r.ref as string | null).filter((r): r is string => Boolean(r)));
    const importedRef = (a: Row): string | null => {
      if (!a.ref) return null;
      if (existingAppIds.has(a.id)) return a.ref;
      if (!usedRefs.has(a.ref)) {
        usedRefs.add(a.ref);
        return a.ref;
      }
      let candidate = `${a.ref}-L`;
      for (let n = 2; usedRefs.has(candidate); n++) candidate = `${a.ref}-L${n}`;
      usedRefs.add(candidate);
      return candidate;
    };
    const appRows = srcApps.map((a) => ({
      ...a,
      ref: importedRef(a),
      initiator_id: staffMap.get(a.initiator_id)!,
      customer_id: a.customer_id ? customerMap.get(a.customer_id) ?? null : null,
      selected_rbe_id: a.selected_rbe_id ? staffMap.get(a.selected_rbe_id) ?? null : null,
      endorser_id: a.endorser_id ? staffMap.get(a.endorser_id) ?? null : null,
      first_reviewer_id: a.first_reviewer_id ? staffMap.get(a.first_reviewer_id) ?? null : null,
      second_reviewer_id: a.second_reviewer_id ? staffMap.get(a.second_reviewer_id) ?? null : null,
      pack_co3_id: a.pack_co3_id ? staffMap.get(a.pack_co3_id) ?? null : null,
      do1_id: a.do1_id ? staffMap.get(a.do1_id) ?? null : null,
      do2_id: a.do2_id ? staffMap.get(a.do2_id) ?? null : null,
      process_completed_by: a.process_completed_by ? staffMap.get(a.process_completed_by) ?? null : null,
      vendor_confirmed_by: a.vendor_confirmed_by ? staffMap.get(a.vendor_confirmed_by) ?? null : null,
      current_version_id: null,
      active_correction_id: null,
      offer_template_id: templateForType(a.applicant_type),
      workflow: "WAKEELBOOST",
      product_code: "WAKEELBOOST",
      product_label: "WakeelBoost",
      approval_policy: "STANDARD",
      customer_profile: null,
      originator: {
        name: srcStaff.find((s) => s.id === a.initiator_id)?.full_name ?? null,
        email: srcStaff.find((s) => s.id === a.initiator_id)?.email ?? null,
        daoCode: currentVersionData.get(a.id)?.daoCode ?? null,
        daoSource: "wakeelboost",
        branchCode: currentVersionData.get(a.id)?.branchCode ?? null,
        branchName: null,
        region: a.region ?? null,
        businessUnit: a.business_unit ?? null,
        capturedAt: a.created_at,
        legacyRef: a.ref ?? null,
      },
    }));
    note("applications", await insertRows("applications", appRows));

    // 4b. Request ledger (the RM daily wallet and retail reporting). Migration 006's one-time backfill ran
    // before these cases existed, so insert the immutable first-submission row for every submitted case.
    const submittedAppIds = srcApps.filter((a) => a.submitted_at).map((a) => a.id);
    if (submittedAppIds.length) {
      const ledgerRes = await target.query(
        `INSERT INTO request_ledger (application_id, initiator_id, initiator_role, submitted_at, lagos_date, requested_amount_kobo, product_code, product_label, customer_name, latest_requested_amount_kobo)
         SELECT a.id, a.initiator_id, a.initiator_role, a.submitted_at, (a.submitted_at AT TIME ZONE 'Africa/Lagos')::date,
                coalesce(v1.requested_amount_kobo, a.requested_amount_kobo), a.product_code, a.product_label, a.customer_name, a.requested_amount_kobo
           FROM applications a
           LEFT JOIN LATERAL (SELECT requested_amount_kobo FROM application_versions v WHERE v.application_id = a.id AND v.submitted_at IS NOT NULL ORDER BY v.version_no LIMIT 1) v1 ON true
          WHERE a.id = ANY($1::uuid[]) AND a.submitted_at IS NOT NULL AND coalesce(v1.requested_amount_kobo, a.requested_amount_kobo) > 0
         ON CONFLICT (application_id) DO NOTHING`,
        [submittedAppIds],
      );
      note("request_ledger", ledgerRes.rowCount ?? 0);
    }

    // 5. Versions (BVN/TIN re-encrypted, ARAF material digest recomputed).
    const versionRows = srcVersions.map((v) => {
      const bvn = v.bvn_enc ? decryptSourceField(v.bvn_enc) : null;
      const tin = v.tin_enc ? decryptSourceField(v.tin_enc) : null;
      const directors = srcDirectors
        .filter((d) => d.version_id === v.id)
        .map((d) => ({ fullName: d.full_name, bvn: decryptSourceField(d.bvn_enc) }));
      return {
        ...v,
        nin_enc: undefined,
        nin_last4: undefined,
        bvn_enc: bvn ? encryptTargetField(bvn) : null,
        tin_enc: tin ? encryptTargetField(tin) : null,
        created_by: staffMap.get(v.created_by)!,
        material_digest: v.material_digest ? materialDigest(srcApps.find((a) => a.id === v.application_id)?.applicant_type ?? "", v.data, bvn, tin, directors) : null,
      };
    });
    note("application_versions", await insertRows("application_versions", versionRows));

    // 6. Directors (BVN re-encrypted; NIN has no ARAF column and is dropped).
    const directorRows = srcDirectors.map((d) => ({
      ...d,
      nin_enc: undefined,
      nin_last4: undefined,
      bvn_enc: encryptTargetField(decryptSourceField(d.bvn_enc)),
    }));
    note("application_directors", await insertRows("application_directors", directorRows));

    // 7. Tasks, decisions, corrections (seq is left to the target sequence).
    const taskRows = srcTasks.map((t) => ({
      ...t,
      seq: undefined,
      application_id: t.application_id,
      assignee_id: t.assignee_id ? staffMap.get(t.assignee_id) ?? null : null,
      completed_by: t.completed_by ? staffMap.get(t.completed_by) ?? null : null,
      version_id: t.version_id ?? null,
    }));
    note("tasks", await insertRows("tasks", taskRows));

    const decisionRows = srcDecisions.map((d) => ({
      ...d,
      seq: undefined,
      actor_id: staffMap.get(d.actor_id)!,
      decision_kind: decisionKind(d),
      version_id: d.version_id ?? null,
      assessment_id: d.assessment_id ?? null,
    }));
    note("decisions", await insertRows("decisions", decisionRows));

    const correctionRows = srcCorrections.map((c) => ({
      ...c,
      seq: undefined,
      parent_id: null,
      from_assignee_id: c.from_assignee_id ? staffMap.get(c.from_assignee_id) ?? null : null,
      requested_by: staffMap.get(c.requested_by)!,
      baseline_version_id: c.baseline_version_id ?? null,
      recipient_id: null,
    }));
    note("corrections", await insertRows("corrections", correctionRows));
    const correctionParents = srcCorrections.filter((c) => c.parent_id).map((c) => ({ id: c.id, value: c.parent_id }));
    if (correctionParents.length) await updateFromValues("corrections", "parent_id", correctionParents);

    // 8. Credit assessments and reminders.
    note(
      "credit_assessments",
      await insertRows(
        "credit_assessments",
        srcAssessments.map((a) => ({
          ...a,
          assessor_id: staffMap.get(a.assessor_id)!,
          pricing_settings_id: null,
        })),
      ),
    );
    note(
      "reminders",
      await insertRows(
        "reminders",
        srcReminders.map((r) => ({
          ...r,
          sent_by: staffMap.get(r.sent_by)!,
        })),
      ),
    );

    // 9. Documents metadata (objects are copied separately).
    const docRows = srcDocuments.map((d) => {
      const app = srcApps.find((a) => a.id === d.application_id);
      const tplType = d.template_id ? sourceTemplateType.get(d.template_id) : null;
      return {
        ...d,
        uploaded_by: d.uploaded_by ? staffMap.get(d.uploaded_by) ?? null : null,
        app_version_id: d.app_version_id ?? null,
        superseded_by: null,
        template_id: templateForType(tplType ?? app?.applicant_type ?? null),
      };
    });
    note("documents", await insertRows("documents", docRows));
    const docSuperseded = srcDocuments.filter((d) => d.superseded_by).map((d) => ({ id: d.id, value: d.superseded_by }));
    if (docSuperseded.length) await updateFromValues("documents", "superseded_by", docSuperseded);

    // 10. Disbursements, repayment schedule and closure events.
    note(
      "disbursements",
      await insertRows(
        "disbursements",
        srcDisbursements.map((d) => ({
          ...d,
          recorded_by: staffMap.get(d.recorded_by)!,
        })),
      ),
    );
    note("repayment_instalments", await insertRows("repayment_instalments", srcInstalments));
    note(
      "closure_events",
      await insertRows(
        "closure_events",
        srcClosures.map((c) => ({
          ...c,
          completed_by: staffMap.get(c.completed_by)!,
          outbox_id: null,
        })),
      ),
    );

    // 11. Restore circular references.
    const currentVersions = srcApps.filter((a) => a.current_version_id).map((a) => ({ id: a.id, value: a.current_version_id }));
    if (currentVersions.length) await updateFromValues("applications", "current_version_id", currentVersions);
    const activeCorrections = srcApps.filter((a) => a.active_correction_id).map((a) => ({ id: a.id, value: a.active_correction_id }));
    if (activeCorrections.length) await updateFromValues("applications", "active_correction_id", activeCorrections);

    // 12. Audit trail. Target ids are fresh (source ids can collide with staging); the source id is kept in details.
    if (!SKIP_AUDIT) {
      const existingAudit = new Set(
        (await rows(target, "SELECT (details->>'wbAuditId')::bigint AS id FROM audit_events WHERE details ? 'wbAuditId'")).map((r) => String(r.id)),
      );
      const srcAudit = await rows(source, "SELECT * FROM audit_events ORDER BY occurred_at, id");
      const auditRows = srcAudit
        .filter((e) => !existingAudit.has(String(e.id)))
        .map((e) => {
          const details = typeof e.details === "object" && e.details !== null ? { ...e.details, wbAuditId: e.id } : { wbAuditId: e.id };
          return {
            ...e,
            id: undefined,
            actor_id: e.actor_id ? staffMap.get(e.actor_id) ?? null : null,
            application_id: e.application_id ?? null,
            customer_id: e.customer_id ? customerMap.get(e.customer_id) ?? null : null,
            assignment_from: e.assignment_from ? staffMap.get(e.assignment_from) ?? null : null,
            assignment_to: e.assignment_to ? staffMap.get(e.assignment_to) ?? null : null,
            document_id: e.document_id ?? null,
            details,
          };
        });
      note("audit_events", await insertRows("audit_events", auditRows));
    }

    console.log("\nDatabase rows inserted:");
    for (const line of spent) console.log(`  ${line}`);

    if (APPLY) {
      await target.query("COMMIT");
      console.log("\nCommitted to ARAF staging.");
    } else {
      await target.query("ROLLBACK");
      console.log("\nDry run complete; transaction rolled back.");
    }
  } catch (e) {
    await target.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

async function main(): Promise<void> {
  await source.connect();
  await target.connect();
  try {
    await preflight();

    if (!SKIP_DOCS) {
      const docs = await rows(
        source,
        "SELECT count(*)::int AS n, coalesce(sum(size_bytes),0)::bigint AS bytes FROM documents WHERE purged_at IS NULL AND scan_status <> 'REJECTED'",
      );
      console.log(`Documents to copy: ${docs[0].n} (${Number(docs[0].bytes).toLocaleString()} bytes)`);
      if (APPLY) {
        const result = await copyDocuments();
        console.log(`Document copy: ${result.copied} copied, ${result.skipped} already present, ${result.failed} failed.`);
        if (result.failed > 0) throw new Error("Some documents could not be copied; database migration was not run. Fix the failures and re-run.");
      }
    }

    if (!DOCS_ONLY) await migrateDatabase();
  } finally {
    await source.end().catch(() => undefined);
    await target.end().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error("\nMIGRATION FAILED:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
