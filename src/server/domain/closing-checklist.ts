/**
 * Product-specific closing checklist: the documents that must be on file before the offer and contract pack
 * is submitted, re-checked before disbursement. Configurable per product by the Super Admin; products
 * without a saved checklist use the bank's standard pack.
 */
import { withTx, type Db } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { forbidden, invalid } from "../errors";
import { holdsRole } from "./access";
import { CATEGORY_LABEL, currentCleanDocuments } from "./documents";
import { invoiceConfirmationBlocker } from "./invoice-confirmation";

export interface ChecklistItem {
  code: string;
  required: boolean;
}
/** Documents a checklist may include. */
/** Confirmations the initiator ticks in the closing pack (no document); recorded with name and time. */
export const CONFIRMATION_CODES = ["RM_MONITORING_PLEDGE", "ALTMALL_LINE_OF_BUSINESS", "REPAYMENT_UNDERTAKING", "INSURANCE_TRANSACTIONS"] as const;
export const CONFIRMATION_TEXT: Record<string, string> = {
  RM_MONITORING_PLEDGE: "I pledge to monitor this facility's performance and recovery throughout the tenor.",
  ALTMALL_LINE_OF_BUSINESS: "I confirm the customer's line of business.",
  REPAYMENT_UNDERTAKING: "I confirm the customer has undertaken to repay on time as agreed.",
  INSURANCE_TRANSACTIONS: "I confirm the Takaful insurance debit and both transfers have been completed.",
};
export const isConfirmation = (code: string) => (CONFIRMATION_CODES as readonly string[]).includes(code);
export const CHECKLIST_CANDIDATES = [
  "GENERATED_OFFER", "SIGNED_OFFER", "KYC", "PRE_DISBURSEMENT", "GSI_FORM", "REMITA_MANDATE", "REMITA_ACTIVATION_EVIDENCE", "UNDATED_CHEQUES", "KAFALA_BOND",
  "DOMICILIATION_AGREEMENT", "DOMICILIATION_UNDERTAKING", "PROFORMA_INVOICE", "GUARANTOR_FORM", "PROMOTER_VALID_ID", "ALTMALL_ONBOARDING_EVIDENCE",
  "TRUST_RECEIPT", "SET_OFF_AUTHORITY", "RBE_CONCURRENCE", "LIEN_ON_FINANCED_GOODS", "CUSTOMER_REQUEST_LETTER", "CAC_CERTIFICATE", "CALL_MEMO",
  "BOOKING_MEMO", "CRMS_SCHEDULE",
  "CREDIT_REPORT", "INVOICE_CONFIRMATION_RESPONSE", "INSURANCE_SIGNED", ...CONFIRMATION_CODES,
];
const R = (...codes: string[]) => codes.map((code) => ({ code, required: true }));
const O = (...codes: string[]) => codes.map((code) => ({ code, required: false }));
const CORE = ["GENERATED_OFFER", "SIGNED_OFFER", "KYC", "PRE_DISBURSEMENT", "GSI_FORM"];
export const STANDARD_CHECKLIST: ChecklistItem[] = [...R(...CORE), ...O("REMITA_MANDATE"), ...R("INSURANCE_SIGNED")];

/** ARAF vendor financing follows the bank's full documentation list, in order. Invoice confirmation is optional
 *  here because the invoice-confirmation workflow already blocks disbursement until it is completed. */
export const VENDOR_FINANCING_CHECKLIST: ChecklistItem[] = [
  ...R(
    "GSI_FORM", "CUSTOMER_REQUEST_LETTER", "CAC_CERTIFICATE", "GENERATED_OFFER", "SIGNED_OFFER", "UNDATED_CHEQUES",
    "DOMICILIATION_AGREEMENT", "DOMICILIATION_UNDERTAKING", "RM_MONITORING_PLEDGE", "PROFORMA_INVOICE", "GUARANTOR_FORM",
    "PRE_DISBURSEMENT", "PROMOTER_VALID_ID", "CALL_MEMO", "BOOKING_MEMO", "CRMS_SCHEDULE", "ALTMALL_LINE_OF_BUSINESS", "ALTMALL_ONBOARDING_EVIDENCE",
    "TRUST_RECEIPT", "SET_OFF_AUTHORITY", "REPAYMENT_UNDERTAKING", "RBE_CONCURRENCE", "CREDIT_REPORT",
    "REMITA_ACTIVATION_EVIDENCE", "INSURANCE_SIGNED", "KYC", "KAFALA_BOND", "LIEN_ON_FINANCED_GOODS",
  ),
  ...O("INVOICE_CONFIRMATION_RESPONSE", "REMITA_MANDATE"),
];

