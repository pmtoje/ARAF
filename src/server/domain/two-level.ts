/**
 * Two-level disbursement (Dec 2026), retail products only. WakeelBoost keeps its process.
 *
 *   Level 1  Disbursement Officer 1 initiates the initial disbursement (Core Banking deal number, ledger account);
 *            Disbursement Officer 2 approves it with the transaction reference, value date and confirmation evidence.
 *            Only then is the disbursement recorded; the request goes straight to the Pre-disbursement Officer.
 *   Level 2  The RM provides the asset delivery form and the transaction receipt (due 2 hours after disbursement, or
 *            9:00 am the next business day after 5:00 pm); the Pre-disbursement Officer uploads and verifies them -> Disbursement Officer 1 initiates the final booking -> Disbursement Officer 2
 *            approves it with evidence. Only then is the facility booked (status active, schedule in force).
 *
 * Maker-checker is by person, at both levels, in the database (disbursement_legs) as well as here. ARAF never
 * executes or confirms a transaction itself: it records the references and evidence the officers provide.
 * Final booking never creates a second disbursement; an operational return never touches the credit approval.
 */
import type { Tx } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { conflict, forbidden, gate, invalid } from "../errors";
import { formatKobo } from "../money";
import { isValidDateString, lagosDate } from "../time";
import { enqueueEmail } from "../notify/outbox";
import { caseLink, simpleEmail } from "../notify/templates";
import { completedReceipt } from "../notify/completed-receipt";
import { config } from "../config";
import { EMAIL_RE } from "./retail-data";
import { PLATFORM_NAME } from "../brand";
import { notify } from "./notifications";
import { chooseAssignee, type AppRow } from "./assignment";
import { computeAffordability, type AffordabilityInput, type AssessmentRules } from "./affordability";
import { configById } from "./products";
import { approvedRetailAssessment } from "./retail";
import { beneficiaryRevalidation, scheduleForMethod } from "./retail-ops";
import { currentCleanDocuments } from "./documents";
import { dueLabel, enterPostDisbursement } from "./pdo-desk";
import { completeTask, createCorrection, moveTo, recordBookingDetails, recordDecision, resolveCorrection, staffEmail, validateBookingDetails, type TaskActionInput, type TaskRow } from "./workflow";

const REF = /^[A-Za-z0-9\-/_.]{4,64}$/;

export interface LegRow {
  id: string;
  application_id: string;
  level: 1 | 2;
  status: "INITIATED" | "APPROVED" | "RETURNED";
  amount_kobo: string;
  deal_number: string | null;
  initiation_ref: string | null;
  ledger_account: string | null;
  booking: Record<string, unknown> | null;
  initiator_remarks: string | null;
  initiated_by: string;
  initiated_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  transaction_ref: string | null;
  value_date: string | null;
  evidence_document_ids: string[];
  returned_reason: string | null;
}

/** Is the two-level flow switched on (Super Admin setting; on by default)? */
export async function twoLevelEnabled(tx: import("../db").Db): Promise<boolean> {
  const r = (await tx.query<{ on: boolean }>("SELECT two_level_enabled AS on FROM disbursement_settings WHERE id = 1")).rows[0];
  return r?.on ?? true;
}

/** Mark a retail request for the two-level flow when its signed pack is submitted (or, for older requests, when it first reaches Disbursement Officer 1). */
export async function adoptTwoLevel(tx: Tx, app: AppRow): Promise<void> {
  if (app.workflow !== "RETAIL" || app.disbursement_flow) return;
  if (!(await twoLevelEnabled(tx))) return;
  app.disbursement_flow = "TWO_LEVEL";
  await tx.query("UPDATE applications SET disbursement_flow = 'TWO_LEVEL' WHERE id = $1", [app.id]);
}

async function leg(tx: Tx, appId: string, level: 1 | 2, statuses: LegRow["status"][]): Promise<LegRow | null> {
  return (await tx.query<LegRow>("SELECT *, to_char(value_date, 'YYYY-MM-DD') AS value_date FROM disbursement_legs WHERE application_id = $1 AND level = $2 AND status = ANY($3::text[]) ORDER BY initiated_at DESC LIMIT 1 FOR UPDATE", [appId, level, statuses])).rows[0] ?? null;
}

async function approvedPrincipal(tx: Tx, app: AppRow): Promise<number> {
  const a = await approvedRetailAssessment(tx, app.id);
  if (!a) throw gate("No approved credit terms are on record for this request.");
  return Number((a.inputs as AffordabilityInput).principalKobo);
}

/** Clean evidence of a category uploaded after a point in time (the leg's initiation). */
async function evidenceSince(tx: Tx, appId: string, category: string, since: Date): Promise<string[]> {
  return (await currentCleanDocuments(tx, appId)).filter((d) => d.category === category && new Date(d.uploaded_at) >= new Date(since)).map((d) => d.id);
}

