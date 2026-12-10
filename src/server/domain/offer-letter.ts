/**
 * Offer letters from the bank's approved template (Dec 2026). The template is read-only: only its {{fields}} are
 * filled, and every letter is checked against the template before it can be sent:
 *   - the letter matches the template word for word outside the fields;
 *   - no field is left unfilled, and every required field has a value;
 *   - a field repeated in the letter has the same value everywhere;
 *   - figures in words match the figures, and the selling price, mark-up and APR agree;
 *   - no value is longer than the space the template gives it.
 * The customer's signature and the signature date go only into the template's own signature area.
 * Nothing here drafts or rewrites wording.
 */
import { escapeHtml } from "./offer";
import { nairaInWords } from "../words";

/** Markers left in the issued letter for the customer's signature area; replaced only when the customer signs. */
export const SIGN_CUSTOMER = '<span data-araf-sign="customer"></span>';
export const SIGN_DATE = '<span data-araf-sign="date"></span>';
/** Fields that are left blank in the issued letter (filled by hand, or by the customer when signing). */
export const BLANK_FIELDS = new Set([
  // Optional on the letter (bank instruction, 9 Dec 2026): left blank when the customer has no TIN on record.
  "tin",
  "bank_signature_1",
  "bank_signature_2",
  "witness_name",
  "witness_occupation",
  "witness_address",
  "witness_signature",
  "takaful_choice_salam",
  "takaful_choice_jaiz",
  "takaful_choice_hilal",
  "takaful_choice_crown",
]);
/** Fields whose value is markup, inserted as is (the signature area and the bank's letterhead images). */
export const RAW_FIELDS = new Set(["customer_signature", "signature_date", "asset_nifi", "asset_altbank", "asset_footer"]);

/** Longest value each field's space holds on the letter (characters); anything longer is held for resolution. */
const MAX_LEN: Record<string, number> = {
  customer_name: 140,
  customer_address: 160,
  purpose: 110,
  cost_price_words: 120,
  selling_price_words: 140,
  bank_signatory_1_name: 40,
  bank_signatory_2_name: 40,
  bank_signatory_1_title: 40,
  bank_signatory_2_title: 40,
  bvn: 11,
  tin: 20,
  offer_date: 32,
};
const DEFAULT_MAX = 60;

export const FIELD_LABELS: Record<string, string> = {
  offer_date: "letter date",
  customer_name: "customer's legal name",
  customer_address: "customer's address",
  bvn: "Bank Verification Number",
  tin: "Tax Identification Number",
  cost_price: "cost price",
  cost_price_words: "cost price in words",
  markup_rate: "mark-up rate",
  selling_price: "selling price",
  selling_price_words: "selling price in words",
  apr: "annual percentage rate",
  tenor_months: "tenor",
  purpose: "purpose",
  instalment_amount: "monthly instalment",
  takaful_rate: "takaful rate",
  stamp_duty_rate: "stamp duty rate",
  takaful_choice_noor: "takaful company",
  bank_signatory_1_name: "Team Lead's name",
  bank_signatory_1_title: "Team Lead's title",
  bank_signatory_2_name: "Unit Head's name",
  bank_signatory_2_title: "Unit Head's title",
  total_markup: "total mark-up",
  total_markup_plain: "cost of facility",
  cost_price_plain: "facility amount",
  payments_per_year: "payments in a year",
  total_payments: "total number of payments",
  markup_rate_2dp: "mark-up rate",
  total_fees: "total fees and charges",
  stamp_duty_amount: "stamp duty",
  takaful_amount: "takaful contribution",
};
export const fieldLabel = (k: string) => FIELD_LABELS[k] ?? k.replace(/_/g, " ");

export interface LetterIssue {
  code: "TEMPLATE_MISMATCH" | "UNFILLED" | "MISSING" | "INCONSISTENT_REPEAT" | "WORDS_MISMATCH" | "FIGURES_MISMATCH" | "TOO_LONG";
  field?: string;
  message: string;
}

/** Fill a template: escape every value except the raw fields; unknown fields stay visible (and fail the checks). */
export function fillTemplate(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{([a-z0-9_]+)\}\}/g, (m, k: string) => (k in values ? (RAW_FIELDS.has(k) ? values[k] : escapeHtml(values[k])) : m));
}

const unescapeHtml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/**
 * Read back each field's value from a filled letter, or null if the letter differs from the template outside the
 * fields. The template's fixed text is matched piece by piece, in order (each field ends where the next piece of the
 * template's own text begins); the letter must start and end with the template's text.
 */
export function readFields(templateBody: string, filled: string): { values: Map<string, string[]> } | null {
  const parts = templateBody.split(/\{\{([a-z0-9_]+)\}\}/);
  const values = new Map<string, string[]>();
  if (!filled.startsWith(parts[0])) return null;
  let pos = parts[0].length;
  for (let i = 1; i < parts.length; i += 2) {
    const key = parts[i];
    const lit = parts[i + 1];
    const last = i + 2 >= parts.length;
    let end: number;
    if (last) {
      if (!filled.endsWith(lit) || filled.length - lit.length < pos) return null;
      end = filled.length - lit.length;
    } else if (lit === "") end = pos;
    else {
      end = filled.indexOf(lit, pos);
      if (end < 0) return null;
    }
    values.set(key, [...(values.get(key) ?? []), filled.slice(pos, end)]);
    pos = end + lit.length;
  }
  return parts.length === 1 && filled !== parts[0] ? null : { values };
}

