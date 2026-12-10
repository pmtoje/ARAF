/**
 * ARAF Intelligence: the request's documents against the credit calculator (rules only; nothing leaves ARAF).
 *
 * Compares what the RM entered in the calculator with what the uploaded credit documents show, using what ARAF
 * already holds: the Periculum statement analysis (recognised income, repayments to other lenders, DSR on statement
 * income, maximum eligible amount, integrity signals) and each document's recorded period. Advisory only: the
 * findings are shown in the review report for the RM and the reviewers and never change the verdict.
 */
import type { Db } from "../db";
import { formatKobo } from "../money";
import type { AppRow } from "./assignment";

export type FindingLevel = "OK" | "WATCH" | "FLAG" | "NA";
export interface Finding {
  key: string;
  area: "Income" | "Obligations" | "Affordability" | "Documents" | "Asset";
  title: string;
  calculator: string | null;
  documents: string | null;
  level: FindingLevel;
  note: string;
  source: string;
}

const naira = (k: number) => formatKobo(Math.round(k));
const pct = (x: number) => `${x.toFixed(1)}%`;
const MONTH = 30.44 * 86_400_000;
const monthsBetween = (from: string, to: string) => Math.max(0, (new Date(to).getTime() - new Date(from).getTime()) / MONTH);

interface CalcOut {
  dsr?: { percent: string | number; maxPercent: string | number | null; denominatorKobo?: number; denominatorLabel?: string } | null;
  existingMonthlyKobo?: number;
}