/** In-app notification plus email, deduplicated by key (retried workflow events never notify twice). */
async function tell(tx: Tx, ctx: Ctx, app: AppRow, staffId: string | null, kind: string, title: string, lines: string[], dedupe: string) {
  if (!staffId) return;
  await notify(tx, ctx.now, { recipientId: staffId, kind, title: `${app.ref}: ${title}`, body: lines.filter(Boolean).join(" "), applicationId: app.id, link: `/requests/${app.id}`, dedupeKey: dedupe });
  const email = await staffEmail(tx, staffId);
  if (email)
    await enqueueEmail(tx, ctx.now, {
      kind,
      dedupeKey: dedupe,
      applicationId: app.id,
      to: [email],
      subject: `${PLATFORM_NAME} ${app.ref}: ${title}`,
      text: simpleEmail([...lines, "", `Open the request: ${caseLink(app.id)}`]),
    });
}

const who = (c: { staffId: string | null; pool: { staff_id: string; full_name: string }[] }, fallback: string) => c.pool.find((p) => p.staff_id === c.staffId)?.full_name ?? fallback;

// ------------------------------------------------------------------ Level 1

export interface Initiation {
  dealNumber: string;
  initiationRef: string | null;
  ledgerAccount: string;
  amountKobo: number;
  remarks: string | null;
}

/** Disbursement Officer 1: what must be recorded to initiate the initial disbursement (checked before any change). */
export async function checkInitiation(tx: Tx, app: AppRow, input: TaskActionInput): Promise<Initiation> {
  const d = input.disbursement ?? {};
  const errors: Record<string, string> = {};
  const deal = (d.dealNumber ?? "").trim();
  const ledger = (d.ledgerAccount ?? "").trim();
  const ref = (d.initiationRef ?? "").trim();
  if (!REF.test(deal)) errors.dealNumber = "Enter the Core Banking deal number (4–64 letters, digits or - / _ .).";
  if (ref && !REF.test(ref)) errors.initiationRef = "Use 4–64 letters, digits or - / _ .";
  if (!/^[A-Za-z0-9\-/ ]{4,40}$/.test(ledger)) errors.ledgerAccount = "Enter the disbursement ledger account.";
  const principal = await approvedPrincipal(tx, app);
  const amount = d.amountKobo ?? principal;
  if (amount !== principal) errors.disbursedAmount = `The initial disbursement must equal the approved amount (${formatKobo(principal)}).`;
  if (Object.keys(errors).length) throw invalid("Check the initial disbursement details.", errors);
  if (await leg(tx, app.id, 1, ["INITIATED", "APPROVED"])) throw conflict("The initial disbursement has already been initiated for this request.");
  const dup = await tx.query("SELECT 1 FROM disbursement_legs WHERE deal_number = $1 AND status <> 'RETURNED'", [deal]);
  if (dup.rowCount) throw conflict("This Core Banking deal number is already recorded on another disbursement.");
  const ben = await beneficiaryRevalidation(tx, app, new Date());
  if (ben.length) throw gate(`Beneficiary revalidation required: ${ben.join(" ")}`);
  return { dealNumber: deal, initiationRef: ref || null, ledgerAccount: ledger, amountKobo: amount, remarks: (d.remarks ?? "").trim() || null };
}

/** After Disbursement Officer 1's checks pass (task completed by the caller): record the initiation, route to DO2. */
export async function startLevelOne(tx: Tx, ctx: Ctx, app: AppRow, i: Initiation): Promise<string> {
  await tx.query(
    `INSERT INTO disbursement_legs (application_id, level, status, amount_kobo, deal_number, initiation_ref, ledger_account, initiator_remarks, initiated_by, initiated_at)
     VALUES ($1, 1, 'INITIATED', $2, $3, $4, $5, $6, $7, $8)`,
    [app.id, i.amountKobo, i.dealNumber, i.initiationRef, i.ledgerAccount, i.remarks, ctx.actor!.staffId, ctx.now],
  );
  app.do1_id = ctx.actor!.staffId;
  await audit(tx, ctx, { action: "INITIAL_DISBURSEMENT_INITIATED", applicationId: app.id, stage: "DISBURSEMENT_CHECK", details: { dealNumber: i.dealNumber, initiationRef: i.initiationRef, ledgerAccount: i.ledgerAccount, amountKobo: i.amountKobo } });
  const chosen = await chooseAssignee(tx, app, "INITIAL_DISBURSEMENT_APPROVAL", { preferred: app.do2_id });
  app.do2_id = chosen.staffId;
  await moveTo(tx, ctx, app, "INITIAL_DISBURSEMENT_APPROVAL", chosen, `Initial disbursement initiated: deal ${i.dealNumber}, ${formatKobo(i.amountKobo)}.`);
  return `Initial disbursement initiated (deal ${i.dealNumber}). With ${who(chosen, "the assignment exception queue")} for approval.`;
}

