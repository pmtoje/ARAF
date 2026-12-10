/**
 * Portfolio dashboard: one summary of the financing book for whoever is looking, built on the same facts as the
 * performance report (financingFacts), so every figure here agrees with the detailed report and its exports.
 *
 * - Scope is the viewer's report scope. People without a management report scope (RM, Team Lead, Merchant Officer
 *   Lead …) see their own requests and the people they supervise.
 * - Disbursed means a recorded disbursement (disbursements table): nothing is inferred from a stage.
 * - Targets come only from approved monthly DISBURSED_VALUE targets for individual staff (performance_targets).
 *   No target is ever invented: when none is approved, the dashboard says so.
 * - Drill-down: Division → Unit Head → Officer → facility. A level with a single entry is skipped.
 */
import type { Db } from "./db";
import { financingFacts, reportScope, type FinDim, type FinFact, type Scope } from "./performance-report";
import { supervision } from "./domain/org";
import { lagosParts } from "./time";

export const PF_LEVELS = ["division", "unitHead", "officer"] as const satisfies readonly FinDim[];
export type PfLevel = (typeof PF_LEVELS)[number];
export const PF_LEVEL_LABEL: Record<PfLevel, { one: string; many: string }> = {
  division: { one: "Division", many: "Divisions" },
  unitHead: { one: "Unit", many: "Units" },
  officer: { one: "Officer", many: "Officers" },
};
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const REWORK_STAGES = new Set(["INITIATOR_CORRECTION", "CREDIT_CORRECTION", "DISBURSEMENT_CORRECTION"]);

export async function portfolioScope(q: Db, staffId: string): Promise<Scope> {
  const s = await reportScope(q, staffId);
  if (s.kind !== "NONE") return s;
  const sv = await supervision(q, staffId);
  return { kind: "STAFF", staffIds: [...new Set([staffId, ...sv.staffIds])], teams: sv.teams, regions: [], viewerId: staffId, label: sv.label || "your requests" };
}

export type PfFilter = Partial<Record<PfLevel, string>>;

export interface PfGroup {
  key: string;
  level: PfLevel;
  name: string;
  /** Who leads it (Unit Head name for a unit …) or the officer's role. */
  sub: string | null;
  ytdKobo: number;
  monthKobo: number;
  prevMonthKobo: number;
  targetKobo: number | null;
  facilities: number;
}

export interface PfItem {
  id: string;
  ref: string;
  customer: string;
  product: string;
  officer: string;
  kind: "REWORK" | "AWAITING";
  valueKobo: number;
  since: Date | null;
  holder: string | null;
}

export interface PfEvent {
  id: string;
  ref: string;
  customer: string;
  officer: string;
  kind: "DISBURSED" | "APPROVED" | "RETURNED";
  valueKobo: number;
  at: Date;
}

export interface Portfolio {
  year: number;
  monthIndex: number;
  months: string[];
  disbursedByMonth: number[];
  approvedByMonth: number[];
  ytdKobo: number;
  monthKobo: number;
  prevMonthKobo: number;
  approvedYtdKobo: number;
  targetYearKobo: number | null;
  targetMonthKobo: number | null;
  submittedYtd: number;
  disbursedYtd: number;
  conversionPct: number | null;
  awaiting: { count: number; kobo: number };
  rework: { count: number; kobo: number };
  level: PfLevel | null;
  groups: PfGroup[];
  topProduct: { name: string; kobo: number } | null;
  bestMonth: { index: number; kobo: number } | null;
  averageFacilityKobo: number | null;
  facts: FinFact[];
}

const inYear = (d: Date | null, year: number) => !!d && lagosParts(d).year === year;
const monthOf = (d: Date) => lagosParts(d).month - 1;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

/** Approved monthly disbursed-value targets per staff member for a year: staffId → kobo by month (index 0–11). */
export async function staffTargets(q: Db, year: number, staffIds: string[] | null): Promise<Map<string, number[]>> {
  const rows = (
    await q.query<{ staff_id: string; m: number; v: string }>(
      `SELECT staff_id, extract(month FROM period_month)::int AS m, target_value::text AS v
         FROM performance_targets
        WHERE status = 'APPROVED' AND scope_type = 'STAFF' AND metric = 'DISBURSED_VALUE'
          AND extract(year FROM period_month)::int = $1 AND ($2::uuid[] IS NULL OR staff_id = ANY($2::uuid[]))`,
      [year, staffIds],
    )
  ).rows;
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const a = out.get(r.staff_id) ?? Array(12).fill(0);
    a[r.m - 1] += Number(r.v);
    out.set(r.staff_id, a);
  }
  return out;
}

