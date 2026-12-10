/**
 * Takaful insurance instruction shown to the initiator after final approval: debit 1% of the approved amount from
 * the customer's AltBank account to the Wakeel Insurance Collections Account, then transfer 0.5% to the insurance
 * partner and the remaining balance to the remainder account. ARAF does not move money (it never connects to core
 * banking): it computes the figures from the approved terms, prompts the initiator, and records their confirmation.
 * Account details and rates are Super Admin settings (insurance_settings), not code.
 */
import type { Db, Tx } from "../db";
import { approvedRetailAssessment } from "./retail";
import { formatKobo } from "../money";
import { notify } from "./notifications";
import { enqueueEmail } from "../notify/outbox";
import { config } from "../config";

export interface InsuranceSettings {
  updated_at?: Date;
  updated_by?: string | null;
  enabled: boolean;
  total_bp: number;
  partner_bp: number;
  collections_account_no: string;
  collections_account_name: string;
  partner_account_name: string;
  partner_bank: string;
  partner_account_no: string;
  remainder_account_no: string;
  narration_prefix: string;
}

export async function insuranceSettings(q: Db): Promise<InsuranceSettings | null> {
  return (await q.query<InsuranceSettings>("SELECT * FROM insurance_settings WHERE id = 1")).rows[0] ?? null;
}

/** Split in kobo: the partner share is rounded down, the remainder takes the balance, so the parts add up to the debit. */
export function insuranceSplit(approvedKobo: number, s: Pick<InsuranceSettings, "total_bp" | "partner_bp">) {
  const total = Math.round((approvedKobo * s.total_bp) / 10_000);
  const partner = Math.floor((approvedKobo * s.partner_bp) / 10_000);
  return { totalKobo: total, partnerKobo: Math.min(partner, total), remainderKobo: total - Math.min(partner, total) };
}

const pct = (bp: number) => `${(bp / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}%`;
const isAltBank = (bank: string | null | undefined) => /alternative\s*bank|altbank/i.test(bank ?? "");

export interface InsuranceInstruction {
  applicationId: string;
  ref: string;
  customer: string;
  approvedKobo: number;
  split: ReturnType<typeof insuranceSplit>;
  settings: InsuranceSettings;
  /** The customer's AltBank account (from the repayment account when it is with The Alternative Bank). */
  customerAccount: { number: string; name: string } | null;
  narration: string;
  lines: string[];
  text: string;
  confirmed: { by: string; at: Date } | null;
  /** Evidence of payment uploaded by the initiator (required before confirming). */
  evidence: { id: string; filename: string; at: Date }[];
}

async function approvedAmountKobo(q: Db, app: { id: string; workflow: string; requested_amount_kobo: string | number | null }): Promise<number> {
  if (app.workflow === "RETAIL") {
    const a = await approvedRetailAssessment(q, app.id);
    const p = (a?.inputs as { principalKobo?: number } | undefined)?.principalKobo;
    if (p) return Number(p);
  }
  return Number(app.requested_amount_kobo ?? 0);
}