/** Disbursement Officer 2: approve the initial disbursement (with confirmation) or return it to Disbursement Officer 1. */
export async function decideLevelOne(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  const l = await leg(tx, app.id, 1, ["INITIATED"]);
  if (!l) throw conflict("There is no initiated disbursement waiting for approval on this request.");
  if (l.initiated_by === ctx.actor!.staffId) throw forbidden("You initiated this disbursement, so you cannot approve or return it. It needs a different Disbursement Officer 2.");
  if (input.action === "RETURN") {
    await tx.query("UPDATE disbursement_legs SET status = 'RETURNED', returned_by = $2, returned_at = $3, returned_reason = $4 WHERE id = $1", [l.id, ctx.actor!.staffId, ctx.now, reason]);
    await recordDecision(tx, ctx, app, task, "RETURN", reason);
    await completeTask(tx, ctx, task, "RETURN");
    await audit(tx, ctx, { action: "INITIAL_DISBURSEMENT_RETURNED", applicationId: app.id, stage: task.stage, reason, details: { legId: l.id, dealNumber: l.deal_number } });
    const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_CHECK", { preferred: l.initiated_by });
    app.do1_id = chosen.staffId;
    await moveTo(tx, ctx, app, "DISBURSEMENT_CHECK", chosen, `Initial disbursement returned for rework: ${reason}`);
    return "Returned to Disbursement Officer 1 for rework. Nothing has been recorded as disbursed.";
  }
  const d = input.disbursement ?? {};
  const errors: Record<string, string> = {};
  const txRef = (d.transactionRef ?? "").trim();
  if (!REF.test(txRef)) errors.transactionRef = "Enter the Core Banking transaction reference (4–64 letters, digits or - / _ .).";
  if (!isValidDateString(d.valueDate ?? "") || (d.valueDate ?? "") > lagosDate(ctx.now)) errors.valueDate = "Enter the value date (today or earlier).";
  if (Object.keys(errors).length) throw invalid("Record the transaction confirmation from Core Banking.", errors);
  const evidence = await evidenceSince(tx, app.id, "INITIAL_DISBURSEMENT_EVIDENCE", l.initiated_at);
  if (!evidence.length) throw gate("Upload the Core Banking confirmation of the disbursement (Initial disbursement confirmation) before approving.");
  const dupRef = await tx.query("SELECT 1 FROM disbursements WHERE transaction_ref = $1", [txRef]);
  if (dupRef.rowCount) throw conflict("This transaction reference is already recorded on another disbursement. If the transaction may have gone through, flag it for reconciliation; do not initiate another.");
  const principal = await approvedPrincipal(tx, app);
  const ins = await tx.query(
    `INSERT INTO disbursements (application_id, amount_kobo, approved_amount_kobo, disbursed_on, transaction_ref, recorded_by, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (application_id) DO NOTHING RETURNING id`,
    [app.id, Number(l.amount_kobo), principal, d.valueDate, txRef, ctx.actor!.staffId, ctx.now],
  );
  if (!ins.rowCount) throw conflict("An initial disbursement is already recorded for this request. It is never recorded twice.");
  await tx.query("UPDATE disbursement_legs SET status = 'APPROVED', approved_by = $2, approved_at = $3, transaction_ref = $4, value_date = $5, evidence_document_ids = $6, approver_remarks = $7 WHERE id = $1", [
    l.id, ctx.actor!.staffId, ctx.now, txRef, d.valueDate, evidence, (d.remarks ?? reason ?? "").trim() || null,
  ]);
  await tx.query("UPDATE applications SET disbursed_at = $2 WHERE id = $1", [app.id, ctx.now]);
  await recordDecision(tx, ctx, app, task, "APPROVE_DISBURSEMENT", reason);
  await completeTask(tx, ctx, task, "APPROVE_DISBURSEMENT", { transactionRef: txRef, valueDate: d.valueDate, evidence });
  await audit(tx, ctx, { action: "INITIAL_DISBURSEMENT_COMPLETED", applicationId: app.id, stage: task.stage, details: { legId: l.id, dealNumber: l.deal_number, transactionRef: txRef, valueDate: d.valueDate, amountKobo: Number(l.amount_kobo), evidence } });
  // Straight to the Pre-disbursement Officer; the RM provides the documents, the PDO uploads and verifies them.
  const post = await enterPostDisbursement(tx, ctx, app, [
    `Facility ${app.ref} for ${app.customer_name ?? "the customer"} (${app.product_label ?? "retail"}).`,
    `Initially disbursed ${formatKobo(Number(l.amount_kobo))} on ${d.valueDate} (transaction ${txRef}).`,
  ]);
  return `Initial disbursement approved and recorded (${formatKobo(Number(l.amount_kobo))}, transaction ${txRef}). The RM has been asked for the asset delivery form and transaction receipt by ${dueLabel(post.due, ctx.now)}.`;
}

