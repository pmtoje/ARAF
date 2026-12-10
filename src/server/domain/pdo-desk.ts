/**
 * Pre-disbursement Officer desk (Dec 2026), two-level retail disbursement. One role, two jobs:
 *
 *   Before Disbursement Officer 1 (PRE_DISBURSEMENT_REVIEW): after Credit Officer 3 forwards the signed pack, the PDO
 *     confirms the invoice with the vendor and logs the facility on CRMS, then sends it to DO1.
 *       Invoice: under N20m, call the vendor; N20m to N50m, call and email; an onboarded vendor that is active and
 *       verified needs no call (recorded as not required).
 *   After Disbursement Officer 2 approves the initial disbursement (PDO_REVIEW): the RM provides the asset delivery
 *     form and transaction receipt; the PDO uploads and verifies them before the final booking. The RM's documents are
 *     due 2 hours after disbursement, or by 9:00 am the next business day when disbursed at or after 5:00 pm (Lagos).
 *
 * The PDO replaces Credit Officer 3's pack review (and its separate evidence of insurance) and the Invoice Confirmation
 * Officer's check for these requests. Officers never see how work was routed to them; routing stays with the Super Admin.
 */
import type { Db, Tx } from "../db";
import { withTx } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { conflict, forbidden, gate, invalid } from "../errors";
import { formatKobo } from "../money";
import { fromLagos, lagosParts } from "../time";
import { enqueueEmail } from "../notify/outbox";
import { caseLink, simpleEmail } from "../notify/templates";
import { PLATFORM_NAME } from "../brand";
import { notify } from "./notifications";
import { chooseAssignee, type AppRow } from "./assignment";
import { bankHolidays, isBusinessDay, processingDay } from "./cutoff";
import { approvedRetailAssessment } from "./retail";
import { currentCleanDocuments } from "./documents";
import { completeTask, createCorrection, lockApp, moveTo, recordDecision, type TaskRow } from "./workflow";
import type { AffordabilityInput } from "./affordability";

export const CALL_AND_EMAIL_FROM_KOBO = 20_000_000 * 100; // N20m

export type InvoiceMethod = "CALL" | "CALL_AND_EMAIL" | "NOT_REQUIRED";
export interface PreStep {
  key: "PACK" | "INSURANCE" | "INVOICE" | "CRMS";
  label: string;
  done: boolean;
  note: string;
}

/** The approved principal (falls back to the requested amount before credit terms exist). */
export async function approvedAmount(q: Db, app: Pick<AppRow, "id"> & { requested_amount_kobo?: string | number | null }): Promise<number> {
  const a = await approvedRetailAssessment(q, app.id);
  if (a) return Number((a.inputs as AffordabilityInput).principalKobo);
  return Number(app.requested_amount_kobo ?? 0);
}