export async function insuranceInstruction(q: Db, appId: string): Promise<InsuranceInstruction | null> {
  const s = await insuranceSettings(q);
  if (!s?.enabled) return null;
  const app = (await q.query("SELECT id, ref, workflow, customer_name, requested_amount_kobo, repayment_account FROM applications WHERE id = $1", [appId])).rows[0];
  if (!app) return null;
  const approvedKobo = await approvedAmountKobo(q, app);
  const split = insuranceSplit(approvedKobo, s);
  const ra = app.repayment_account as { bankName?: string; accountNumber?: string; accountName?: string } | null;
  const customerAccount = ra?.accountNumber && isAltBank(ra.bankName) ? { number: ra.accountNumber, name: ra.accountName ?? app.customer_name } : null;
  const customer = app.customer_name ?? "the customer";
  const narration = `${s.narration_prefix} ${customer}`.trim();
  const lines = [
    `Debit ${formatKobo(split.totalKobo)} (${pct(s.total_bp)} of the approved amount of ${formatKobo(approvedKobo)}) from the customer's AltBank account${customerAccount ? ` ${customerAccount.number} (${customerAccount.name})` : " (not yet recorded on ARAF)"} and credit the funds to ${s.collections_account_no} – ${s.collections_account_name}.`,
    `From the ${s.collections_account_name} ${s.collections_account_no}, transfer ${formatKobo(split.partnerKobo)} (${pct(s.partner_bp)} of the approved amount) to the insurance partner: Account Name: ${s.partner_account_name}; Bank: ${s.partner_bank}; Account Number: ${s.partner_account_no}.`,
    `Transfer the remaining balance of ${formatKobo(split.remainderKobo)} (${pct(s.total_bp - s.partner_bp)} of the approved amount) to account ${s.remainder_account_no} (Mandatory).`,
  ];
  const text = [...lines.map((l, i) => `${i + 1}. ${l}`), "", "We would appreciate your prompt assistance and confirmation once the transactions have been completed.", `Narration: ${narration}`].join("\n");
  const c = (await q.query<{ by: string; at: Date }>("SELECT s.full_name AS by, c.confirmed_at AS at FROM closing_confirmations c JOIN staff s ON s.id = c.confirmed_by WHERE c.application_id = $1 AND c.code = 'INSURANCE_TRANSACTIONS'", [appId])).rows[0] ?? null;
  const evidence = (
    await q.query<{ id: string; filename: string; at: Date }>(
      "SELECT id, filename, uploaded_at AS at FROM documents WHERE application_id = $1 AND category = 'INSURANCE_PAYMENT_EVIDENCE' AND superseded_at IS NULL AND scan_status <> 'REJECTED' AND purged_at IS NULL ORDER BY uploaded_at",
      [appId],
    )
  ).rows;
  return { applicationId: appId, ref: app.ref, customer, approvedKobo, split, settings: s, customerAccount, narration, lines, text, confirmed: c, evidence };
}

/** At final approval: tell the initiator (in-app and e-mail) that insurance must be processed and confirmed. */
export async function promptInsurance(tx: Tx, appId: string, now: Date) {
  const s = await insuranceSettings(tx);
  if (!s?.enabled) return;
  const app = (await tx.query<{ ref: string; initiator_id: string; email: string; full_name: string; customer_name: string | null }>(
    "SELECT a.ref, a.initiator_id, s.email, s.full_name, a.customer_name FROM applications a JOIN staff s ON s.id = a.initiator_id WHERE a.id = $1",
    [appId],
  )).rows[0];
  if (!app) return;
  const link = `/requests/${appId}#insurance`;
  await notify(tx, now, {
    recipientId: app.initiator_id,
    kind: "INSURANCE_TO_CONFIRM",
    title: `Important: process Takaful insurance for ${app.ref}`,
    body: `Final approval is in for ${app.customer_name ?? app.ref}. Arrange the ${pct(s.total_bp)} insurance debit and the two transfers shown on ARAF, then upload the evidence of payment and confirm on the platform. The pack cannot go forward until you confirm.`,
    applicationId: appId,
    link,
    dedupeKey: `insurance-prompt:${appId}`,
  });
  await enqueueEmail(tx, now, {
    kind: "INSURANCE_TO_CONFIRM",
    dedupeKey: `insurance-prompt:${appId}`,
    applicationId: appId,
    to: [app.email],
    subject: `Important: Takaful insurance to process for ${app.ref}`,
    text: [
      `Dear ${app.full_name},`,
      "",
      `Final approval has been given for ${app.customer_name ?? "the customer"} (${app.ref}).`,
      `Please arrange the ${pct(s.total_bp)} Takaful insurance debit and the two transfers. The exact amounts, accounts and narration are on the request in ARAF:`,
      `${config.appUrl}${link}`,
      "",
      "Once the transactions are completed, upload the evidence of payment and confirm on ARAF. The offer pack cannot go forward until you do.",
    ].join("\n"),
  });
}