// ------------------------------------------------------------------ Level 2: RM documents and PDO review

export const POST_DISBURSEMENT_DOCS = ["ASSET_DELIVERY_FORM", "TRANSACTION_RECEIPT"] as const;

/** RM: submit the post-disbursement documents. Both are mandatory; a response is mandatory after a return. */
export async function submitPostDisbursement(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  const docs = await currentCleanDocuments(tx, app.id);
  const missing = POST_DISBURSEMENT_DOCS.filter((c) => !docs.some((d) => d.category === c));
  if (missing.length) throw gate(`Upload ${missing.map((c) => (c === "ASSET_DELIVERY_FORM" ? "the asset delivery form" : "the transaction receipt")).join(" and ")} before submitting.`);
  const remarks = (input.disbursement?.remarks ?? reason ?? "").trim();
  const returned = (await tx.query("SELECT 1 FROM post_disbursement_submissions WHERE application_id = $1 AND outcome = 'RETURNED'", [app.id])).rowCount;
  if (returned && remarks.length < 10) throw invalid("Respond to the rework: say what you corrected (at least 10 characters).", { remarks: "Response to rework required." });
  const files = docs.filter((d) => (POST_DISBURSEMENT_DOCS as readonly string[]).includes(d.category)).map((d) => ({ id: d.id, category: d.category, version: d.version_no, filename: d.filename }));
  await tx.query("INSERT INTO post_disbursement_submissions (application_id, submitted_by, submitted_at, remarks, documents) VALUES ($1,$2,$3,$4,$5)", [app.id, ctx.actor!.staffId, ctx.now, remarks || null, JSON.stringify(files)]);
  if (app.active_correction_id) {
    await resolveCorrection(tx, ctx, app.active_correction_id, "RESUBMITTED");
    app.active_correction_id = null;
  }
  await recordDecision(tx, ctx, app, task, "SUBMIT_POST_DISBURSEMENT", remarks || null);
  await completeTask(tx, ctx, task, "SUBMIT_POST_DISBURSEMENT", { documents: files, response: remarks || null });
  await audit(tx, ctx, { action: "POST_DISBURSEMENT_SUBMITTED", applicationId: app.id, stage: task.stage, reason: remarks || null, details: { documents: files, resubmission: !!returned } });
  const chosen = await chooseAssignee(tx, app, "PDO_REVIEW");
  app.pdo_id = chosen.staffId;
  await tx.query("UPDATE applications SET pdo_id = $2 WHERE id = $1", [app.id, chosen.staffId]);
  await moveTo(tx, ctx, app, "PDO_REVIEW", chosen, returned ? `Resubmitted after rework: ${remarks}` : remarks || undefined);
  return chosen.staffId
    ? `Submitted for Pre-disbursement Officer review (${who(chosen, "PDO")}).`
    : "Submitted. No Pre-disbursement Officer assignment rule covers this request yet; it is waiting in the exception queue and the Super Admin has been alerted. It cannot skip the PDO review.";
}

/**
 * "Completed" receipt: when the Pre-disbursement Officer uploads and sends the asset delivery form, everyone who
 * worked on the request (the RM and every officer who held a task on it) gets a short receipt by email and in-app.
 */
