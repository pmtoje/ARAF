/**
 * Offer letter issuance (Dec 2026): one record per facility and approved version, tying the letter generated after
 * final approval to the approval it rests on, the template and document versions, the checks it passed (or the
 * issues holding it), its delivery to the customer and the customer's signed copy.
 *
 *  - Generated automatically after final approval (closing-docs); repeated events never create a second record.
 *  - Held when a check fails: the RM and the Super Admins are told exactly why, and nothing is sent.
 *  - "Sent" only when the e-mail provider accepts the message; "delivered" only when the provider confirms it.
 *  - Accepted only when a valid signed copy is on record (signed online in the letter's own signature area, or the
 *    paper copy uploaded). An e-mail being sent is never acceptance.
 *  - A newer approved version supersedes the record; its signing link stops working; the old record is kept.
 */
import type { Db, Tx } from "../db";
import { db, withTx } from "../db";
import type { Ctx } from "../context";
import { systemCtx } from "../context";
import { audit } from "../audit";
import { objectStore } from "../storage";
import { enqueueEmail } from "../notify/outbox";
import { notify } from "./notifications";
import { forbidden, gate, notFound } from "../errors";
import { holdsRole } from "./access";
import { checkLetter, signLetter, SIGN_CUSTOMER, type LetterIssue } from "./offer-letter";
import { storeGeneratedDocument } from "./documents";

export interface Issuance {
  id: string;
  application_id: string;
  version_id: string;
  approval_decision_id: string | null;
  approver_id: string | null;
  approved_at: Date | null;
  template_id: string | null;
  template_version: number | null;
  document_id: string;
  document_version: number;
  check_status: "READY" | "HELD";
  issues: LetterIssue[];
  recipient_email: string | null;
  send_status: "NOT_SENT" | "QUEUED" | "SENT" | "DELIVERED" | "FAILED";
  outbox_id: string | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  failed_at: Date | null;
  failure_detail: string | null;
  resend_count: number;
  signed_at: Date | null;
  signed_document_id: string | null;
  signing_method: "DIGITAL" | "PHYSICAL" | null;
  signature_date: string | null;
  superseded_at: Date | null;
  created_at: Date;
}

export async function currentIssuance(q: Db, appId: string): Promise<Issuance | null> {
  return (
    (
      await q.query<Issuance>(
        "SELECT i.* FROM offer_issuances i JOIN applications a ON a.id = i.application_id AND a.current_version_id = i.version_id WHERE i.application_id = $1 AND i.superseded_at IS NULL",
        [appId],
      )
    ).rows[0] ?? null
  );
}

/** The final approval the letter rests on: the Divisional Head's, else the last approval on a route without one. */
async function finalApproval(tx: Tx, appId: string): Promise<{ id: string; actor_id: string; created_at: Date } | null> {
  const r = await tx.query<{ id: string; actor_id: string; created_at: Date }>(
    `SELECT id, actor_id, created_at FROM decisions WHERE application_id = $1 AND invalidated_at IS NULL AND action IN ('APPROVE','PROCEED','ENDORSE','RECOMMEND','CONCUR')
      ORDER BY (stage = 'DIVISIONAL_HEAD_REVIEW') DESC, created_at DESC LIMIT 1`,
    [appId],
  );
  return r.rows[0] ?? null;
}

async function superAdmins(tx: Tx) {
  return (await tx.query<{ id: string; email: string }>("SELECT s.id, s.email FROM role_assignments ra JOIN staff s ON s.id = ra.staff_id WHERE ra.active AND ra.role = 'SUPER_ADMIN' AND s.status = 'ACTIVE'")).rows;
}

