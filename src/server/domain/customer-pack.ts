/**
 * Customer pack links (Dec 2026). With customer e-mails switched on, the offer letter, GSI form and Remita sheet go
 * to the customer together (copied to the RM and the Unit Head) with a personal link. On that page the customer
 * downloads the documents, uploads signed copies and clicks Submit; the signed copies land on the request (scanned
 * like any upload) and the request is flagged back in the RM's queue. The RM can still upload on the customer's
 * behalf at any time.
 *
 * Security: only an HMAC of the token is stored; links expire after 30 days, are replaced when the pack is re-sent,
 * and close once the request leaves offer preparation or a newer approved version exists. Every open, download,
 * upload and submission is audited and rate-limited.
 */
import type { Db, Tx } from "../db";
import { db, withTx } from "../db";
import type { Ctx } from "../context";
import { audit, auditOutsideTx } from "../audit";
import { hmac, randomToken } from "../crypto";
import { config } from "../config";
import { forbidden, gate, invalid, notFound } from "../errors";
import { rateLimit } from "../auth/rateLimit";
import { objectStore } from "../storage";
import { notify } from "./notifications";
import { enqueueEmail } from "../notify/outbox";
import { uploadDocument } from "./documents";
import { canSignOnline, recordSigned, storeSignedLetter } from "./offer-issuance";
import { decodeSignature } from "./signing";
import { formatDateOnly, lagosDate } from "../time";

export const LINK_TTL_DAYS = 30;
/** Generated pack document → the signed copy the customer returns. */
export const SIGNED_FOR = { OFFER: "SIGNED_OFFER", GSI: "GSI_FORM", REMITA_SETUP: "REMITA_MANDATE" } as const;
export const PACK_LABEL = { OFFER: "Offer letter", GSI: "GSI mandate form", REMITA_SETUP: "Remita direct debit set-up sheet" } as const;
type Kind = keyof typeof SIGNED_FOR;

const tokenHash = (t: string) => hmac(`customer-pack:${t}`);
export const customerPackUrl = (token: string) => `${config.appUrl}/c/${token}`;

/** Issue a fresh link for the pack (earlier links for the request stop working). Returns the raw token, once. */
export async function issueCustomerLink(tx: Tx, appId: string, versionId: string, email: string, now: Date): Promise<string> {
  await tx.query("UPDATE customer_pack_links SET revoked_at = $2 WHERE application_id = $1 AND revoked_at IS NULL AND submitted_at IS NULL", [appId, now]);
  const token = randomToken(32);
  await tx.query(
    "INSERT INTO customer_pack_links (application_id, version_id, token_hash, email, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
    [appId, versionId, tokenHash(token), email, new Date(now.getTime() + LINK_TTL_DAYS * 86400_000), now],
  );
  return token;
}

/** The Unit Head to copy on the pack: the credit Unit Head who approved it, else the routed one, else the business Head of Unit. */
export async function unitHeadFor(q: Db, appId: string): Promise<{ id: string; full_name: string; email: string } | null> {
  return (
    (
      await q.query<{ id: string; full_name: string; email: string }>(
        `SELECT s.id, s.full_name, s.email FROM staff s WHERE s.status = 'ACTIVE' AND s.id = coalesce(
           (SELECT d.actor_id FROM decisions d WHERE d.application_id = $1 AND d.stage = 'UNIT_HEAD_REVIEW' AND d.invalidated_at IS NULL ORDER BY d.created_at DESC LIMIT 1),
           (SELECT routing_unit_head_id FROM applications WHERE id = $1),
           (SELECT d.actor_id FROM decisions d WHERE d.application_id = $1 AND d.stage = 'HEAD_OF_UNIT_APPROVAL' AND d.invalidated_at IS NULL ORDER BY d.created_at DESC LIMIT 1))`,
        [appId],
      )
    ).rows[0] ?? null
  );
}