/** Super Admin changes the insurance instruction settings. Reason required; audited with the previous values. */
export async function saveInsuranceSettings(
  ctx: import("../context").Ctx,
  p: { enabled: boolean; totalPercent: string; partnerPercent: string; collectionsAccountNo: string; collectionsAccountName: string; partnerAccountName: string; partnerBank: string; partnerAccountNo: string; remainderAccountNo: string; narrationPrefix: string; reason: string },
) {
  const { withTx } = await import("../db");
  const { audit } = await import("../audit");
  const { forbidden, invalid } = await import("../errors");
  const { holdsRole } = await import("./access");
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const f: Record<string, string> = {};
  const bp = (v: string, k: string) => {
    const n = Number(v.trim());
    if (!/^\d+(\.\d{1,2})?$/.test(v.trim()) || n < 0 || n > 100) {
      f[k] = "Enter a percentage between 0 and 100 (up to two decimals).";
      return 0;
    }
    return Math.round(n * 100);
  };
  const total = bp(p.totalPercent, "totalPercent");
  const partner = bp(p.partnerPercent, "partnerPercent");
  if (!f.partnerPercent && !f.totalPercent && partner > total) f.partnerPercent = "The insurance partner's share cannot be more than the total debit.";
  const t = (v: string, k: string, label: string, max = 120) => {
    const x = v.trim();
    if (!x) f[k] = `Enter the ${label}.`;
    else if (x.length > max) f[k] = `Keep the ${label} under ${max} characters.`;
    return x;
  };
  const acct = (v: string, k: string, label: string) => {
    const x = t(v, k, label, 30).toUpperCase();
    if (x && !/^[A-Z0-9]{6,30}$/.test(x)) f[k] = `Enter the ${label} as letters and digits only.`;
    return x;
  };
  const next = {
    enabled: p.enabled,
    total_bp: total,
    partner_bp: partner,
    collections_account_no: acct(p.collectionsAccountNo, "collectionsAccountNo", "collections account number"),
    collections_account_name: t(p.collectionsAccountName, "collectionsAccountName", "collections account name"),
    partner_account_name: t(p.partnerAccountName, "partnerAccountName", "insurance partner's account name"),
    partner_bank: t(p.partnerBank, "partnerBank", "insurance partner's bank"),
    partner_account_no: acct(p.partnerAccountNo, "partnerAccountNo", "insurance partner's account number"),
    remainder_account_no: acct(p.remainderAccountNo, "remainderAccountNo", "remaining-balance account number"),
    narration_prefix: t(p.narrationPrefix, "narrationPrefix", "narration", 40),
  };
  if (p.reason.trim().length < 20) f.reason = "Give a reason of at least 20 characters.";
  if (Object.keys(f).length) throw invalid("Check the insurance settings.", f);
  await withTx(async (tx) => {
    if (!(await holdsRole(tx, actor.staffId, "SUPER_ADMIN"))) throw forbidden();
    const before = await insuranceSettings(tx);
    await tx.query(
      `UPDATE insurance_settings SET enabled = $1, total_bp = $2, partner_bp = $3, collections_account_no = $4, collections_account_name = $5,
              partner_account_name = $6, partner_bank = $7, partner_account_no = $8, remainder_account_no = $9, narration_prefix = $10,
              updated_by = $11, updated_at = $12 WHERE id = 1`,
      [next.enabled, next.total_bp, next.partner_bp, next.collections_account_no, next.collections_account_name, next.partner_account_name, next.partner_bank, next.partner_account_no, next.remainder_account_no, next.narration_prefix, actor.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "INSURANCE_SETTINGS_CHANGED", actorRole: "SUPER_ADMIN", reason: p.reason.trim(), details: { previous: before, next } });
  });
}

/**
 * Before submission the RM is shown the insurance amount and confirms the customer was told to fund their AltBank
 * account with it. The amount is recomputed here from the saved request and the current settings (never taken from
 * the browser) and recorded on the request's audit trail. Returns null when the insurance instruction is off.
 */
export async function insuranceFundingQuote(q: Db, applicationId: string) {
  const s = await insuranceSettings(q);
  if (!s?.enabled) return null;
  const a = (await q.query<{ requested_amount_kobo: string | null }>("SELECT requested_amount_kobo FROM applications WHERE id = $1", [applicationId])).rows[0];
  const requested = Number(a?.requested_amount_kobo ?? 0);
  if (!requested) return null;
  return { requestedKobo: requested, totalBp: s.total_bp, insuranceKobo: insuranceSplit(requested, s).totalKobo };
}

export async function recordInsuranceFundingAdvice(ctx: import("../context").Ctx, applicationId: string, quote: NonNullable<Awaited<ReturnType<typeof insuranceFundingQuote>>>) {
  const { withTx } = await import("../db");
  const { audit } = await import("../audit");
  await withTx(async (tx) => {
    await audit(tx, ctx, {
      action: "INSURANCE_FUNDING_ADVISED",
      applicationId,
      reason: `Customer told to credit their AltBank account with ${formatKobo(quote.insuranceKobo)} (${pct(quote.totalBp)} of ${formatKobo(quote.requestedKobo)} requested) for Takaful insurance.`,
      details: { insuranceKobo: quote.insuranceKobo, requestedKobo: quote.requestedKobo, rateBp: quote.totalBp },
    });
  });
}