/**
 * Record the letter just generated for the approved version (idempotent), run the pre-send checks, and supersede any
 * earlier letter. `check` carries the template and the filled letter; without it (a letter the initiator generated
 * before this release) the stored letter is checked against its template.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function recordIssuance(tx: Tx, ctx: Ctx, app: Record<string, any>, doc: { id: string; version: number; templateId: string | null; templateVersion: number | null; templateBody?: string | null; filled?: string | null }): Promise<Issuance> {
  const existing = (await tx.query<Issuance>("SELECT * FROM offer_issuances WHERE application_id = $1 AND version_id = $2", [app.id, app.current_version_id])).rows[0];
  if (existing) return existing;
  let issues: LetterIssue[] = [];
  if (doc.templateBody && doc.filled) issues = checkLetter(doc.templateBody, doc.filled);
  else issues = await checkStoredLetter(tx, doc.id);
  const approval = await finalApproval(tx, app.id);
  const prior = (await tx.query<{ id: string }>("SELECT id FROM offer_issuances WHERE application_id = $1 AND superseded_at IS NULL", [app.id])).rows;
  const row = (
    await tx.query<Issuance>(
      `INSERT INTO offer_issuances (application_id, version_id, approval_decision_id, approver_id, approved_at, template_id, template_version, document_id, document_version, check_status, issues, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING *`,
      [app.id, app.current_version_id, approval?.id ?? null, approval?.actor_id ?? null, approval?.created_at ?? null, doc.templateId, doc.templateVersion, doc.id, doc.version, issues.length ? "HELD" : "READY", JSON.stringify(issues), ctx.now],
    )
  ).rows[0];
  if (prior.length) {
    await tx.query("UPDATE offer_issuances SET superseded_at = $2, superseded_by = $3, updated_at = $2 WHERE id = ANY($1::uuid[])", [prior.map((p) => p.id), ctx.now, row.id]);
    // The superseded letter's signing link stops working at once.
    await tx.query("UPDATE customer_pack_links SET revoked_at = $3 WHERE application_id = $1 AND version_id <> $2 AND revoked_at IS NULL AND submitted_at IS NULL", [app.id, app.current_version_id, ctx.now]);
    await audit(tx, ctx, { action: "OFFER_SUPERSEDED", applicationId: app.id, details: { superseded: prior.map((p) => p.id), by: row.id } });
  }
  await audit(tx, ctx, {
    action: issues.length ? "OFFER_HELD" : "OFFER_ISSUED",
    applicationId: app.id,
    stage: app.stage,
    documentId: doc.id,
    documentVersion: doc.version,
    details: { issuanceId: row.id, approvalDecisionId: approval?.id ?? null, approverId: approval?.actor_id ?? null, templateId: doc.templateId, templateVersion: doc.templateVersion, issues: issues.map((i) => i.message) },
  });
  if (issues.length) await reportHeld(tx, ctx, app, issues);
  return row;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function reportHeld(tx: Tx, ctx: Ctx, app: Record<string, any>, issues: LetterIssue[]) {
  const list = issues.map((i) => `- ${i.message}`).join("\n");
  const title = `Offer letter held — ${app.ref}`;
  const body = `The offer letter was generated but not sent, because:\n${list}\nCorrect the facility record (or the template) and ARAF prepares the letter again.`;
  await notify(tx, ctx.now, { recipientId: app.initiator_id, kind: "OFFER_HELD", title, body, applicationId: app.id, link: `/requests/${app.id}#closing-documents`, dedupeKey: `offer-held:${app.id}:${app.current_version_id}` });
  const admins = await superAdmins(tx);
  for (const a of admins) await notify(tx, ctx.now, { recipientId: a.id, kind: "OFFER_HELD", title, body, applicationId: app.id, link: `/requests/${app.id}#closing-documents`, dedupeKey: `offer-held:${app.id}:${app.current_version_id}:${a.id}` });
  const rm = (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [app.initiator_id])).rows[0];
  await enqueueEmail(tx, ctx.now, {
    kind: "OFFER_HELD",
    dedupeKey: `offer-held:${app.id}:${app.current_version_id}`,
    applicationId: app.id,
    to: [rm?.email, ...admins.map((a) => a.email)].filter((x): x is string => !!x),
    subject: `ARAF — ${title}`,
    text: `${body}\n\nReference: ${app.ref}\n`,
  });
}

/** Check a letter that was stored before this record existed (or by the initiator) against its template. */
async function checkStoredLetter(tx: Tx, documentId: string): Promise<LetterIssue[]> {
  const d = (await tx.query<{ storage_key: string; mime_type: string; template_id: string | null }>("SELECT storage_key, mime_type, template_id FROM documents WHERE id = $1", [documentId])).rows[0];
  if (!d) return [{ code: "MISSING", message: "The generated letter could not be found." }];
  const data = await objectStore().get(d.storage_key);
  if (d.mime_type === "text/html") {
    const tpl = d.template_id ? (await tx.query<{ body_html: string | null }>("SELECT body_html FROM offer_templates WHERE id = $1", [d.template_id])).rows[0] : null;
    const html = data.toString("utf8");
    const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)?.[1] ?? html;
    if (tpl?.body_html) return checkLetter(tpl.body_html, body);
    return /\{\{[a-z0-9_]+\}\}/.test(html) ? [{ code: "UNFILLED", message: "The letter still has unfilled fields." }] : [];
  }
  // Word letters (WakeelBoost): no field may be left unfilled.
  const JSZip = (await import("jszip")).default;
  try {
    const xml = await (await JSZip.loadAsync(data)).file("word/document.xml")?.async("string");
    return xml && /\{\{?[a-z0-9_#/]+\}?\}/i.test(xml.replace(/<[^>]+>/g, "")) ? [{ code: "UNFILLED", message: "The letter still has unfilled fields." }] : [];
  } catch {
    return [{ code: "TEMPLATE_MISMATCH", message: "The generated Word letter could not be read." }];
  }
}

/** The customer e-mail went into the outbox with the letter. */
export async function markQueued(tx: Tx, issuanceId: string, outboxId: string, email: string, now: Date) {
  await tx.query("UPDATE offer_issuances SET send_status = 'QUEUED', outbox_id = $2, recipient_email = $3, failed_at = NULL, failure_detail = NULL, updated_at = $4 WHERE id = $1", [issuanceId, outboxId, email, now]);
}

/** Outbox result for a message: accepted by the provider (SENT) or given up (DEAD). */
export async function onOutboxResult(tx: Tx, outboxId: string, result: "SENT" | "DEAD", now: Date, detail?: string) {
  const i = (await tx.query<Issuance & { ref: string; initiator_id: string }>("SELECT i.*, a.ref, a.initiator_id FROM offer_issuances i JOIN applications a ON a.id = i.application_id WHERE i.outbox_id = $1", [outboxId])).rows[0];
  if (!i) return;
  const ctx = systemCtx(now);
  if (result === "SENT") {
    if (i.send_status !== "QUEUED") return;
    await tx.query("UPDATE offer_issuances SET send_status = 'SENT', sent_at = $2, updated_at = $2 WHERE id = $1", [i.id, now]);
    await audit(tx, ctx, { action: "OFFER_SENT", applicationId: i.application_id, documentId: i.document_id, documentVersion: i.document_version, details: { issuanceId: i.id, outboxId } });
    return;
  }
  await tx.query("UPDATE offer_issuances SET send_status = 'FAILED', failed_at = $2, failure_detail = $3, updated_at = $2 WHERE id = $1", [i.id, now, (detail ?? "The e-mail could not be sent.").slice(0, 300)]);
  await audit(tx, ctx, { action: "OFFER_SEND_FAILED", outcome: "FAILURE", applicationId: i.application_id, details: { issuanceId: i.id, outboxId, detail } });
  await notify(tx, now, {
    recipientId: i.initiator_id,
    kind: "OFFER_SEND_FAILED",
    title: `Offer letter not delivered — ${i.ref}`,
    body: `The e-mail with the offer letter could not be ${detail?.startsWith("Bounced") ? "delivered" : "sent"}. Check the customer's e-mail on the request and resend, or hand the letter over for signing.`,
    applicationId: i.application_id,
    link: `/requests/${i.application_id}#closing-documents`,
    dedupeKey: `offer-send-failed:${i.id}:${outboxId}`,
  });
}

/** E-mail provider confirmation (webhook): delivered, or bounced / complained. */
export async function onProviderEvent(providerMessageId: string, event: "DELIVERED" | "BOUNCED" | "COMPLAINED", now = new Date()) {
  await withTx(async (tx) => {
    const o = (await tx.query<{ id: string }>("SELECT id FROM notification_outbox WHERE provider_message_id = $1", [providerMessageId])).rows[0];
    if (!o) return;
    const i = (await tx.query<Issuance>("SELECT * FROM offer_issuances WHERE outbox_id = $1", [o.id])).rows[0];
    if (!i) return;
    if (event === "DELIVERED") {
      if (i.send_status === "DELIVERED" || i.send_status === "FAILED") return;
      await tx.query("UPDATE offer_issuances SET send_status = 'DELIVERED', delivered_at = $2, sent_at = coalesce(sent_at, $2), updated_at = $2 WHERE id = $1", [i.id, now]);
      await audit(tx, systemCtx(now), { action: "OFFER_DELIVERED", applicationId: i.application_id, details: { issuanceId: i.id } });
      return;
    }
    await onOutboxResult(tx, o.id, "DEAD", now, event === "BOUNCED" ? "Bounced: the customer's e-mail address rejected the message." : "Marked as spam by the recipient.");
  });
}

/** Authorised resend of the same issued letter (new e-mail and link; the earlier link stops working). */
export async function resendOffer(ctx: Ctx, appId: string): Promise<void> {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const app = (await db.query<{ initiator_id: string; assigned_rm_id: string | null }>("SELECT initiator_id, assigned_rm_id FROM applications WHERE id = $1", [appId])).rows[0];
  if (!app) throw notFound();
  const allowed = actor.staffId === app.initiator_id || actor.staffId === app.assigned_rm_id || (await holdsRole(db, actor.staffId, "SUPER_ADMIN"));
  if (!allowed) throw forbidden("Only the request's RM or a Super Admin can resend the offer letter.");
  const i = await currentIssuance(db, appId);
  if (!i) throw gate("No offer letter has been issued for the approved terms yet.");
  if (i.check_status !== "READY") throw gate("The offer letter is held until its issues are resolved; it cannot be sent.");
  if (i.signed_at) throw gate("The customer has already signed this offer letter.");
  const { sendCustomerPack } = await import("./closing-docs");
  const sent = await sendCustomerPack(appId, ctx.now, { resendBy: actor.staffId });
  if (!sent) throw gate("The offer letter could not be resent. Check the customer's e-mail on the request and that customer e-mails are switched on.");
}

/** Mark the letter as accepted: a valid signed copy is on record. */
export async function recordSigned(tx: Tx, ctx: Ctx, appId: string, signedDocumentId: string, method: "DIGITAL" | "PHYSICAL", signatureDate: string | null) {
  const i = await currentIssuance(tx, appId);
  if (!i || i.signed_at) return;
  await tx.query("UPDATE offer_issuances SET signed_at = $2, signed_document_id = $3, signing_method = $4, signature_date = $5, updated_at = $2 WHERE id = $1", [i.id, ctx.now, signedDocumentId, method, signatureDate]);
  await audit(tx, ctx, { action: "OFFER_SIGNED", actorRole: method === "DIGITAL" && !ctx.actor ? "CUSTOMER" : undefined, applicationId: appId, documentId: signedDocumentId, details: { issuanceId: i.id, method, signatureDate } });
}

/** Whether the customer can sign this letter online (a READY letter whose template marks the signature area). */
export async function canSignOnline(q: Db, appId: string, versionId: string): Promise<{ issuance: Issuance; html: string } | null> {
  const i = (await q.query<Issuance>("SELECT * FROM offer_issuances WHERE application_id = $1 AND version_id = $2 AND superseded_at IS NULL", [appId, versionId])).rows[0];
  if (!i || i.check_status !== "READY" || i.signed_at) return null;
  const d = (await q.query<{ storage_key: string; mime_type: string }>("SELECT storage_key, mime_type FROM documents WHERE id = $1", [i.document_id])).rows[0];
  if (!d || d.mime_type !== "text/html") return null;
  const html = (await objectStore().get(d.storage_key)).toString("utf8");
  return html.includes(SIGN_CUSTOMER) ? { issuance: i, html } : null;
}

/** Store the letter signed in its own signature area; returns the signed document. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function storeSignedLetter(tx: Tx, ctx: Ctx, app: Record<string, any>, issued: string, signaturePng: string, signatureDate: string, meta: Record<string, string>, role: string) {
  const signed = signLetter(issued, signaturePng, signatureDate);
  const doc = await storeGeneratedDocument(tx, ctx, {
    appId: app.id,
    category: "SIGNED_OFFER",
    filename: `Offer-${app.ref}-signed.html`,
    mime: "text/html",
    data: Buffer.from(signed, "utf8"),
    templateId: null,
    templateVersion: null,
    role,
    stage: app.stage,
    versionId: app.current_version_id,
    meta,
  });
  return doc;
}