/** Default checklists by product and customer category (the bank's documentation requirements). */
export const DEFAULT_CHECKLISTS: Record<string, ChecklistItem[]> = {
  "VENDOR_FINANCING:BUSINESS_OWNER": VENDOR_FINANCING_CHECKLIST,
  "ALT_POWER:BUSINESS_OWNER": [...R(...CORE, "REMITA_MANDATE", "DOMICILIATION_UNDERTAKING", "INSURANCE_SIGNED", "CALL_MEMO", "BOOKING_MEMO", "CRMS_SCHEDULE")],
  "ALT_POWER:SALARY_EARNER": [...R(...CORE, "REMITA_MANDATE", "INSURANCE_SIGNED", "CALL_MEMO", "BOOKING_MEMO", "CRMS_SCHEDULE")],
  "ALT_DRIVE:BUSINESS_OWNER": [...R(...CORE, "REMITA_MANDATE", "INSURANCE_SIGNED", "CALL_MEMO", "BOOKING_MEMO", "CRMS_SCHEDULE")],
  "ALT_DRIVE:SALARY_EARNER": [...R(...CORE, "REMITA_MANDATE", "INSURANCE_SIGNED", "CALL_MEMO", "BOOKING_MEMO", "CRMS_SCHEDULE")],
  WAKEELBOOST: STANDARD_CHECKLIST,
};
export const CHECKLIST_LABELS: Record<string, string> = {
  ...CATEGORY_LABEL,
  GENERATED_OFFER: "Offer letter (prepared by ARAF)",
  PRE_DISBURSEMENT: "Pre-Disbursement Agreement",
  GSI_FORM: "Signed GSI mandate form",
  REMITA_MANDATE: "Signed Remita / direct debit mandate",
  CONTRACT_EVIDENCE: "Structure-specific contracting evidence",
  RM_MONITORING_PLEDGE: "RM pledge to monitor facility performance",
  ALTMALL_LINE_OF_BUSINESS: "Customer's line of business confirmed on Altmall",
  REPAYMENT_UNDERTAKING: "Customer's undertaking to ensure timely repayment",
  INSURANCE_TRANSACTIONS: "Takaful insurance debited and transferred",
};

/** Checklist key: product and customer category for retail (e.g. ALT_POWER:SALARY_EARNER); WAKEELBOOST otherwise. */
export function checklistKey(app: { workflow: string; product_code: string | null; customer_profile?: string | null }) {
  if (app.workflow !== "RETAIL") return "WAKEELBOOST";
  return app.customer_profile ? `${app.product_code}:${app.customer_profile}` : (app.product_code ?? "RETAIL");
}

/** Saved checklist for the key, else one saved for the whole product, else the default for the key, else the standard pack.
 *  The three confirmations are added (required) to any checklist that does not list them; the Super Admin can make one optional. */
export async function checklistItems(q: Db, key: string): Promise<ChecklistItem[]> {
  const product = key.split(":")[0];
  const rows = (await q.query<{ product_code: string; items: ChecklistItem[] }>("SELECT product_code, items FROM closing_checklists WHERE product_code = ANY($1)", [[key, product]])).rows;
  const items = rows.find((r) => r.product_code === key)?.items ?? rows.find((r) => r.product_code === product)?.items ?? DEFAULT_CHECKLISTS[key] ?? STANDARD_CHECKLIST;
  // Insurance confirmation applies while the Super Admin's insurance instruction is switched on.
  const insuranceOn = !!(await q.query<{ enabled: boolean }>("SELECT enabled FROM insurance_settings WHERE id = 1")).rows[0]?.enabled;
  const codes = CONFIRMATION_CODES.filter((c) => c !== "INSURANCE_TRANSACTIONS" || insuranceOn);
  return [...items.filter((i) => i.code !== "INSURANCE_TRANSACTIONS" || insuranceOn), ...codes.filter((c) => !items.some((i) => i.code === c)).map((code) => ({ code, required: true }))];
}

export interface ChecklistStatus {
  code: string;
  label: string;
  required: boolean;
  onFile: boolean;
  /** Tick-box confirmations: who ticked and when. */
  confirmation?: { text: string; by: string | null; at: Date | null };
}