const koboOf = (s: string): number | null => {
  const m = /^\s*[₦N]?\s*([\d,]+(?:\.\d{1,2})?)\s*$/.exec(s);
  if (!m) return null;
  return Math.round(Number(m[1].replace(/,/g, "")) * 100);
};
const pctOf = (s: string): number | null => {
  const m = /^\s*([\d.]+)\s*%\s*$/.exec(s);
  return m ? Number(m[1]) : null;
};

/** Every check a letter must pass before it is sent. Empty = ready. */
export function checkLetter(templateBody: string, filled: string): LetterIssue[] {
  const issues: LetterIssue[] = [];
  const read = readFields(templateBody, filled);
  if (!read) return [{ code: "TEMPLATE_MISMATCH", message: "The letter does not match the approved template outside its fields. It was not sent." }];
  const one = (k: string) => unescapeHtml(read.values.get(k)?.[0] ?? "");
  for (const [k, vals] of read.values) {
    const text = unescapeHtml(vals[0]);
    if (vals.some((v) => v !== vals[0])) issues.push({ code: "INCONSISTENT_REPEAT", field: k, message: `The ${fieldLabel(k)} is not the same everywhere it appears.` });
    if (/\{\{[a-z0-9_]+\}\}/.test(vals[0])) {
      issues.push({ code: "UNFILLED", field: k, message: `The ${fieldLabel(k)} was not filled.` });
      continue;
    }
    if (RAW_FIELDS.has(k)) continue;
    if (!BLANK_FIELDS.has(k) && !text.trim()) issues.push({ code: "MISSING", field: k, message: `The ${fieldLabel(k)} is missing on the facility record.` });
    const max = MAX_LEN[k] ?? DEFAULT_MAX;
    if (text.length > max) issues.push({ code: "TOO_LONG", field: k, message: `The ${fieldLabel(k)} is ${text.length} characters; its space on the letter holds ${max}. It needs resolving before the letter is sent.` });
  }
  for (const [fig, words] of [["cost_price", "cost_price_words"], ["selling_price", "selling_price_words"]] as const) {
    if (!read.values.has(fig) || !read.values.has(words)) continue;
    const kobo = koboOf(one(fig));
    if (kobo === null) issues.push({ code: "FIGURES_MISMATCH", field: fig, message: `The ${fieldLabel(fig)} is not a valid amount.` });
    else if (nairaInWords(kobo).toLowerCase() !== one(words).trim().toLowerCase())
      issues.push({ code: "WORDS_MISMATCH", field: words, message: `The ${fieldLabel(words)} does not match the figure ${one(fig)}.` });
  }
  const cost = koboOf(one("cost_price"));
  const sell = koboOf(one("selling_price"));
  const markup = read.values.has("total_markup") ? koboOf(one("total_markup")) : null;
  if (cost !== null && sell !== null && markup !== null && cost + markup !== sell)
    issues.push({ code: "FIGURES_MISMATCH", field: "selling_price", message: "The selling price is not the cost price plus the mark-up." });
  if (read.values.has("apr") && cost && markup !== null) {
    const fees = read.values.has("total_fees") ? koboOf(one("total_fees")) ?? 0 : 0;
    const n = Number(one("payments_per_year"));
    const N = Number(one("total_payments"));
    const apr = pctOf(one("apr").replace(/[()]/g, ""));
    if (n && N && apr !== null) {
      const expect = Math.round(((2 * n * (markup + fees)) / (cost * (N + 1))) * 10000) / 100;
      if (Math.abs(expect - apr) > 0.005) issues.push({ code: "FIGURES_MISMATCH", field: "apr", message: `The APR (${apr}%) does not match the letter's own formula (${expect.toFixed(2)}%).` });
    }
  }
  return issues;
}

/** The letter as signed: only the customer's signature area changes. */
export function signLetter(issued: string, signaturePng: string, dateText: string): string {
  if (!issued.includes(SIGN_CUSTOMER)) throw new Error("This letter has no customer signature area.");
  const img = `<img data-araf-signed="customer" src="${signaturePng}" alt="Customer's signature" style="height:16mm;max-width:60mm;vertical-align:bottom">`;
  return issued.split(SIGN_CUSTOMER).join(img).split(SIGN_DATE).join(`<span data-araf-signed="date">${escapeHtml(dateText)}</span>`);
}

/** The template supports signing in place when it marks the customer's signature area. */
export const signableTemplate = (body: string) => body.includes("{{customer_signature}}");

/** "9th of December 2026", as the bank writes the letter date. */
export function letterDate(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "long", year: "numeric" }).formatToParts(d);
  const day = Number(parts.find((p) => p.type === "day")!.value);
  const month = parts.find((p) => p.type === "month")!.value;
  const year = parts.find((p) => p.type === "year")!.value;
  const suf = day % 100 >= 11 && day % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `${day}${day % 10 > 3 ? "th" : suf} of ${month} ${year}`;
}