interface LinkRow {
  id: string;
  application_id: string;
  version_id: string;
  email: string;
  expires_at: Date;
  created_at: Date;
  first_opened_at: Date | null;
  submitted_at: Date | null;
  revoked_at: Date | null;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AppLite = Record<string, any>;

/** Find a link. `open` = the customer may still upload and submit; otherwise the page says why it is closed. */
async function resolve(q: Db, token: string, now: Date): Promise<{ link: LinkRow; app: AppLite; open: boolean; closedReason: string | null } | null> {
  if (!/^[A-Za-z0-9_-]{30,80}$/.test(token)) return null;
  const link = (await q.query<LinkRow>("SELECT * FROM customer_pack_links WHERE token_hash = $1", [tokenHash(token)])).rows[0];
  if (!link) return null;
  const app = (await q.query<AppLite>("SELECT id, ref, stage, status, current_version_id, customer_name, product_label, initiator_id, suspended_at FROM applications WHERE id = $1", [link.application_id])).rows[0];
  if (!app) return null;
  let closedReason: string | null = null;
  if (link.revoked_at) closedReason = "A newer link was sent to you. Please use the most recent e-mail from the bank.";
  else if (link.expires_at <= now) closedReason = "This link has expired. Please contact your Relationship Manager.";
  else if (app.stage !== "OFFER_PREPARATION" || app.current_version_id !== link.version_id) closedReason = "These documents have already been received. Thank you.";
  else if (app.suspended_at) closedReason = "This request is on hold. Please contact your Relationship Manager.";
  return { link, app, open: !closedReason, closedReason };
}

export interface CustomerPackView {
  ref: string;
  firstName: string;
  product: string;
  rm: { name: string; email: string } | null;
  open: boolean;
  closedReason: string | null;
  submittedAt: Date | null;
  items: { kind: Kind; label: string; documentId: string; filename: string; signed: { filename: string; scan: string; at: Date } | null; signOnline: boolean }[];
}

/** What the customer sees (no identifiers beyond their first name, the reference and product). */
export async function customerPackView(ctx: Ctx, token: string): Promise<CustomerPackView | null> {
  if (!(await rateLimit(db, `cpack-view:${ctx.ip ?? "?"}`, 120, 3600, ctx.now))) throw forbidden("Too many requests. Please try again later.");
  const r = await resolve(db, token, ctx.now);
  if (!r) {
    await auditOutsideTx(ctx, { action: "CUSTOMER_PACK_LINK_REFUSED", outcome: "DENIED", details: { reason: "unknown link" } });
    return null;
  }
  const { link, app } = r;
  if (!link.first_opened_at) await db.query("UPDATE customer_pack_links SET first_opened_at = $2 WHERE id = $1 AND first_opened_at IS NULL", [link.id, ctx.now]);
  await auditOutsideTx(ctx, { action: "CUSTOMER_PACK_OPENED", applicationId: app.id, details: { linkId: link.id, open: r.open } });
  const gen = (
    await db.query<{ kind: Kind; document_id: string; filename: string }>(
      `SELECT g.kind, g.document_id, d.filename FROM document_generation g JOIN documents d ON d.id = g.document_id
        WHERE g.application_id = $1 AND g.version_id = $2 AND g.status = 'GENERATED' AND d.scan_status = 'CLEAN' ORDER BY g.kind`,
      [app.id, link.version_id],
    )
  ).rows;
  const signed = (
    await db.query<{ category: string; filename: string; scan_status: string; uploaded_at: Date }>(
      `SELECT category, filename, scan_status, uploaded_at FROM documents
        WHERE application_id = $1 AND superseded_at IS NULL AND meta->>'linkId' = $2 AND scan_status <> 'REJECTED'`,
      [app.id, link.id],
    )
  ).rows;
  const v = (await db.query("SELECT data FROM application_versions WHERE id = $1", [link.version_id])).rows[0]?.data ?? {};
  const name = String(v.customerName ?? app.customer_name ?? "").trim();
  const rm = (await db.query<{ full_name: string; email: string }>("SELECT full_name, email FROM staff WHERE id = $1", [app.initiator_id])).rows[0];
  const order: Kind[] = ["OFFER", "GSI", "REMITA_SETUP"];
  const online = r.open && !link.submitted_at ? await canSignOnline(db, app.id, link.version_id) : null;
  return {
    ref: app.ref,
    firstName: name.split(/\s+/)[0] || "Customer",
    product: app.product_label ?? "financing",
    rm: rm ? { name: rm.full_name, email: rm.email } : null,
    open: r.open,
    closedReason: r.closedReason,
    submittedAt: link.submitted_at,
    items: gen
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
      .map((g) => {
        const s = signed.find((x) => x.category === SIGNED_FOR[g.kind]);
        return { kind: g.kind, label: PACK_LABEL[g.kind], documentId: g.document_id, filename: g.filename, signed: s ? { filename: s.filename, scan: s.scan_status, at: s.uploaded_at } : null, signOnline: g.kind === "OFFER" && !s && !!online && online.issuance.document_id === g.document_id };
      }),
  };
}

/** Download one of the pack's generated documents through the link. */
export async function readCustomerPackDocument(ctx: Ctx, token: string, documentId: string) {
  if (!(await rateLimit(db, `cpack-dl:${ctx.ip ?? "?"}`, 60, 3600, ctx.now))) throw forbidden("Too many downloads. Please try again later.");
  const r = await resolve(db, token, ctx.now);
  if (!r || r.link.revoked_at || r.link.expires_at <= ctx.now) throw notFound();
  const doc = (
    await db.query<{ id: string; filename: string; mime_type: string; storage_key: string; version_no: number }>(
      `SELECT d.id, d.filename, d.mime_type, d.storage_key, d.version_no FROM document_generation g JOIN documents d ON d.id = g.document_id
        WHERE g.application_id = $1 AND g.version_id = $2 AND d.id = $3 AND d.scan_status = 'CLEAN' AND d.purged_at IS NULL`,
      [r.app.id, r.link.version_id, documentId],
    )
  ).rows[0];
  if (!doc) throw notFound();
  const data = await objectStore().get(doc.storage_key);
  await auditOutsideTx(ctx, { action: "CUSTOMER_PACK_DOWNLOAD", applicationId: r.app.id, documentId: doc.id, documentVersion: doc.version_no, details: { linkId: r.link.id } });
  return { doc, data };
}

/** The customer uploads the signed copy of one pack document. */
export async function uploadCustomerSigned(ctx: Ctx, token: string, kind: string, filename: string, data: Buffer) {
  if (!(await rateLimit(db, `cpack-up:${ctx.ip ?? "?"}`, 30, 3600, ctx.now))) throw forbidden("Too many uploads. Please try again later.");
  const r = await resolve(db, token, ctx.now);
  if (!r) throw notFound();
  if (!r.open) throw gate(r.closedReason!);
  if (r.link.submitted_at) throw gate("You have already submitted the signed documents. Contact your Relationship Manager to change them.");
  if (!(kind in SIGNED_FOR)) throw invalid("Unknown document.");
  const k = kind as Kind;
  const inPack = await db.query("SELECT 1 FROM document_generation WHERE application_id = $1 AND version_id = $2 AND kind = $3 AND status = 'GENERATED'", [r.app.id, r.link.version_id, k]);
  if (!inPack.rowCount) throw invalid("This document is not part of your pack.");
  return uploadDocument(ctx, { applicationId: r.app.id, category: SIGNED_FOR[k], filename, data }, { allowed: [SIGNED_FOR[k]], linkId: r.link.id });
}

/** The customer submits: every pack document needs its signed copy. The request returns to the RM's queue. */
export async function submitCustomerPack(ctx: Ctx, token: string): Promise<void> {
  if (!(await rateLimit(db, `cpack-submit:${ctx.ip ?? "?"}`, 20, 3600, ctx.now))) throw forbidden("Too many attempts. Please try again later.");
  await withTx(async (tx) => {
    const r = await resolve(tx, token, ctx.now);
    if (!r) throw notFound();
    if (!r.open) throw gate(r.closedReason!);
    const link = (await tx.query<LinkRow>("SELECT * FROM customer_pack_links WHERE id = $1 FOR UPDATE", [r.link.id])).rows[0];
    if (link.submitted_at) return;
    const kinds = (await tx.query<{ kind: Kind }>("SELECT kind FROM document_generation WHERE application_id = $1 AND version_id = $2 AND status = 'GENERATED'", [r.app.id, link.version_id])).rows.map((x) => x.kind);
    const have = (
      await tx.query<{ category: string; scan_status: string }>("SELECT category, scan_status FROM documents WHERE application_id = $1 AND superseded_at IS NULL AND meta->>'linkId' = $2", [r.app.id, link.id])
    ).rows;
    const missing = kinds.filter((k) => !have.some((h) => h.category === SIGNED_FOR[k] && h.scan_status !== "REJECTED"));
    if (missing.length) throw invalid(`Upload the signed copy of: ${missing.map((k) => PACK_LABEL[k]).join(", ")}.`);
    await tx.query("UPDATE customer_pack_links SET submitted_at = $2 WHERE id = $1", [link.id, ctx.now]);
    await audit(tx, ctx, { action: "CUSTOMER_PACK_SUBMITTED", actorRole: "CUSTOMER", applicationId: r.app.id, stage: r.app.stage, details: { linkId: link.id, documents: have.map((h) => h.category) } });
    const task = (await tx.query<{ id: string; assignee_id: string | null }>("SELECT id, assignee_id FROM tasks WHERE application_id = $1 AND status = 'OPEN'", [r.app.id])).rows[0];
    const recipients = new Set<string>([r.app.initiator_id, ...(task?.assignee_id ? [task.assignee_id] : [])]);
    const uh = await unitHeadFor(tx, r.app.id);
    for (const id of recipients)
      await notify(tx, ctx.now, {
        recipientId: id,
        kind: "CUSTOMER_PACK_RETURNED",
        title: `${r.app.ref}: the customer returned the signed documents`,
        body: "The customer signed and submitted the offer pack online. Check the signed copies and continue the pack.",
        applicationId: r.app.id,
        link: `/requests/${r.app.id}#closing-documents`,
        dedupeKey: `cpack-returned:${link.id}:${id}`,
      });
    if (uh) await notify(tx, ctx.now, { recipientId: uh.id, kind: "CUSTOMER_PACK_RETURNED", title: `${r.app.ref}: signed offer pack returned`, body: "The customer signed and submitted the offer pack online.", applicationId: r.app.id, link: `/requests/${r.app.id}`, dedupeKey: `cpack-returned:${link.id}:${uh.id}` });
    const rm = (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [r.app.initiator_id])).rows[0];
    if (rm)
      await enqueueEmail(tx, ctx.now, {
        kind: "CUSTOMER_PACK_RETURNED",
        dedupeKey: `cpack-returned-mail:${link.id}`,
        applicationId: r.app.id,
        to: [rm.email],
        cc: uh ? [uh.email] : [],
        subject: `Signed offer pack returned by the customer — ${r.app.ref}`,
        text: [`The customer returned the signed offer pack for ${r.app.ref} online.`, "", "Open the request in ARAF to check the signed copies and submit the pack.", `${config.appUrl}/requests/${r.app.id}`].join("\n"),
      });
  });
}