export async function documentFindings(q: Db, app: AppRow, statementsPending: boolean): Promise<Finding[]> {
  const out: Finding[] = [];
  const assessment = (
    await q.query<{ inputs: { principalKobo?: number | null; tenorMonths?: number | null }; outputs: CalcOut }>(
      "SELECT inputs, outputs FROM retail_assessments WHERE application_id = $1 AND kind = 'PRELIMINARY' AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1",
      [app.id],
    )
  ).rows[0];
  const data = ((await q.query<{ data: Record<string, unknown> }>("SELECT data FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0]?.data ?? {}) as {
    requestedAmountKobo?: number | null;
    assetCostKobo?: number | null;
    equityContributionKobo?: number | null;
    incomeBasisKobo?: number | null;
    salaryHistory?: { month: string; amountKobo: number }[];
  };
  const calcIncome = Number(assessment?.outputs?.dsr?.denominatorKobo ?? 0) || null;
  const calcIncomeLabel = assessment?.outputs?.dsr?.denominatorLabel ?? "Monthly income used";
  const calcDsr = assessment?.outputs?.dsr ? Number(assessment.outputs.dsr.percent) : null;
  const dsrMax = assessment?.outputs?.dsr?.maxPercent != null ? Number(assessment.outputs.dsr.maxPercent) : null;
  const calcObligations = Number(assessment?.outputs?.existingMonthlyKobo ?? 0);
  const principal = Number(assessment?.inputs?.principalKobo ?? data.requestedAmountKobo ?? 0) || null;

  // ---- What the statements show (Periculum), when an analysis of the current statements is complete.
  const { reliableAnalysis } = await import("./fi-governance");
  const analysis = await reliableAnalysis(q, app.id);
  const { savedRecommendation } = await import("./credit-recommendation");
  const rec = analysis ? await savedRecommendation(q, analysis.id) : null;
  const waiting = statementsPending ? "Statement analysis is running" : "No completed statement analysis";
  const src = "Calculator and Periculum statement analysis";

  // Income
  if (rec?.income.monthlyKobo && calcIncome) {
    const ratio = rec.income.monthlyKobo / calcIncome;
    const gap = (1 - ratio) * 100;
    out.push({
      key: "INCOME",
      area: "Income",
      title: "Monthly income",
      calculator: `${naira(calcIncome)} (${calcIncomeLabel.toLowerCase()})`,
      documents: `${naira(rec.income.monthlyKobo)} recognised from statements`,
      level: ratio >= 0.9 ? "OK" : ratio >= 0.75 ? "WATCH" : "FLAG",
      note: ratio >= 0.9 ? "The statements support the income used in the calculator." : `The statements show ${pct(gap)} less than the calculator uses. Check the source of the difference (cash sales, a second account, seasonality).`,
      source: src,
    });
  } else out.push({ key: "INCOME", area: "Income", title: "Monthly income", calculator: calcIncome ? naira(calcIncome) : null, documents: null, level: "NA", note: `${waiting}: income cannot be compared yet.`, source: src });

  // DSR on statement income
  if (rec?.dsr.percent != null && calcDsr != null) {
    const s = Number(rec.dsr.percent);
    const limit = rec.dsr.thresholdPercent != null ? Number(rec.dsr.thresholdPercent) : dsrMax;
    out.push({
      key: "DSR_STATEMENTS",
      area: "Affordability",
      title: "Debt service ratio",
      calculator: `${pct(calcDsr)} on declared income`,
      documents: `${pct(s)} on statement income`,
      level: rec.dsr.pass === false ? "FLAG" : limit && s >= limit * 0.9 ? "WATCH" : "OK",
      note: rec.dsr.pass === false ? `On the income the statements show, the repayment is above the ${limit ?? "—"}% limit.` : limit && s >= limit * 0.9 ? "Within the limit on statement income, but close to it." : "Within the limit on both the declared and the statement income.",
      source: src,
    });
  }

  // Other lenders' repayments
  if (rec) {
    const detected = rec.obligations.detectedMonthlyKobo;
    const level: FindingLevel = detected <= calcObligations ? "OK" : calcObligations === 0 || detected > calcObligations * 1.25 ? "FLAG" : "WATCH";
    out.push({
      key: "OBLIGATIONS",
      area: "Obligations",
      title: "Repayments to other lenders",
      calculator: `${naira(calcObligations)} a month declared`,
      documents: `${naira(detected)} a month seen in statements`,
      level,
      note: rec.obligations.reconciliationNote ?? (level === "OK" ? "Declared obligations cover the repayments seen in the statements." : "The statements show repayments that were not declared in the calculator."),
      source: src,
    });
  } else out.push({ key: "OBLIGATIONS", area: "Obligations", title: "Repayments to other lenders", calculator: `${naira(calcObligations)} a month declared`, documents: null, level: "NA", note: `${waiting}: obligations cannot be compared yet.`, source: src });

  // Amount the statements support
  if (rec?.maxEligiblePrincipalKobo != null && principal) {
    const max = rec.maxEligiblePrincipalKobo;
    out.push({
      key: "CAPACITY",
      area: "Affordability",
      title: "Amount the statements support",
      calculator: `${naira(principal)} requested`,
      documents: `Up to ${naira(max)}`,
      level: principal <= max ? "OK" : principal <= max * 1.1 ? "WATCH" : "FLAG",
      note: principal <= max ? "The requested amount is within what the statements support." : `The statements support up to ${naira(max)}; the request is ${naira(principal - max)} above that.`,
      source: src,
    });
  }

  // ---- Document periods against the product's requirement
  const { effectiveConfig } = await import("./products");
  const cfg = app.product_code ? await effectiveConfig(q, app.product_code, new Date()) : null;
  const rules = cfg && app.customer_profile ? (cfg.config.profiles as Record<string, { statementMonths?: number | null; payslipMonths?: number | null }>)[app.customer_profile] : undefined;
  const docs = (await q.query<{ category: string; meta: { coverageFrom?: string; coverageTo?: string } }>("SELECT category, meta FROM documents WHERE application_id = $1 AND superseded_at IS NULL AND scan_status = 'CLEAN' AND purged_at IS NULL", [app.id])).rows;
  const ref = app.submitted_at ? new Date(app.submitted_at) : new Date();
  const period = (cat: string) => {
    const withDates = docs.filter((d) => d.category === cat && d.meta?.coverageFrom && d.meta?.coverageTo);
    if (!withDates.length) return null;
    const from = withDates.map((d) => d.meta.coverageFrom!).sort()[0];
    const to = withDates.map((d) => d.meta.coverageTo!).sort().at(-1)!;
    return { from, to, months: monthsBetween(from, to), ageDays: (ref.getTime() - new Date(to).getTime()) / 86_400_000, count: withDates.length };
  };
  const st = period("BANK_STATEMENT");
  if (st || rules?.statementMonths) {
    const need = rules?.statementMonths ?? null;
    const short = need != null && st != null && st.months + 0.5 < need;
    const stale = st != null && st.ageDays > 35;
    out.push({
      key: "STATEMENT_PERIOD",
      area: "Documents",
      title: "Bank statement period",
      calculator: need != null ? `${need} months required` : null,
      documents: st ? `${Math.round(st.months)} months, to ${st.to}` : "No statement period recorded",
      level: !st || short ? "FLAG" : stale ? "WATCH" : "OK",
      note: !st ? "No bank statement with a recorded period is on file." : short ? `The statements cover about ${Math.round(st.months)} of the ${need} months the product requires.` : stale ? `The latest statement ends ${Math.round(st.ageDays)} days before submission; a more recent one is usually expected.` : "The statements cover the required period and are recent.",
      source: "Document periods and product rules",
    });
  }
  if (rules?.payslipMonths) {
    const ps = period("PAYSLIP");
    const count = docs.filter((d) => d.category === "PAYSLIP").length;
    out.push({
      key: "PAYSLIPS",
      area: "Documents",
      title: "Payslips",
      calculator: `${rules.payslipMonths} months required`,
      documents: `${count} on file${ps ? `, latest to ${ps.to}` : ""}`,
      level: count < rules.payslipMonths ? "FLAG" : ps && ps.ageDays > 45 ? "WATCH" : "OK",
      note: count < rules.payslipMonths ? `${rules.payslipMonths - count} payslip${rules.payslipMonths - count === 1 ? "" : "s"} short of the requirement.` : ps && ps.ageDays > 45 ? "The latest payslip is more than 45 days old." : "Payslips cover the required months.",
      source: "Document periods and product rules",
    });
  }

  // Declared salary history against the income used
  const hist = data.salaryHistory ?? [];
  if (hist.length && data.incomeBasisKobo) {
    const avg = hist.reduce((s, h) => s + h.amountKobo, 0) / hist.length;
    const diff = Math.abs(avg - data.incomeBasisKobo) / data.incomeBasisKobo;
    out.push({
      key: "SALARY_HISTORY",
      area: "Income",
      title: "Salary history",
      calculator: `${naira(data.incomeBasisKobo)} income basis`,
      documents: `${naira(avg)} average over ${hist.length} month${hist.length === 1 ? "" : "s"}`,
      level: diff <= 0.1 ? "OK" : diff <= 0.25 ? "WATCH" : "FLAG",
      note: diff <= 0.1 ? "The salary history matches the income basis." : `The salary history differs from the income basis by ${pct(diff * 100)}.`,
      source: "Calculator inputs",
    });
  }

  // Asset cost and equity
  if (data.assetCostKobo && data.requestedAmountKobo) {
    const equity = data.equityContributionKobo ?? 0;
    const over = data.requestedAmountKobo > data.assetCostKobo - equity;
    out.push({
      key: "ASSET",
      area: "Asset",
      title: "Amount against asset cost",
      calculator: `${naira(data.requestedAmountKobo)} requested`,
      documents: `${naira(data.assetCostKobo)} asset cost${equity ? `, ${naira(equity)} equity` : ""}`,
      level: over ? "FLAG" : "OK",
      note: over ? "The request is more than the asset cost less the customer's contribution." : "The request is within the asset cost less the customer's contribution.",
      source: "Calculator inputs",
    });
  }

  // ---- Integrity signals Periculum found in the documents themselves
  if (analysis) {
    const { riskFor } = await import("./fi-risk");
    const risk = await riskFor(q, analysis.id);
    const INTEGRITY = ["PDF_EDITED", "ALTERED", "OWNERSHIP", "COVERAGE", "MISSING", "PARSING"];
    for (const i of risk?.indicators ?? []) {
      if (!INTEGRITY.includes(i.key) || i.level === "LOW" || i.level === "NOT_REPORTED") continue;
      out.push({ key: `INTEGRITY:${i.key}`, area: "Documents", title: i.label, calculator: null, documents: i.value, level: i.level === "HIGH" ? "FLAG" : "WATCH", note: i.evidence, source: i.source });
    }
  }
  return out;
}