/** The next level to show under the current filter, skipping levels with a single entry. */
export function nextLevel(facts: FinFact[], filter: PfFilter): PfLevel | null {
  for (const lv of PF_LEVELS) {
    if (filter[lv]) continue;
    const names = new Set(facts.map((f) => String(f[lv])));
    if (names.size > 1 || lv === "officer") return lv;
  }
  return null;
}

export function applyFilter(facts: FinFact[], filter: PfFilter): FinFact[] {
  return facts.filter((f) => PF_LEVELS.every((lv) => !filter[lv] || String(f[lv]) === filter[lv]));
}

/** Pure summary of a set of facts as at `now` (Lagos calendar). */
export function summarise(all: FinFact[], filter: PfFilter, now: Date, targets: Map<string, number[]>): Portfolio {
  const facts = applyFilter(all, filter);
  const { year, month } = lagosParts(now);
  const mi = month - 1;
  const disbursedByMonth = Array(mi + 1).fill(0);
  const approvedByMonth = Array(mi + 1).fill(0);
  for (const f of facts) {
    if (f.disbursed && inYear(f.disbursedAt, year)) disbursedByMonth[monthOf(f.disbursedAt!)] += f.disbursedKobo;
    if (f.approved && inYear(f.approvedAt, year)) approvedByMonth[monthOf(f.approvedAt!)] += f.approvedKobo;
  }
  const targetFor = (fs: FinFact[]) => {
    const ids = [...new Set(fs.map((f) => f.officerId))].filter((id) => targets.has(id));
    if (!ids.length) return null;
    return ids.map((id) => targets.get(id)!).reduce((acc, a) => acc.map((v, i) => v + a[i]), Array(12).fill(0) as number[]);
  };
  const t = targetFor(facts);
  const submittedYtd = facts.filter((f) => inYear(f.submittedAt, year)).length;
  const disbursedYtd = facts.filter((f) => f.disbursed && inYear(f.disbursedAt, year)).length;
  const open = (f: FinFact) => f.pending && !f.declined;
  const awaitingF = facts.filter((f) => open(f) && f.approved && !f.disbursed && !REWORK_STAGES.has(f.stage));
  const reworkF = facts.filter((f) => open(f) && REWORK_STAGES.has(f.stage));
  const level = nextLevel(facts, filter);
  const groups: PfGroup[] = [];
  if (level) {
    const by = new Map<string, FinFact[]>();
    for (const f of facts) {
      const k = String(f[level]);
      by.set(k, [...(by.get(k) ?? []), f]);
    }
    for (const [name, fs] of by) {
      const dm = (m: number) => sum(fs.filter((f) => f.disbursed && inYear(f.disbursedAt, year) && monthOf(f.disbursedAt!) === m).map((f) => f.disbursedKobo));
      const gt = targetFor(fs);
      groups.push({
        key: name,
        level,
        name,
        sub: level === "unitHead" ? (fs[0].division !== "Not mapped" ? fs[0].division : null) : level === "officer" ? fs[0].officerRole : null,
        ytdKobo: sum(fs.filter((f) => f.disbursed && inYear(f.disbursedAt, year)).map((f) => f.disbursedKobo)),
        monthKobo: dm(mi),
        prevMonthKobo: mi > 0 ? dm(mi - 1) : 0,
        targetKobo: gt ? sum(gt) : null,
        facilities: fs.length,
      });
    }
    groups.sort((a, b) => b.ytdKobo - a.ytdKobo || b.facilities - a.facilities || a.name.localeCompare(b.name));
  }
  const prod = new Map<string, number>();
  for (const f of facts) if (f.disbursed && inYear(f.disbursedAt, year)) prod.set(f.product, (prod.get(f.product) ?? 0) + f.disbursedKobo);
  const topP = [...prod].sort((a, b) => b[1] - a[1])[0];
  const best = disbursedByMonth.reduce<{ index: number; kobo: number } | null>((b, v, i) => (v > 0 && (!b || v > b.kobo) ? { index: i, kobo: v } : b), null);
  const ytd = sum(disbursedByMonth);
  return {
    year,
    monthIndex: mi,
    months: MONTHS.slice(0, mi + 1),
    disbursedByMonth,
    approvedByMonth,
    ytdKobo: ytd,
    monthKobo: disbursedByMonth[mi],
    prevMonthKobo: mi > 0 ? disbursedByMonth[mi - 1] : 0,
    approvedYtdKobo: sum(approvedByMonth),
    targetYearKobo: t ? sum(t) : null,
    targetMonthKobo: t ? t[mi] || null : null,
    submittedYtd,
    disbursedYtd,
    conversionPct: submittedYtd ? (disbursedYtd / submittedYtd) * 100 : null,
    awaiting: { count: awaitingF.length, kobo: sum(awaitingF.map((f) => f.approvedKobo)) },
    rework: { count: reworkF.length, kobo: sum(reworkF.map((f) => f.approvedKobo || f.requestedKobo)) },
    level,
    groups,
    topProduct: topP ? { name: topP[0], kobo: topP[1] } : null,
    bestMonth: best,
    averageFacilityKobo: disbursedYtd ? ytd / disbursedYtd : null,
    facts,
  };
}