/** How the invoice must be confirmed for this request. */
export async function invoiceMethod(q: Db, app: AppRow): Promise<{ method: InvoiceMethod; label: string }> {
  const snap = (await q.query<{ v: { vendorId?: string } | null }>("SELECT data->'beneficiarySnapshot' AS v FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0]?.v;
  if (snap?.vendorId) {
    const v = (await q.query<{ status: string; verification_status: string }>("SELECT status, verification_status FROM vendors WHERE id = $1", [snap.vendorId])).rows[0];
    if (v?.status === "ACTIVE" && v.verification_status === "VERIFIED") return { method: "NOT_REQUIRED", label: "Not needed: the vendor is onboarded, active and verified" };
  }
  const amount = await approvedAmount(q, app);
  return amount >= CALL_AND_EMAIL_FROM_KOBO
    ? { method: "CALL_AND_EMAIL", label: "₦20m to ₦50m: call and email the vendor" }
    : { method: "CALL", label: "Under ₦20m: call the vendor" };
}

interface CheckRow {
  item: "INVOICE_CONFIRMED" | "CRMS_LOGGED";
  method: string;
  remarks: string | null;
  recorded_at: Date;
}
export async function liveChecks(q: Db, appId: string): Promise<CheckRow[]> {
  return (await q.query<CheckRow>("SELECT item, method, remarks, recorded_at FROM pre_disbursement_checks WHERE application_id = $1 AND voided_at IS NULL", [appId])).rows;
}

const time = (d: Date) => {
  const p = lagosParts(d);
  return `${((p.hour + 11) % 12) + 1}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "am" : "pm"}`;
};

/** What is done and left before Disbursement Officer 1 can start. */
export async function preSteps(q: Db, app: AppRow): Promise<PreStep[]> {
  const checks = await liveChecks(q, app.id);
  const inv = checks.find((c) => c.item === "INVOICE_CONFIRMED");
  const crms = checks.find((c) => c.item === "CRMS_LOGGED");
  const how = await invoiceMethod(q, app);
  const insurance = (await currentCleanDocuments(q, app.id)).some((d) => d.category === "INSURANCE_EVIDENCE" && d.uploaded_role === "PRE_DISBURSEMENT_OFFICER");
  return [
    { key: "PACK", label: "Signed offer pack", done: true, note: app.pack_co3_id ? "Reviewed and forwarded by Credit Officer 3" : "Submitted complete by the RM: review it before sending on" },
    // Credit Officer 3 used to hold separate evidence of insurance; the PDO now does (older requests already have it).
    { key: "INSURANCE", label: "Evidence of insurance", done: insurance || !!app.pack_co3_id, note: insurance ? "Uploaded" : app.pack_co3_id ? "Held by Credit Officer 3" : "Upload separate evidence of insurance" },
    {
      key: "INVOICE",
      label: "Invoice confirmed with the vendor",
      done: !!inv || how.method === "NOT_REQUIRED",
      note: inv ? `${inv.method === "CALL_AND_EMAIL" ? "Called and emailed" : inv.method === "CALL" ? "Called" : "Not needed"} · ${time(inv.recorded_at)}` : how.label,
    },
    { key: "CRMS", label: "Logged on CRMS", done: !!crms, note: crms ? `Recorded ${time(crms.recorded_at)}` : "Upload the CRMS evidence, then record it" },
  ];
}

async function openTaskFor(tx: Tx, appId: string, stage: string, staffId: string): Promise<TaskRow> {
  const t = (await tx.query<TaskRow>("SELECT * FROM tasks WHERE application_id = $1 AND status = 'OPEN' FOR UPDATE", [appId])).rows[0];
  if (!t || t.stage !== stage) throw conflict("This request is not at this step any more. Refresh the page.");
  if (t.assignee_id !== staffId) throw forbidden("This request is not assigned to you.");
  return t;
}

/** PDO: record how the invoice was confirmed (call, or call and email for N20m and above). */
export async function recordInvoiceConfirmation(ctx: Ctx, appId: string, p: { remarks: string; emailed: boolean }) {
  const me = ctx.actor?.staffId;
  if (!me) throw forbidden();
  return withTx(async (tx) => {
    await openTaskFor(tx, appId, "PRE_DISBURSEMENT_REVIEW", me);
    const app = await lockApp(tx, appId);
    const how = await invoiceMethod(tx, app);
    if (how.method === "NOT_REQUIRED") throw conflict("No call is needed: the vendor is onboarded, active and verified.");
    const remarks = (p.remarks ?? "").trim();
    if (remarks.length < 10) throw invalid("Say who you spoke to and what they confirmed (at least 10 characters).", { remarks: "Required." });
    if (how.method === "CALL_AND_EMAIL" && !p.emailed) throw invalid("For ₦20m and above, also email the vendor and confirm their reply.", { emailed: "Confirm the email." });
    if ((await liveChecks(tx, appId)).some((c) => c.item === "INVOICE_CONFIRMED")) throw conflict("The invoice confirmation is already recorded.");
    await tx.query("INSERT INTO pre_disbursement_checks (application_id, item, method, remarks, recorded_by, recorded_at) VALUES ($1,'INVOICE_CONFIRMED',$2,$3,$4,$5)", [appId, how.method, remarks, me, ctx.now]);
    await audit(tx, ctx, { action: "PDO_INVOICE_CONFIRMED", applicationId: appId, stage: "PRE_DISBURSEMENT_REVIEW", reason: remarks, details: { method: how.method } });
  });
}

/** PDO: record that the facility is logged on CRMS (evidence uploaded first). */
export async function recordCrms(ctx: Ctx, appId: string) {
  const me = ctx.actor?.staffId;
  if (!me) throw forbidden();
  return withTx(async (tx) => {
    await openTaskFor(tx, appId, "PRE_DISBURSEMENT_REVIEW", me);
    const ev = (await currentCleanDocuments(tx, appId)).filter((d) => d.category === "CRMS_EVIDENCE");
    if (!ev.length) throw gate("Upload the CRMS evidence on the request first.");
    if ((await liveChecks(tx, appId)).some((c) => c.item === "CRMS_LOGGED")) throw conflict("CRMS is already recorded.");
    await tx.query("INSERT INTO pre_disbursement_checks (application_id, item, method, evidence_document_ids, recorded_by, recorded_at) VALUES ($1,'CRMS_LOGGED','EVIDENCE',$2,$3,$4)", [appId, ev.map((d) => d.id), me, ctx.now]);
    await audit(tx, ctx, { action: "PDO_CRMS_LOGGED", applicationId: appId, stage: "PRE_DISBURSEMENT_REVIEW", details: { evidence: ev.map((d) => ({ id: d.id, version: d.version_no })) } });
  });
}

/** Has the PDO logged CRMS on this request (so Disbursement Officer 1 does not attest it again)? */
export async function crmsRecordedByPdo(q: Db, appId: string): Promise<boolean> {
  return (await liveChecks(q, appId)).some((c) => c.item === "CRMS_LOGGED");
}

/** The RM submitted the signed pack (or Credit Officer 3 forwarded an older one): it goes to the PDO. */
export async function enterPreDisbursement(tx: Tx, ctx: Ctx, app: AppRow): Promise<string> {
  const chosen = await chooseAssignee(tx, app, "PRE_DISBURSEMENT_REVIEW");
  if (chosen.staffId) {
    app.pdo_id = chosen.staffId;
    await tx.query("UPDATE applications SET pdo_id = $2 WHERE id = $1", [app.id, chosen.staffId]);
  }
  await moveTo(tx, ctx, app, "PRE_DISBURSEMENT_REVIEW", chosen);
  return "Pack sent to the Pre-disbursement Officer.";
}

/** PDO decision on the pre-disbursement step: send to DO1 (all steps done) or return the pack to the RM. */
export async function decidePreDisbursement(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, action: string, reason: string | null): Promise<string> {
  if (action === "RETURN") {
    await tx.query("UPDATE pre_disbursement_checks SET voided_at = $2, voided_reason = $3 WHERE application_id = $1 AND voided_at IS NULL", [app.id, ctx.now, `Returned to the RM: ${reason}`]);
    await createCorrection(tx, ctx, app, task, "OFFER_PREPARATION", reason!, null);
    await recordDecision(tx, ctx, app, task, "RETURN", reason);
    await completeTask(tx, ctx, task, "RETURN");
    const chosen = await chooseAssignee(tx, app, "OFFER_PREPARATION");
    await moveTo(tx, ctx, app, "OFFER_PREPARATION", chosen, reason ?? undefined);
    return "Returned to the RM for correction.";
  }
  const steps = await preSteps(tx, app);
  const open = steps.filter((s) => !s.done);
  if (open.length) throw gate(`Finish these first: ${open.map((s) => s.label.toLowerCase()).join("; ")}.`);
  const how = await invoiceMethod(tx, app);
  if (how.method === "NOT_REQUIRED" && !(await liveChecks(tx, app.id)).some((c) => c.item === "INVOICE_CONFIRMED")) {
    await tx.query("INSERT INTO pre_disbursement_checks (application_id, item, method, remarks, recorded_by, recorded_at) VALUES ($1,'INVOICE_CONFIRMED','NOT_REQUIRED',$2,$3,$4)", [app.id, how.label, ctx.actor!.staffId, ctx.now]);
  }
  await recordDecision(tx, ctx, app, task, "CLEAR_PACK", reason);
  await completeTask(tx, ctx, task, "CLEAR_PACK");
  await audit(tx, ctx, { action: "PDO_PACK_CLEARED", applicationId: app.id, stage: task.stage, reason, details: { invoice: how.method } });
  const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_CHECK", { preferred: app.do1_id });
  app.do1_id = chosen.staffId;
  await moveTo(tx, ctx, app, "DISBURSEMENT_CHECK", chosen);
  return "Sent to Disbursement Officer 1.";
}

// ------------------------------------------------------------------ after the initial disbursement

/**
 * RM documents due: 2 hours after disbursement on a business day before 5:00 pm; otherwise (5:00 pm or later, a weekend
 * or a declared public holiday) by 9:00 am on the next business day (Lagos).
 */
export function docsDueAt(disbursedAt: Date, holidays: readonly string[] = []): Date {
  const p = lagosParts(disbursedAt);
  if (isBusinessDay(p.year, p.month, p.day, holidays) && p.hour < 17) return new Date(disbursedAt.getTime() + 2 * 3_600_000);
  const day = processingDay(disbursedAt, "17:00", holidays).date;
  const [y, m, d] = day.split("-").map(Number);
  return fromLagos(y, m, d, 9, 0);
}

export const dueLabel = (due: Date, now: Date) => {
  const today = lagosParts(now), p = lagosParts(due);
  const same = today.year === p.year && today.month === p.month && today.day === p.day;
  return `${same ? "" : `${p.day}/${p.month} `}${time(due)}`;
};

/** DO2 approved the initial disbursement: straight to the PDO; the RM is asked for the documents with a due time. */
export async function enterPostDisbursement(tx: Tx, ctx: Ctx, app: AppRow, summary: string[]): Promise<{ assigned: boolean; due: Date }> {
  const due = docsDueAt(ctx.now, await bankHolidays(tx));
  await tx.query("UPDATE applications SET post_docs_due_at = $2 WHERE id = $1", [app.id, due]);
  const chosen = await chooseAssignee(tx, app, "PDO_REVIEW");
  if (chosen.staffId) {
    app.pdo_id = chosen.staffId;
    await tx.query("UPDATE applications SET pdo_id = $2 WHERE id = $1", [app.id, chosen.staffId]);
  }
  await moveTo(tx, ctx, app, "PDO_REVIEW", chosen, "Initial disbursement completed. Upload the asset delivery form and transaction receipt the RM provides, then verify.");
  await askRm(tx, ctx, app, due, summary, `post-disb-required:${app.id}`);
  return { assigned: !!chosen.staffId, due };
}

async function askRm(tx: Tx, ctx: Ctx, app: AppRow, due: Date, summary: string[], dedupe: string) {
  const rm = app.initiator_id;
  const lines = [...summary, `Provide the asset delivery form and the transaction receipt to the Pre-disbursement Officer by ${dueLabel(due, ctx.now)}.`, "The facility is not booked until both are verified."];
  await notify(tx, ctx.now, { recipientId: rm, kind: "POST_DISBURSEMENT_REQUIRED", title: `${app.ref}: asset delivery form and transaction receipt needed`, body: lines.join(" "), applicationId: app.id, link: `/requests/${app.id}`, dedupeKey: dedupe });
  const email = (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [rm])).rows[0]?.email;
  if (email)
    await enqueueEmail(tx, ctx.now, {
      kind: "POST_DISBURSEMENT_REQUIRED",
      dedupeKey: dedupe,
      applicationId: app.id,
      to: [email],
      subject: `${PLATFORM_NAME} ${app.ref}: asset delivery form and transaction receipt needed by ${dueLabel(due, ctx.now)}`,
      text: simpleEmail([...lines, "", `Open the request: ${caseLink(app.id)}`]),
    });
}

/** PDO: email the RM again for the outstanding documents (at most once every 30 minutes per request). */
export async function remindRmForDocuments(ctx: Ctx, appId: string): Promise<string> {
  const me = ctx.actor?.staffId;
  if (!me) throw forbidden();
  return withTx(async (tx) => {
    await openTaskFor(tx, appId, "PDO_REVIEW", me);
    const app = await lockApp(tx, appId);
    const recent = await tx.query("SELECT 1 FROM audit_events WHERE application_id = $1 AND action = 'RM_DOCUMENTS_REMINDED' AND occurred_at > $2", [appId, new Date(ctx.now.getTime() - 30 * 60_000)]);
    if (recent.rowCount) throw conflict("The RM was reminded less than 30 minutes ago.");
    const docs = await currentCleanDocuments(tx, appId);
    const missing = (["ASSET_DELIVERY_FORM", "TRANSACTION_RECEIPT"] as const).filter((c) => !docs.some((d) => d.category === c));
    if (!missing.length) throw conflict("Both documents are already on the request.");
    const due = app.post_docs_due_at ? new Date(app.post_docs_due_at) : docsDueAt(ctx.now, await bankHolidays(tx));
    const late = due.getTime() < ctx.now.getTime();
    await askRm(tx, ctx, app, due, [`Reminder for ${app.customer_name ?? "the customer"} (${app.ref}).`, late ? "These documents are overdue." : ""].filter(Boolean), `post-disb-remind:${appId}:${ctx.now.getTime()}`);
    await audit(tx, ctx, { action: "RM_DOCUMENTS_REMINDED", applicationId: appId, stage: "PDO_REVIEW", details: { missing, due: due.toISOString(), overdue: late } });
    return "The RM has been emailed.";
  });
}

export { formatKobo };