export async function sendCompletedReceipt(tx: Tx, ctx: Ctx, app: AppRow) {
  const people = (
    await tx.query<{ id: string; email: string }>(
      `SELECT s.id, s.email FROM staff s
        WHERE s.status = 'ACTIVE'
          AND (s.id = $2 OR s.id IN (SELECT assignee_id FROM tasks WHERE application_id = $1 AND assignee_id IS NOT NULL)
               OR s.id IN (SELECT actor_id FROM decisions WHERE application_id = $1 AND actor_id IS NOT NULL))
        ORDER BY s.email`,
      [app.id, app.initiator_id],
    )
  ).rows;
  const l1 = (await tx.query<{ amount_kobo: string; transaction_ref: string | null; approved_at: Date | null }>("SELECT amount_kobo, transaction_ref, approved_at FROM disbursement_legs WHERE application_id = $1 AND level = 1 AND status = 'APPROVED'", [app.id])).rows[0];
  const customer = app.customer_name ?? "Customer";
  const receiptData = {
    ref: app.ref,
    customer,
    product: app.product_label,
    amountKobo: l1 ? Number(l1.amount_kobo) : null,
    transactionRef: l1?.transaction_ref ?? null,
    disbursedAt: l1?.approved_at ?? null,
    completedAt: ctx.now,
    link: caseLink(app.id),
    logoUrl: `${config.appUrl}/email/alternative-bank-logo.png`,
  };
  const receipt = completedReceipt(receiptData);
  for (const p of people) {
    await notify(tx, ctx.now, { recipientId: p.id, kind: "COMPLETED_RECEIPT", title: `Completed: ${app.ref}`, body: `${customer} (${app.ref}): completed. The asset has been delivered.`, applicationId: app.id, link: `/requests/${app.id}`, dedupeKey: `completed:${app.id}` });
  }
  if (people.length)
    await enqueueEmail(tx, ctx.now, { kind: "COMPLETED_RECEIPT", dedupeKey: `completed:${app.id}`, applicationId: app.id, to: people.map((p) => p.email), subject: receipt.subject, text: receipt.text, html: receipt.html });
  // The customer gets their own copy (no link into ARAF) when the Super Admin has switched customer e-mails on.
  const customerEmails = (await tx.query<{ on: boolean }>("SELECT customer_email_enabled AS on FROM document_settings WHERE id = 1")).rows[0]?.on ?? false;
  let customerSent = false;
  if (customerEmails) {
    const v = (await tx.query<{ data: Record<string, unknown> }>("SELECT data FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0]?.data ?? {};
    const to = String(v.email ?? "").trim().toLowerCase();
    if (EMAIL_RE.test(to)) {
      const copy = completedReceipt({ ...receiptData, link: null });
      await enqueueEmail(tx, ctx.now, { kind: "COMPLETED_RECEIPT_CUSTOMER", dedupeKey: `completed-customer:${app.id}`, applicationId: app.id, to: [to], subject: copy.subject, text: copy.text, html: copy.html });
      customerSent = true;
    } else {
      await notify(tx, ctx.now, {
        recipientId: app.initiator_id,
        kind: "COMPLETED_RECEIPT_NO_CUSTOMER_EMAIL",
        title: `No customer e-mail — ${app.ref}`,
        body: "The request is completed but has no valid customer e-mail, so the customer's receipt was not sent. Share the receipt with the customer directly.",
        applicationId: app.id,
        link: `/requests/${app.id}`,
        dedupeKey: `completed-no-customer-email:${app.id}`,
      });
    }
  }
  await audit(tx, ctx, { action: "COMPLETED_RECEIPT_SENT", applicationId: app.id, details: { recipients: people.length, customer: customerSent } });
}

/** Pre-disbursement Officer: verify and forward to Disbursement Officer 1, or return to the RM with what to correct. */
export async function pdoDecide(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  let sub = (await tx.query<{ id: string }>("SELECT id FROM post_disbursement_submissions WHERE application_id = $1 AND outcome IS NULL ORDER BY submitted_at DESC LIMIT 1 FOR UPDATE", [app.id])).rows[0];
  if (!sub && input.action !== "RETURN") {
    // The RM provides the documents; the Pre-disbursement Officer uploads them, so the PDO's upload is the submission.
    const docs = await currentCleanDocuments(tx, app.id);
    const missing = POST_DISBURSEMENT_DOCS.filter((c) => !docs.some((x) => x.category === c));
    if (missing.length) throw gate(`Upload ${missing.map((c) => (c === "ASSET_DELIVERY_FORM" ? "the asset delivery form" : "the transaction receipt")).join(" and ")} the RM provided before verifying.`);
    const files = docs.filter((x) => (POST_DISBURSEMENT_DOCS as readonly string[]).includes(x.category)).map((x) => ({ id: x.id, category: x.category, version: x.version_no, filename: x.filename }));
    sub = (await tx.query<{ id: string }>("INSERT INTO post_disbursement_submissions (application_id, submitted_by, submitted_at, remarks, documents) VALUES ($1,$2,$3,$4,$5) RETURNING id", [app.id, ctx.actor!.staffId, ctx.now, "Uploaded by the Pre-disbursement Officer from the RM's documents", JSON.stringify(files)])).rows[0];
  }
  if (!sub) throw conflict("There is no post-disbursement submission waiting for review.");
  if (input.action === "RETURN") {
    await tx.query("UPDATE post_disbursement_submissions SET outcome = 'RETURNED', reviewed_by = $2, reviewed_at = $3, review_reason = $4 WHERE id = $1", [sub.id, ctx.actor!.staffId, ctx.now, reason]);
    await createCorrection(tx, ctx, app, task, "POST_DISBURSEMENT_DOCS", reason!, null, app.initiator_id);
    await recordDecision(tx, ctx, app, task, "RETURN", reason);
    await completeTask(tx, ctx, task, "RETURN");
    const chosen = await chooseAssignee(tx, app, "POST_DISBURSEMENT_DOCS");
    await moveTo(tx, ctx, app, "POST_DISBURSEMENT_DOCS", chosen, `Post-disbursement documents returned for rework: ${reason}`);
    return "Returned to the RM for rework. The initial disbursement stands; it is never repeated.";
  }
  const docs = await currentCleanDocuments(tx, app.id);
  const missing = POST_DISBURSEMENT_DOCS.filter((c) => !docs.some((d) => d.category === c));
  if (missing.length) throw gate("A required post-disbursement document is no longer on file. Return the request to the RM.");
  await tx.query("UPDATE post_disbursement_submissions SET outcome = 'VERIFIED', reviewed_by = $2, reviewed_at = $3, review_reason = $4 WHERE id = $1", [sub.id, ctx.actor!.staffId, ctx.now, reason]);
  await recordDecision(tx, ctx, app, task, "VERIFY_DOCUMENTS", reason);
  await completeTask(tx, ctx, task, "VERIFY_DOCUMENTS");
  await audit(tx, ctx, { action: "PDO_VERIFIED", applicationId: app.id, stage: task.stage, reason, details: { submissionId: sub.id } });
  await sendCompletedReceipt(tx, ctx, app);
  const chosen = await chooseAssignee(tx, app, "FINAL_BOOKING_INITIATION", { preferred: app.do1_id });
  app.do1_id = chosen.staffId ?? app.do1_id;
  await moveTo(tx, ctx, app, "FINAL_BOOKING_INITIATION", chosen, "Post-disbursement documents verified by the Pre-disbursement Officer.");
  return `Verified and forwarded to Disbursement Officer 1 for final booking (${who(chosen, "the assignment exception queue")}).`;
}

// ------------------------------------------------------------------ Level 2: final booking

/** Disbursement Officer 1: initiate the final booking (booking instructions), or return to the PDO. */
export async function initiateFinalBooking(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  if (input.action === "RETURN") {
    await recordDecision(tx, ctx, app, task, "RETURN", reason);
    await completeTask(tx, ctx, task, "RETURN");
    await tx.query("UPDATE post_disbursement_submissions SET outcome = NULL, reviewed_by = NULL, reviewed_at = NULL WHERE id = (SELECT id FROM post_disbursement_submissions WHERE application_id = $1 ORDER BY submitted_at DESC LIMIT 1)", [app.id]);
    const chosen = await chooseAssignee(tx, app, "PDO_REVIEW");
    await moveTo(tx, ctx, app, "PDO_REVIEW", chosen, `Returned to the Pre-disbursement Officer: ${reason}`);
    return "Returned to the Pre-disbursement Officer.";
  }
  const l1 = await leg(tx, app.id, 1, ["APPROVED"]);
  if (!l1) throw gate("The final booking cannot start before the initial disbursement is confirmed.");
  const verified = (await tx.query("SELECT outcome FROM post_disbursement_submissions WHERE application_id = $1 ORDER BY submitted_at DESC LIMIT 1", [app.id])).rows[0];
  if (verified?.outcome !== "VERIFIED") throw gate("The final booking cannot start without the Pre-disbursement Officer's verification.");
  if (await leg(tx, app.id, 2, ["INITIATED", "APPROVED"])) throw conflict("The final booking has already been initiated for this request.");
  const b = input.facilityBooking;
  if (!b) throw invalid("Enter the final booking instructions.");
  const errors: Record<string, string> = {};
  const ref = (b.bookingRef ?? "").trim();
  if (!REF.test(ref)) errors.bookingRef = "Enter the Core Banking facility reference (4–64 letters, digits or - / _ .).";
  if (!isValidDateString(b.firstDueDate) || b.firstDueDate <= lagosDate(ctx.now)) errors.firstDueDate = "Enter the first repayment date (after today, Lagos time).";
  if (Object.keys(errors).length) throw invalid("Check the booking details.", errors);
  const details = validateBookingDetails(b);
  const principal = await approvedPrincipal(tx, app);
  if (b.principalKobo !== principal) throw invalid("The booked principal must equal the approved principal.", { principalKobo: `Approved principal is ${formatKobo(principal)}.` });
  if ((await tx.query("SELECT 1 FROM facilities WHERE booking_ref = $1", [ref])).rowCount) throw conflict("This facility reference is already used by another booking.");
  await tx.query(
    `INSERT INTO disbursement_legs (application_id, level, status, amount_kobo, booking, initiator_remarks, initiated_by, initiated_at)
     VALUES ($1, 2, 'INITIATED', $2, $3, $4, $5, $6)`,
    [app.id, principal, JSON.stringify({ ...details, bookingRef: ref, firstDueDate: b.firstDueDate, principalKobo: principal }), (input.disbursement?.remarks ?? reason ?? "").trim() || null, ctx.actor!.staffId, ctx.now],
  );
  await recordDecision(tx, ctx, app, task, "INITIATE_BOOKING", reason);
  await completeTask(tx, ctx, task, "INITIATE_BOOKING", { bookingRef: ref });
  await audit(tx, ctx, { action: "FINAL_BOOKING_INITIATED", applicationId: app.id, stage: task.stage, details: { bookingRef: ref, principalKobo: principal, firstDueDate: b.firstDueDate, ...details } });
  app.do1_id = ctx.actor!.staffId;
  const chosen = await chooseAssignee(tx, app, "FINAL_BOOKING_APPROVAL", { preferred: app.do2_id });
  app.do2_id = chosen.staffId ?? app.do2_id;
  await moveTo(tx, ctx, app, "FINAL_BOOKING_APPROVAL", chosen, `Final booking initiated: facility ${ref}.`);
  return `Final booking initiated (facility ${ref}). With ${who(chosen, "the assignment exception queue")} for approval.`;
}

/** Disbursement Officer 2: approve the final booking (books the facility) or return it to Disbursement Officer 1. */
export async function decideFinalBooking(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  const l = await leg(tx, app.id, 2, ["INITIATED"]);
  if (!l) throw conflict("There is no initiated final booking waiting for approval on this request.");
  if (l.initiated_by === ctx.actor!.staffId) throw forbidden("You initiated this final booking, so you cannot approve or return it. It needs a different Disbursement Officer 2.");
  if (input.action === "RETURN") {
    await tx.query("UPDATE disbursement_legs SET status = 'RETURNED', returned_by = $2, returned_at = $3, returned_reason = $4 WHERE id = $1", [l.id, ctx.actor!.staffId, ctx.now, reason]);
    await recordDecision(tx, ctx, app, task, "RETURN", reason);
    await completeTask(tx, ctx, task, "RETURN");
    const chosen = await chooseAssignee(tx, app, "FINAL_BOOKING_INITIATION", { preferred: l.initiated_by });
    app.do1_id = chosen.staffId ?? app.do1_id;
    await moveTo(tx, ctx, app, "FINAL_BOOKING_INITIATION", chosen, `Final booking returned for rework: ${reason}`);
    return "Returned to Disbursement Officer 1 for rework. The initial disbursement and the PDO's verification stand.";
  }
  const evidence = await evidenceSince(tx, app.id, "FINAL_BOOKING_EVIDENCE", l.initiated_at);
  if (!evidence.length) throw gate("Upload the Core Banking confirmation of the booking (Final booking confirmation) before approving.");
  const disb = (await tx.query<{ id: string }>("SELECT id FROM disbursements WHERE application_id = $1", [app.id])).rows[0];
  if (!disb) throw gate("No confirmed initial disbursement is recorded for this request.");
  if ((await tx.query("SELECT 1 FROM facilities WHERE application_id = $1", [app.id])).rowCount) throw conflict("A facility is already booked for this request.");
  const bk = l.booking as unknown as Parameters<typeof validateBookingDetails>[0] & { bookingRef: string; firstDueDate: string; principalKobo: number };
  const approved = await approvedRetailAssessment(tx, app.id);
  if (!approved) throw gate("No approved credit terms are on record for this request.");
  const rules = approved.rules as AssessmentRules;
  const inputs = { ...(approved.inputs as AffordabilityInput), firstDueDate: bk.firstDueDate };
  const out = computeAffordability(rules, inputs);
  if (out.result === "BLOCKED" || out.totalPayableKobo === null) throw gate("The approved terms cannot be scheduled: the rate convention is not configured.");
  const details = validateBookingDetails(bk);
  const f = await tx.query<{ id: string }>(
    `INSERT INTO facilities (application_id, booking_ref, principal_kobo, total_payable_kobo, tenor_months, status, payment_status, fulfilment_status, retail_assessment_id, booked_by, booked_at, reconciled_by, reconciled_at)
     VALUES ($1,$2,$3,$4,$5,'ACTIVE','RECONCILED','NOT_STARTED',$6,$7,$8,$7,$8) RETURNING id`,
    [app.id, bk.bookingRef, Number(inputs.principalKobo), out.totalPayableKobo, inputs.tenorMonths, approved.id, ctx.actor!.staffId, ctx.now],
  );
  const schedule = scheduleForMethod(out.schedule, out.totalPayableKobo, Number(inputs.tenorMonths), details.repaymentMethod, bk.firstDueDate);
  for (const s of schedule)
    await tx.query(`INSERT INTO repayment_instalments (application_id, facility_id, disbursement_id, seq, due_date, amount_kobo) VALUES ($1,$2,$3,$4,$5,$6)`, [app.id, f.rows[0].id, disb.id, s.seq, s.dueDate, s.amountKobo]);
  await recordBookingDetails(tx, ctx, app.id, details);
  await tx.query("UPDATE applications SET repayment_prompts_active_at = $2 WHERE id = $1", [app.id, ctx.now]);
  // Post-disbursement tasks configured for the product (e.g. POS deployment) start now.
  const cfg = app.product_config_id ? await configById(tx, app.product_config_id) : null;
  const steps = cfg?.config.fulfilmentSteps ?? [];
  for (const kind of steps)
    await tx.query(`INSERT INTO fulfilment_tasks (application_id, kind, status, created_at, created_reason) VALUES ($1,$2,'OPEN',$3,'Created at final booking') ON CONFLICT (application_id, kind) DO NOTHING`, [app.id, kind, ctx.now]);
  await tx.query("UPDATE facilities SET fulfilment_status = $2 WHERE id = $1", [f.rows[0].id, steps.length ? "IN_PROGRESS" : "NOT_APPLICABLE"]);
  await tx.query("UPDATE disbursement_legs SET status = 'APPROVED', approved_by = $2, approved_at = $3, evidence_document_ids = $4, approver_remarks = $5 WHERE id = $1", [l.id, ctx.actor!.staffId, ctx.now, evidence, (reason ?? "").trim() || null]);
  app.status = "BOOKED";
  await recordDecision(tx, ctx, app, task, "APPROVE_BOOKING", reason, null, approved.id);
  await completeTask(tx, ctx, task, "APPROVE_BOOKING", { bookingRef: bk.bookingRef, evidence });
  await audit(tx, ctx, { action: "FINAL_BOOKING_COMPLETED", applicationId: app.id, stage: task.stage, details: { legId: l.id, facilityId: f.rows[0].id, bookingRef: bk.bookingRef, instalments: schedule.length, evidence } });
  const lines = [`Facility ${bk.bookingRef} for ${app.customer_name ?? "the customer"} (${app.product_label ?? "retail"}) is booked: ${formatKobo(Number(inputs.principalKobo))}.`, "Final booking completed. This is not a second disbursement."];
  await tell(tx, ctx, app, app.initiator_id, "FINAL_BOOKING_COMPLETED", "final booking completed", lines, `final-booked:${app.id}`);
  await tell(tx, ctx, app, app.pdo_id ?? null, "FINAL_BOOKING_COMPLETED", "final booking completed", lines, `final-booked-pdo:${app.id}`);
  const chosen = await chooseAssignee(tx, app, "COMPLETION", { preferred: app.pack_co3_id });
  await moveTo(tx, ctx, app, "COMPLETION", chosen, "Final booking completed.");
  return `Final booking approved: facility ${bk.bookingRef} is active. Completion is with Credit Officer 3.`;
}

// ------------------------------------------------------------------ read model (screens and dashboards)

export interface LegView extends LegRow {
  initiated_by_name: string;
  approved_by_name: string | null;
  returned_by_name: string | null;
}
export interface SubmissionView {
  id: string;
  submitted_by_name: string;
  submitted_at: Date;
  remarks: string | null;
  documents: { id: string; category: string; version: number; filename: string }[];
  outcome: "VERIFIED" | "RETURNED" | null;
  reviewed_by_name: string | null;
  reviewed_at: Date | null;
  review_reason: string | null;
}

/** Everything recorded on the two-level flow for one request, oldest first. */
export async function twoLevelView(q: import("../db").Db, appId: string): Promise<{ legs: LegView[]; submissions: SubmissionView[] }> {
  const legs = (
    await q.query<LegView>(
      `SELECT l.*, to_char(l.value_date, 'YYYY-MM-DD') AS value_date, i.full_name AS initiated_by_name, a.full_name AS approved_by_name, r.full_name AS returned_by_name
         FROM disbursement_legs l JOIN staff i ON i.id = l.initiated_by LEFT JOIN staff a ON a.id = l.approved_by LEFT JOIN staff r ON r.id = l.returned_by
        WHERE l.application_id = $1 ORDER BY l.level, l.initiated_at`,
      [appId],
    )
  ).rows;
  const submissions = (
    await q.query<SubmissionView>(
      `SELECT p.id, s.full_name AS submitted_by_name, p.submitted_at, p.remarks, p.documents, p.outcome, r.full_name AS reviewed_by_name, p.reviewed_at, p.review_reason
         FROM post_disbursement_submissions p JOIN staff s ON s.id = p.submitted_by LEFT JOIN staff r ON r.id = p.reviewed_by
        WHERE p.application_id = $1 ORDER BY p.submitted_at`,
      [appId],
    )
  ).rows;
  // For control, the request page names roles, never the other officers (the audit trail keeps who did what).
  for (const l of legs) {
    l.initiated_by_name = "Disbursement Officer 1";
    if (l.approved_by_name) l.approved_by_name = "Disbursement Officer 2";
    if (l.returned_by_name) l.returned_by_name = "Disbursement Officer 2";
  }
  for (const s of submissions) {
    s.submitted_by_name = s.remarks?.startsWith("Uploaded by the Pre-disbursement Officer") ? "the Pre-disbursement Officer" : "the RM";
    if (s.reviewed_by_name) s.reviewed_by_name = "the Pre-disbursement Officer";
  }
  return { legs, submissions };
}