/** Facilities that need attention (in rework, or approved and not yet disbursed), largest first. */
export async function attentionItems(q: Db, p: Portfolio, kind: "ALL" | "REWORK" | "AWAITING" = "ALL", limit = 3): Promise<PfItem[]> {
  const pick = p.facts
    .filter((f) => f.pending && !f.declined && (REWORK_STAGES.has(f.stage) ? kind !== "AWAITING" : f.approved && !f.disbursed && kind !== "REWORK"))
    .map((f) => ({ f, kind: (REWORK_STAGES.has(f.stage) ? "REWORK" : "AWAITING") as PfItem["kind"], v: f.approvedKobo || f.requestedKobo }))
    .sort((a, b) => b.v - a.v)
    .slice(0, limit);
  if (!pick.length) return [];
  const info = new Map(
    (
      await q.query<{ id: string; customer: string | null; since: Date | null; holder: string | null }>(
        `SELECT a.id, a.customer_name AS customer, t.entered_at AS since, s.full_name AS holder
           FROM applications a
           LEFT JOIN LATERAL (SELECT entered_at, assignee_id FROM tasks WHERE application_id = a.id AND status = 'OPEN' ORDER BY entered_at DESC LIMIT 1) t ON true
           LEFT JOIN staff s ON s.id = t.assignee_id
          WHERE a.id = ANY($1::uuid[])`,
        [pick.map((x) => x.f.id)],
      )
    ).rows.map((r) => [r.id, r]),
  );
  return pick.map(({ f, kind: k, v }) => ({
    id: f.id,
    ref: f.ref,
    customer: info.get(f.id)?.customer ?? f.ref,
    product: f.product,
    officer: f.officer,
    kind: k,
    valueKobo: v,
    since: info.get(f.id)?.since ?? null,
    holder: info.get(f.id)?.holder ?? null,
  }));
}

/** The latest disbursements, final approvals and returns for rework in the portfolio. */
export async function recentActivity(q: Db, p: Portfolio, limit = 6): Promise<PfEvent[]> {
  const ids = p.facts.map((f) => f.id);
  if (!ids.length) return [];
  const byId = new Map(p.facts.map((f) => [f.id, f]));
  const rows = (
    await q.query<{ id: string; kind: PfEvent["kind"]; at: Date; kobo: string | null; customer: string | null }>(
      `SELECT * FROM (
         SELECT d.application_id AS id, 'DISBURSED' AS kind, d.recorded_at AS at, d.amount_kobo::text AS kobo FROM disbursements d WHERE d.application_id = ANY($1::uuid[])
         UNION ALL
         SELECT x.application_id, 'APPROVED', x.created_at, NULL FROM decisions x
          WHERE x.application_id = ANY($1::uuid[]) AND x.invalidated_at IS NULL AND x.action IN ('APPROVE','PROCEED') AND x.stage IN ('DIVISIONAL_HEAD_REVIEW','UNIT_HEAD_REVIEW')
         UNION ALL
         SELECT c.application_id, 'RETURNED', c.created_at, NULL FROM corrections c WHERE c.application_id = ANY($1::uuid[])
       ) e JOIN LATERAL (SELECT customer_name AS customer FROM applications WHERE id = e.id) a ON true
       ORDER BY at DESC LIMIT $2`,
      [ids, limit],
    )
  ).rows;
  return rows.map((r) => {
    const f = byId.get(r.id)!;
    return { id: r.id, ref: f.ref, customer: r.customer ?? f.ref, officer: f.officer, kind: r.kind, at: new Date(r.at), valueKobo: r.kobo ? Number(r.kobo) : f.approvedKobo || f.requestedKobo };
  });
}

/** Everything the dashboard needs for one viewer and drill-down filter. */
export async function portfolio(q: Db, scope: Scope, filter: PfFilter, now: Date): Promise<Portfolio> {
  const facts = scope.kind === "NONE" ? [] : await financingFacts(q, scope);
  const year = lagosParts(now).year;
  const ids = [...new Set(facts.map((f) => f.officerId))];
  const targets = await staffTargets(q, year, ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  return summarise(facts, filter, now, targets);
}

/** Percentage change, or null when there is nothing to compare with. */
export function change(cur: number, prev: number): number | null {
  return prev > 0 ? ((cur - prev) / prev) * 100 : null;
}