/** Requests whose customer has returned the pack online (for queue badges). */
export async function customerReturned(q: Db, appIds: string[]): Promise<Set<string>> {
  if (!appIds.length) return new Set();
  const r = await q.query<{ application_id: string }>(
    `SELECT DISTINCT l.application_id FROM customer_pack_links l JOIN applications a ON a.id = l.application_id
      WHERE l.application_id = ANY($1::uuid[]) AND l.submitted_at IS NOT NULL AND l.version_id = a.current_version_id AND a.stage = 'OFFER_PREPARATION'`,
    [appIds],
  );
  return new Set(r.rows.map((x) => x.application_id));
}

/**
 * The customer signs the offer letter online, in the letter's own signature area. Nothing else in the letter changes:
 * the signed copy is the issued letter with the signature and today's date in the signature area. The customer only
 * confirms they accept and signs; they cannot change any detail.
 */
export async function signOfferOnline(ctx: Ctx, token: string, signaturePng: string, accepted: boolean): Promise<void> {
  if (!(await rateLimit(db, `cpack-sign:${ctx.ip ?? "?"}`, 20, 3600, ctx.now))) throw forbidden("Too many attempts. Please try again later.");
  if (!accepted) throw invalid("Tick the box to confirm you have read the offer letter and accept its terms.");
  decodeSignature(signaturePng);
  await withTx(async (tx) => {
    const r = await resolve(tx, token, ctx.now);
    if (!r) throw notFound();
    if (!r.open) throw gate(r.closedReason!);
    const link = (await tx.query<LinkRow>("SELECT * FROM customer_pack_links WHERE id = $1 FOR UPDATE", [r.link.id])).rows[0];
    if (link.submitted_at) throw gate("You have already submitted the signed documents.");
    const s = await canSignOnline(tx, r.app.id, link.version_id);
    if (!s) throw gate("This offer letter cannot be signed online. Download it, sign it and upload the signed copy.");
    const app = (await tx.query("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [r.app.id])).rows[0];
    const today = lagosDate(ctx.now);
    const [y, m, d] = today.split("-");
    const doc = await storeSignedLetter(tx, ctx, app, s.html, signaturePng, `${d}/${m}/${y}`, { linkId: link.id, issuanceId: s.issuance.id, method: "DIGITAL" }, "CUSTOMER");
    await recordSigned(tx, ctx, app.id, doc.id, "DIGITAL", today);
    await notify(tx, ctx.now, {
      recipientId: app.initiator_id,
      kind: "OFFER_SIGNED",
      title: `${app.ref}: the customer signed the offer letter`,
      body: `The customer signed the offer letter online on ${formatDateOnly(today)}. The signed copy is on the request.`,
      applicationId: app.id,
      link: `/requests/${app.id}#closing-documents`,
      dedupeKey: `offer-signed:${s.issuance.id}`,
    });
  });
}