/** The checklist for a request with what is on file (contract evidence is added when the structure has a contract sequence). */
type ChecklistApp = { id: string; workflow: string; product_code: string | null; customer_profile?: string | null };
export async function checklistStatus(q: Db, app: ChecklistApp, contractSequence = false): Promise<ChecklistStatus[]> {
  // Contracting / acquisition evidence is not part of the pack: it is taken at RM disbursement confirmation.
  void contractSequence;
  const items = (await checklistItems(q, checklistKey(app))).filter((i) => i.code !== "CONTRACT_EVIDENCE");
  const cats = new Set((await currentCleanDocuments(q, app.id)).map((d) => d.category));
  const ticks = new Map(
    (await q.query<{ code: string; at: Date; by: string }>("SELECT c.code, c.confirmed_at AS at, s.full_name AS by FROM closing_confirmations c JOIN staff s ON s.id = c.confirmed_by WHERE c.application_id = $1", [app.id])).rows.map((r) => [r.code, r]),
  );
  return items.map((i) => {
    if (!isConfirmation(i.code)) return { code: i.code, label: CHECKLIST_LABELS[i.code] ?? i.code, required: i.required, onFile: cats.has(i.code) };
    const t = ticks.get(i.code);
    return { code: i.code, label: CHECKLIST_LABELS[i.code], required: i.required, onFile: !!t, confirmation: { text: CONFIRMATION_TEXT[i.code], by: t?.by ?? null, at: t?.at ?? null } };
  });
}

export async function missingRequired(q: Db, app: ChecklistApp, contractSequence = false): Promise<string[]> {
  return (await checklistStatus(q, app, contractSequence)).filter((i) => i.required && !i.onFile).map((i) => i.label);
}

/** Disbursement readiness: the closing checklist and the invoice confirmation. */
export async function disbursementBlockers(q: Db, app: ChecklistApp, contractSequence = false): Promise<string[]> {
  const out: string[] = [];
  const miss = await missingRequired(q, app, contractSequence);
  if (miss.length) out.push(`Missing from the closing pack: ${miss.join(", ")}.`);
  const ic = await invoiceConfirmationBlocker(q, app.id);
  if (ic) out.push(ic);
  return out;
}

export async function saveChecklist(ctx: Ctx, key: string, items: ChecklistItem[], reason: string) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  if (reason.trim().length < 20) throw invalid("Give a reason of at least 20 characters.", { reason: "Give a reason of at least 20 characters." });
  const clean = items.filter((i) => CHECKLIST_CANDIDATES.includes(i.code));
  if (!clean.some((i) => i.code === "SIGNED_OFFER" && i.required)) throw invalid("The signed offer letter must stay required.");
  await withTx(async (tx) => {
    if (!(await holdsRole(tx, actor.staffId, "SUPER_ADMIN"))) throw forbidden();
    const before = await checklistItems(tx, key);
    await tx.query(
      `INSERT INTO closing_checklists (product_code, items, updated_by, updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (product_code) DO UPDATE SET items = EXCLUDED.items, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(clean), actor.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "CLOSING_CHECKLIST_CHANGED", actorRole: "SUPER_ADMIN", reason: reason.trim(), details: { product: key, previous: before, next: clean } });
  });
}

/** Stages at which the initiator can tick or untick a closing confirmation. */
export const CONFIRMATION_STAGES = ["OFFER_PREPARATION", "DISBURSEMENT_CORRECTION"];

/** The initiator ticks (or unticks) a closing-pack confirmation. Audited. */
export async function setClosingConfirmation(ctx: Ctx, appId: string, code: string, confirmed: boolean) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  if (!isConfirmation(code)) throw invalid("Unknown confirmation.");
  await withTx(async (tx) => {
    const app = (await tx.query<{ initiator_id: string; stage: string }>("SELECT initiator_id, stage FROM applications WHERE id = $1 FOR UPDATE", [appId])).rows[0];
    if (!app) throw forbidden();
    if (app.initiator_id !== actor.staffId) throw forbidden("Only the initiator can give this confirmation.");
    if (!CONFIRMATION_STAGES.includes(app.stage)) throw invalid("Confirmations can be changed while the offer pack is being prepared or corrected.");
    if (confirmed && code === "INSURANCE_TRANSACTIONS") {
      const ev = await tx.query("SELECT 1 FROM documents WHERE application_id = $1 AND category = 'INSURANCE_PAYMENT_EVIDENCE' AND superseded_at IS NULL AND scan_status <> 'REJECTED' AND purged_at IS NULL", [appId]);
      if (!ev.rowCount) throw invalid("Upload the evidence of the Takaful insurance payment before you confirm.");
    }
    if (confirmed) {
      await tx.query("INSERT INTO closing_confirmations (application_id, code, confirmed_by, confirmed_at) VALUES ($1,$2,$3,$4) ON CONFLICT (application_id, code) DO NOTHING", [appId, code, actor.staffId, ctx.now]);
    } else {
      await tx.query("DELETE FROM closing_confirmations WHERE application_id = $1 AND code = $2", [appId, code]);
    }
    await audit(tx, ctx, { action: confirmed ? "CLOSING_CONFIRMATION_GIVEN" : "CLOSING_CONFIRMATION_WITHDRAWN", applicationId: appId, details: { code, text: CONFIRMATION_TEXT[code] } });
  });
}
